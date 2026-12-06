import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { clearCredentials } from "../modules/auth"
import { config } from "./config"
import { api, isPaymentRequired, type TranslateOptions } from "./api"
import { rememberEdgeSuccess, shouldSkipEdge } from "./edge-session"
import { getString } from "./locale"

const base = "https://example.test/v1"
const key = "sk_test"
const uploadId = "uploads/owner/reservation.pdf"
const directUrl = "https://storage.googleapis.com/bucket/reservation.pdf"
const signedUrl = `${directUrl}?X-Goog-Signature=test-signature`
const proxyUrl = `${base}/uploads/uploads%2Fowner%2Freservation.pdf/proxy`
const relayUrl = `${base}/uploads/${encodeURIComponent(uploadId)}/relay`
const chunkBytes = 8 * 1024 * 1024
const file = { name: "résumé & figures.pdf", contentType: "application/pdf", bytes: new Uint8Array([1, 2, 3]) }
const opts: TranslateOptions = { targetLanguage: "zh", layoutMode: "preserve", precisionMode: "standard" }
const job = { id: "job-1", status: "queued" }

vi.mock("../modules/auth", () => ({
  getCredentials: () => ({ key, base }),
  clearCredentials: vi.fn(),
}))

class CancelledException extends Error {}

const request = vi.fn<(method: string, url: string, options: {
  headers: Record<string, string>
  body?: string | Uint8Array
  timeout?: number
  successCodes?: false
  requestObserver?: (xhr: XMLHttpRequest) => void
}) => Promise<{
  status: number
  responseText?: string
  response?: ArrayBuffer
  getResponseHeader?: (name: string) => string | null
}>>()

function reply(body: unknown, status = 200) {
  return { status, responseText: JSON.stringify(body) }
}

const sessionExpired = reply({ detail: { code: "upload_session_expired", message: "上传会话已失效,请重新上传" } }, 409)
const alreadyComplete = reply({ detail: { code: "upload_already_complete", message: "Upload already complete" } }, 409)

function reserve(transfer_route?: "direct" | "proxied") {
  return reply({ upload_id: uploadId, upload_url: signedUrl, transfer_route })
}

function session(total = file.bytes.length, sessionId = "session-1", gcsPath = uploadId) {
  return reply({
    gcs_path: gcsPath,
    session: sessionId,
    exp: 1_900_000_000,
    sig: "test-envelope-signature",
    total,
    chunk_bytes: chunkBytes,
  })
}

function progress(committed: number, done: boolean, gcsPath = uploadId) {
  return reply({ gcs_path: gcsPath, committed, done })
}

function requestedRoutes() {
  return request.mock.calls.map(([method, url]) => `${method} ${url.split("?")[0]}`)
}

function expectSubmission(expectedUploadId = uploadId) {
  const [method, url, options] = request.mock.lastCall!
  expect([method, url]).toEqual(["POST", `${base}/translations`])
  expect(new URLSearchParams(String(options.body)).get("upload_id")).toBe(expectedUploadId)
  for (const [, url, { headers }] of request.mock.calls) {
    if (url.startsWith("https://relay.example.test/")) expect(headers).toEqual({})
    else if (url.startsWith("https://edge.example.test/")) {
      expect(Object.keys(headers)).toEqual(["Content-Range"])
    }
    else expect(headers["X-Geyi-Client"]).toBe(config.userAgent)
    expect(headers.Authorization).toBe(url.startsWith(base) ? `Bearer ${key}` : undefined)
  }
}

function stubZotero(locale = "en-US") {
  vi.stubGlobal("Zotero", {
    locale,
    HTTP: { request, CancelledException },
    Promise: { delay: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) },
  })
}

const relayRequests: MockRelayXHR[] = []

class MockRelayXHR {
  upload = { onprogress: null as ((event: { loaded: number }) => void) | null }
  onprogress?: ((event: { loaded: number }) => void) | null
  timeout = 0
  ontimeout?: () => void
  status = 0
  response?: ArrayBuffer
  getResponseHeader: (name: string) => string | null = () => null
  onload?: () => void
  onerror?: () => void
  onabort?: () => void
  private timeoutTimer?: ReturnType<typeof setTimeout>
  private method = ""
  private url = ""
  private headers: Record<string, string> = {}

  open(method: string, url: string) {
    this.method = method
    this.url = url
  }

  setRequestHeader(name: string, value: string) {
    this.headers[name] = value
  }

  send(body?: Uint8Array) {
    relayRequests.push(this)
    if (this.timeout) this.timeoutTimer = setTimeout(() => this.ontimeout?.(), this.timeout)
    void request(this.method, this.url, { headers: this.headers, body }).then((response) => {
      clearTimeout(this.timeoutTimer)
      this.status = response.status
      this.response = response.response
      if (response.getResponseHeader) this.getResponseHeader = response.getResponseHeader
      this.onload?.()
    }, (error: unknown) => {
      clearTimeout(this.timeoutTimer)
      if (error instanceof CancelledException) this.onabort?.()
      else this.onerror?.()
    })
  }

  abort = vi.fn(() => {
    clearTimeout(this.timeoutTimer)
    this.onabort?.()
  })
}

beforeEach(() => {
  request.mockReset()
  relayRequests.length = 0
  vi.mocked(clearCredentials).mockClear()
  stubZotero()
  vi.stubGlobal("Components", { utils: { Sandbox: () => ({ XMLHttpRequest: MockRelayXHR }) } })
  vi.stubGlobal("Services", { scriptSecurityManager: { getSystemPrincipal: () => ({}) } })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("ordinary API errors", () => {
  it.each(["xhr", "xmlhttp"])("recognizes a payment gate from Zotero's %s", async (field) => {
    const code = "download_requires_payment"
    const message = "Upgrade to download"
    const response = reply({ detail: { code, message } }, 402)
    request.mockRejectedValueOnce({ [field]: response }).mockRejectedValueOnce({ [field]: response })

    await expect(api.listOutputs("job-1")).rejects.toMatchObject({ status: 402, code, message })
    await expect(api.downloadOutput("job-1", "pdf")).rejects.toSatisfy(isPaymentRequired)
    expect(clearCredentials).not.toHaveBeenCalled()
  })

  it("does not treat an unrelated 402 as a download payment gate", async () => {
    request.mockRejectedValueOnce({ xhr: reply({ detail: { code: "other", message: "Other" } }, 402) })
    await expect(api.listOutputs("job-1")).rejects.not.toSatisfy(isPaymentRequired)
  })

  it.each([401, 403])("preserves the status-0 mapping for a thrown Zotero HTTP %i", async (status) => {
    const error = Object.assign(new Error(`HTTP ${status} from Zotero`), {
      xmlhttp: reply({ detail: { code: "backend_code", message: "Backend detail" } }, status),
    })
    request.mockRejectedValueOnce(error)

    await expect(api.me()).rejects.toMatchObject({ status: 0, message: error.message, code: undefined })
    expect(clearCredentials).not.toHaveBeenCalled()
    expect(request.mock.calls[0][2].successCodes).toBeUndefined()
  })

  it("still maps an error carrying xhr and clears credentials on HTTP 401", async () => {
    request.mockRejectedValueOnce({
      xhr: reply({ detail: { code: "backend_code", message: "Sign in again" } }, 401),
    })

    await expect(api.me()).rejects.toMatchObject({ status: 401, message: "Sign in again", code: undefined })
    expect(clearCredentials).toHaveBeenCalledOnce()
  })

  it("keeps wrapping cancellation errors from ordinary calls", async () => {
    request.mockRejectedValueOnce(new CancelledException("Request cancelled"))

    await expect(api.me()).rejects.toMatchObject({ status: 0, message: "Request cancelled" })
  })
})

function mockPendingDirectUpload(abortError?: Error) {
  vi.useFakeTimers()
  vi.stubGlobal("ChromeUtils", {
    importESModule: () => ({ setTimeout, clearTimeout }),
  })
  let finish!: (result: ReturnType<typeof reply>) => void
  let cancel!: (error: Error) => void
  const xhr = {
    upload: { onprogress: null as ((event: { loaded: number }) => void) | null },
    abort: vi.fn(() => abortError ? cancel(abortError) : finish(reply(null, 0))),
  }
  request.mockResolvedValueOnce(reserve("direct")).mockImplementationOnce(
    (_method, _url, options) => new Promise((resolve, reject) => {
      finish = resolve
      cancel = reject
      options.requestObserver?.(xhr as unknown as XMLHttpRequest)
    }),
  )
  return {
    xhr,
    progress: (loaded: number) => xhr.upload.onprogress?.({ loaded }),
    finish: () => finish(reply(null)),
    cancel: (error: Error) => cancel(error),
  }
}

describe("createTranslation uploads", () => {

  it("uploads directly when an older backend omits transfer_route", async () => {
    request.mockResolvedValueOnce(reserve())
      .mockResolvedValueOnce({ status: 200 })
      .mockResolvedValueOnce(reply(job))

    await expect(api.createTranslation(file, opts)).resolves.toEqual(job)
    expect(request).toHaveBeenNthCalledWith(2, "PUT", signedUrl, {
      headers: {
        "Content-Type": file.contentType,
        "User-Agent": config.userAgent,
        "X-Geyi-Client": config.userAgent,
      },
      body: file.bytes,
      timeout: 0,
      requestObserver: expect.any(Function),
      successCodes: false,
      debug: false,
    })
    expect(request.mock.calls[1][2].body).toBe(file.bytes)
    expect(requestedRoutes()).toEqual([`POST ${base}/uploads`, `PUT ${directUrl}`, `POST ${base}/translations`])
    expectSubmission()
  })

  it.each(["timeout", "HTTP error"])("falls back after a direct %s", async (failure) => {
    request.mockResolvedValueOnce(reserve("direct"))
    if (failure === "timeout") {
      request.mockRejectedValueOnce(new Error("Request timed out"))
    } else {
      request.mockResolvedValueOnce(reply(null, 503))
    }
    request.mockResolvedValueOnce(session())
      .mockResolvedValueOnce(progress(file.bytes.length, true))
      .mockResolvedValueOnce(reply(job))

    await expect(api.createTranslation(file, opts)).resolves.toEqual(job)
    expect(requestedRoutes()).toEqual([
      `POST ${base}/uploads`, `PUT ${directUrl}`, `POST ${proxyUrl}/init`,
      `PUT ${proxyUrl}/chunk`, `POST ${base}/translations`,
    ])
    expectSubmission()
  })

  it.each(["transfer", "finalization"])("falls back when direct %s stalls", async (phase) => {
    // Zotero can resolve a raw XHR abort with status 0 when successCodes is false.
    const direct = mockPendingDirectUpload(phase === "transfer" ? new CancelledException() : undefined)
    request.mockResolvedValueOnce(session())
      .mockResolvedValueOnce(progress(file.bytes.length, true))
      .mockResolvedValueOnce(reply(job))
    const result = api.createTranslation(file, opts)
    const completed = expect(result).resolves.toEqual(job)
    await vi.advanceTimersByTimeAsync(0)

    const deadline = phase === "transfer" ? 30_000 : 120_000
    if (phase === "finalization") {
      await vi.advanceTimersByTimeAsync(20_000)
      direct.progress(file.bytes.length)
    }
    await vi.advanceTimersByTimeAsync(deadline - 1)
    direct.progress(phase === "transfer" ? 0 : file.bytes.length)
    expect(direct.xhr.abort).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(direct.xhr.abort).toHaveBeenCalledOnce()
    await completed
    expect(requestedRoutes()[2]).toBe(`POST ${proxyUrl}/init`)
    expect(direct.xhr.upload.onprogress).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("keeps the direct request alive while bytes advance", async () => {
    const direct = mockPendingDirectUpload()
    request.mockResolvedValueOnce(reply(job))
    const result = api.createTranslation(file, opts)
    await vi.advanceTimersByTimeAsync(0)
    for (let loaded = 1; loaded <= file.bytes.length; loaded++) {
      await vi.advanceTimersByTimeAsync(25_000)
      direct.progress(loaded)
    }
    await vi.advanceTimersByTimeAsync(60_000)
    expect(direct.xhr.abort).not.toHaveBeenCalled()
    direct.finish()
    await expect(result).resolves.toEqual(job)
    expect(requestedRoutes()).toEqual([`POST ${base}/uploads`, `PUT ${directUrl}`, `POST ${base}/translations`])
    expect(direct.xhr.upload.onprogress).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("skips the proxy and clears the watchdog when the direct request is cancelled", async () => {
    const direct = mockPendingDirectUpload()
    const cancelled = new CancelledException("Request cancelled")
    const result = api.createTranslation(file, opts)
    const rejected = expect(result).rejects.toBe(cancelled)
    await vi.advanceTimersByTimeAsync(0)
    direct.cancel(cancelled)

    await rejected
    expect(requestedRoutes()).toEqual([`POST ${base}/uploads`, `PUT ${directUrl}`])
    expect(direct.xhr.upload.onprogress).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("uses the authenticated proxy contract when transfer_route is proxied", async () => {
    request.mockResolvedValueOnce(reserve("proxied"))
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(progress(file.bytes.length, true))
      .mockResolvedValueOnce(reply(job))

    await expect(api.createTranslation(file, opts)).resolves.toEqual(job)
    expect(requestedRoutes()).toEqual([
      `POST ${base}/uploads`, `POST ${proxyUrl}/init`, `PUT ${proxyUrl}/chunk`, `POST ${base}/translations`,
    ])
    const [, initUrl, initOptions] = request.mock.calls[1]
    expect(Object.fromEntries(new URL(initUrl).searchParams)).toEqual({
      filename: file.name,
      file_size: "3",
      content_type: file.contentType,
    })
    expect(initOptions.body).toBeUndefined()
    expect(initOptions).toMatchObject({ timeout: 130_000, successCodes: false })
    const [, chunkUrl, chunkOptions] = request.mock.calls[2]
    expect(new URL(chunkUrl).search).toBe("")
    expect(chunkOptions.headers).toMatchObject({
      "Content-Length": "3",
      "Content-Type": "application/octet-stream",
      "X-Upload-Offset": "0",
      "X-Upload-Gcs-Path": uploadId,
      "X-Upload-Session": "session-1",
      "X-Upload-Exp": "1900000000",
      "X-Upload-Sig": "test-envelope-signature",
      "X-Upload-Total": "3",
    })
    expect(chunkOptions.body).toEqual(file.bytes)
    expectSubmission()
  })

  it("resumes a failed chunk at the offset returned by status", async () => {
    const committed = 256 * 1024
    const bytes = new Uint8Array(committed + chunkBytes + 3)
    bytes[committed] = 42
    bytes[committed + chunkBytes] = 43
    request.mockResolvedValueOnce(reserve("proxied"))
      .mockResolvedValueOnce(session(bytes.length))
      .mockRejectedValueOnce(new Error("Connection lost"))
      .mockResolvedValueOnce(progress(committed, false))
      .mockResolvedValueOnce(progress(committed + chunkBytes, false))
      .mockResolvedValueOnce(progress(bytes.length, true))
      .mockResolvedValueOnce(reply(job))

    await expect(api.createTranslation({ ...file, bytes }, opts)).resolves.toEqual(job)
    expect(requestedRoutes().slice(2)).toEqual([
      `PUT ${proxyUrl}/chunk`, `GET ${proxyUrl}/status`, `PUT ${proxyUrl}/chunk`,
      `PUT ${proxyUrl}/chunk`, `POST ${base}/translations`,
    ])
    const [, , firstChunk] = request.mock.calls[2]
    const [, , status] = request.mock.calls[3]
    const [, , resumed] = request.mock.calls[4]
    const [, , finalChunk] = request.mock.calls[5]
    const { "Content-Length": _length, "Content-Type": _type, "X-Upload-Offset": _offset, ...envelope } = firstChunk.headers
    expect(status.headers).toEqual(envelope)
    expect(status.body).toBeUndefined()
    expect(resumed.headers["X-Upload-Offset"]).toBe(String(committed))
    expect(resumed.headers["Content-Length"]).toBe(String(chunkBytes))
    expect((resumed.body as Uint8Array)[0]).toBe(42)
    expect(finalChunk.headers["X-Upload-Offset"]).toBe(String(committed + chunkBytes))
    expect(finalChunk.body).toEqual(new Uint8Array([43, 0, 0]))
    expectSubmission()
  })

  it.each([
    ["an uncoded HTTP 409", reply(null, 409)],
    ["upload_session_expired", sessionExpired],
  ])("re-inits once after a chunk returns %s", async (_, conflict) => {
    request.mockResolvedValueOnce(reserve("proxied"))
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce(session(file.bytes.length, "session-2"))
      .mockResolvedValueOnce(progress(file.bytes.length, true))
      .mockResolvedValueOnce(reply(job))

    await expect(api.createTranslation(file, opts)).resolves.toEqual(job)
    expect(requestedRoutes().slice(1)).toEqual([
      `POST ${proxyUrl}/init`, `PUT ${proxyUrl}/chunk`, `POST ${proxyUrl}/init`,
      `PUT ${proxyUrl}/chunk`, `POST ${base}/translations`,
    ])
    expect(request.mock.calls[4][2].headers).toMatchObject({ "X-Upload-Session": "session-2", "X-Upload-Offset": "0" })
    expectSubmission()
  })

  it("restarts after status returns 403 and surfaces a second invalid session", async () => {
    request.mockResolvedValueOnce(reserve("proxied"))
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(reply(null, 502))
      .mockResolvedValueOnce(reply(null, 403))
      .mockResolvedValueOnce(session(file.bytes.length, "session-2"))
      .mockResolvedValueOnce(sessionExpired)

    await expect(api.createTranslation(file, opts)).rejects.toMatchObject({
      status: 409,
      code: "upload_session_expired",
      message: "Upload rejected (HTTP 409).",
    })
    expect(requestedRoutes().slice(1)).toEqual([
      `POST ${proxyUrl}/init`, `PUT ${proxyUrl}/chunk`, `GET ${proxyUrl}/status`,
      `POST ${proxyUrl}/init`, `PUT ${proxyUrl}/chunk`,
    ])
  })

  it("waits 1 s and then 3 s before retrying the same offset and stops after three failures", async () => {
    vi.useFakeTimers()
    request.mockResolvedValueOnce(reserve("proxied")).mockResolvedValueOnce(session())
    for (let attempt = 0; attempt < 3; attempt++) {
      request.mockResolvedValueOnce(reply({ detail: signedUrl }, 502))
        .mockResolvedValueOnce(progress(0, false))
    }

    const rejected = expect(api.createTranslation(file, opts)).rejects.toMatchObject({
      status: 502,
      message: "Proxied upload failed (HTTP 502). Please retry.",
    })
    await vi.advanceTimersByTimeAsync(999)
    expect(request).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(1)
    expect(request).toHaveBeenCalledTimes(6)
    await vi.advanceTimersByTimeAsync(2999)
    expect(request).toHaveBeenCalledTimes(6)
    await vi.advanceTimersByTimeAsync(1)
    await rejected
    expect(requestedRoutes().slice(2)).toEqual(Array.from({ length: 3 }).flatMap(() => [
      `PUT ${proxyUrl}/chunk`, `GET ${proxyUrl}/status`,
    ]))
  })

  it("resets the retry budget when a status check confirms progress", async () => {
    vi.useFakeTimers()
    request.mockResolvedValueOnce(reserve("proxied")).mockResolvedValueOnce(session())
      .mockResolvedValueOnce(reply(null, 502)).mockResolvedValueOnce(progress(0, false))
      .mockResolvedValueOnce(reply(null, 502)).mockResolvedValueOnce(progress(1, false))
      .mockResolvedValueOnce(reply(null, 502)).mockResolvedValueOnce(progress(1, false))
      .mockResolvedValueOnce(reply(null, 502)).mockResolvedValueOnce(progress(1, false))
      .mockResolvedValueOnce(progress(file.bytes.length, true))
      .mockResolvedValueOnce(reply(job))

    const started = Date.now()
    const result = api.createTranslation(file, opts)
    const completed = expect(result).resolves.toEqual(job)
    await vi.runAllTimersAsync()
    await completed
    expect(Date.now() - started).toBe(5_000)
    const offsets = request.mock.calls.filter(([method]) => method === "PUT")
      .map(([, , options]) => options.headers["X-Upload-Offset"])
    expect(offsets).toEqual(["0", "0", "1", "1", "1"])
  })

  it.each([
    ["zh-CN", 413, "上传被拒绝（HTTP 413）。"],
    ["zh-CN", 503, "转发上传失败（HTTP 503）。请重试。"],
    ["zh-CN", 0, "转发上传失败。请重试。"],
    ["en-US", 413, "Upload rejected (HTTP 413)."],
    ["en-US", 0, "Proxied upload failed. Please retry."],
  ])("localizes the final %s proxy error for status %i", async (locale, status, message) => {
    stubZotero(locale)
    request.mockResolvedValueOnce(reserve("proxied"))
    if (status) request.mockResolvedValueOnce(reply({ detail: signedUrl }, status))
    else request.mockRejectedValueOnce(new Error("Connection lost"))

    await expect(api.createTranslation(file, opts)).rejects.toMatchObject({ status, message })
  })

  it.each([
    ["zh-CN", "大文件优先尝试可用的洛杉矶节点，其次尝试国内中转。文件也可直传云存储或由格译服务器转发。"],
    ["en-US", "For large files, Geyi tries the edge relay first when available, followed by the domestic relay. Files can also upload directly to cloud storage or through Geyi’s server."],
  ])("describes available upload routes in %s settings", (locale, message) => {
    stubZotero(locale)
    expect(getString("pref-upload-strategy")).toBe(message)
  })

  it("recognizes a completed upload after the final chunk response is lost", async () => {
    request.mockResolvedValueOnce(reserve("proxied"))
      .mockResolvedValueOnce(session())
      .mockRejectedValueOnce(new Error("Connection lost"))
      .mockResolvedValueOnce(progress(file.bytes.length, true))
      .mockResolvedValueOnce(reply(job))

    await expect(api.createTranslation(file, opts)).resolves.toEqual(job)
    expect(requestedRoutes().slice(2)).toEqual([
      `PUT ${proxyUrl}/chunk`, `GET ${proxyUrl}/status`, `POST ${base}/translations`,
    ])
    expectSubmission()
  })

  it("submits the translation when re-init confirms the lost final chunk completed", async () => {
    request.mockResolvedValueOnce(reserve("proxied"))
      .mockResolvedValueOnce(session())
      .mockRejectedValueOnce(new Error("Connection lost"))
      .mockResolvedValueOnce(sessionExpired)
      .mockResolvedValueOnce(alreadyComplete)
      .mockResolvedValueOnce(reply(job))

    await expect(api.createTranslation(file, opts)).resolves.toEqual(job)
    expect(requestedRoutes().slice(1)).toEqual([
      `POST ${proxyUrl}/init`, `PUT ${proxyUrl}/chunk`, `GET ${proxyUrl}/status`,
      `POST ${proxyUrl}/init`, `POST ${base}/translations`,
    ])
    expectSubmission()
  })

  it("submits the translation when the first init finds the upload complete", async () => {
    request.mockResolvedValueOnce(reserve("proxied"))
      .mockResolvedValueOnce(alreadyComplete)
      .mockResolvedValueOnce(reply(job))

    await expect(api.createTranslation(file, opts)).resolves.toEqual(job)
    expect(requestedRoutes().slice(1)).toEqual([
      `POST ${proxyUrl}/init`, `POST ${base}/translations`,
    ])
    expectSubmission()
  })
})

describe("domestic relay uploads", () => {
  const partUrl = (part: number) => `https://relay.example.test/upload/${part}`
  const relayFile = { ...file, bytes: new Uint8Array([1, 2, 3, 4, 5]) }
  const partReply = (part: number) => ({
    status: 200,
    getResponseHeader: (name: string) => name === "ETag" ? `"part-${part}"` : null,
  })

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal("ChromeUtils", { importESModule: () => ({ setTimeout, clearTimeout }) })
  })

  function setupRelay(init?: ReturnType<typeof reply>) {
    return request
      .mockResolvedValueOnce(reply({
        upload_id: uploadId,
        upload_url: signedUrl,
        transfer_route: "proxied",
        relay: { upload_threshold_bytes: 3 },
      }))
      .mockResolvedValueOnce(init ?? reply({
        relay_id: "relay-1", part_bytes: 2, part_count: 3, expires_at: "2026-12-01T00:00:00Z",
      }))
  }

  function partUrls(...parts: number[]) {
    return reply({ urls: parts.map((part_number) => ({ part_number, url: partUrl(part_number) })) })
  }

  const freshId = "uploads/owner/fresh.pdf"
  const freshProxy = `${base}/uploads/${encodeURIComponent(freshId)}/proxy`
  const freshReservation = reply({
    upload_id: freshId, upload_url: signedUrl, relay: { upload_threshold_bytes: 3 },
  })
  const freshSession = session(relayFile.bytes.length, "session-1", freshId)
  const freshProgress = progress(relayFile.bytes.length, true, freshId)
  const fallbackRoutes = [
    `DELETE ${relayUrl}`, `POST ${base}/uploads`, `POST ${freshProxy}/init`,
    `PUT ${freshProxy}/chunk`, `POST ${base}/translations`,
  ]

  function expectProxyFallback() {
    expect(requestedRoutes().slice(-fallbackRoutes.length)).toEqual(fallbackRoutes)
    expect(requestedRoutes().filter((route) => route === `POST ${base}/uploads`)).toHaveLength(2)
    expectSubmission(freshId)
  }

  function mockProxyFallback() {
    request.mockResolvedValueOnce({ status: 204 })
      .mockResolvedValueOnce(freshReservation)
      .mockResolvedValueOnce(freshSession)
      .mockResolvedValueOnce(freshProgress)
      .mockResolvedValueOnce(reply(job))
  }

  async function finishUpload() {
    const completed = expect(api.createTranslation(relayFile, opts)).resolves.toEqual(job)
    await Promise.all([vi.runAllTimersAsync(), completed])
  }

  it.each([4, 5])("preserves the direct route when size is at or below threshold %i", async (size) => {
    request.mockResolvedValueOnce(reply({
      upload_id: uploadId,
      upload_url: signedUrl,
      relay: { upload_threshold_bytes: 5 },
    })).mockResolvedValueOnce({ status: 200 }).mockResolvedValueOnce(reply(job))

    await expect(api.createTranslation({ ...file, bytes: new Uint8Array(size) }, opts)).resolves.toEqual(job)
    expect(requestedRoutes()).toEqual([`POST ${base}/uploads`, `PUT ${directUrl}`, `POST ${base}/translations`])
  })

  it("uploads raw parts, completes with ETags, and submits the same reservation after copy", async () => {
    setupRelay().mockResolvedValueOnce(partUrls(1, 2, 3))
      .mockResolvedValueOnce(partReply(1)).mockResolvedValueOnce(partReply(2)).mockResolvedValueOnce(partReply(3))
      .mockResolvedValueOnce(reply({ status: "copying" }, 202))
    const polls: number[] = []
    const started = Date.now()
    request.mockImplementationOnce(async () => {
      polls.push(Date.now() - started)
      return reply({ status: "copying" })
    }).mockImplementationOnce(async () => {
      polls.push(Date.now() - started)
      return reply({ status: "copied" })
    }).mockResolvedValueOnce(reply(job))

    await finishUpload()
    expect(requestedRoutes()).toEqual([
      `POST ${base}/uploads`, `POST ${relayUrl}/init`, `POST ${relayUrl}/part-urls`,
      ...[1, 2, 3].map((part) => `PUT ${partUrl(part)}`), `POST ${relayUrl}/complete`,
      `GET ${relayUrl}/status`, `GET ${relayUrl}/status`, `POST ${base}/translations`,
    ])
    const [, initUrl] = request.mock.calls[1]
    expect(Object.fromEntries(new URL(initUrl).searchParams)).toEqual({
      filename: file.name, content_type: file.contentType, file_size: "5",
    })
    expect(JSON.parse(String(request.mock.calls[2][2].body))).toEqual({ part_numbers: [1, 2, 3] })
    expect(request.mock.calls.slice(3, 6).map(([, , options]) => options.body)).toEqual([
      new Uint8Array([1, 2]), new Uint8Array([3, 4]), new Uint8Array([5]),
    ])
    expect(JSON.parse(String(request.mock.calls[6][2].body))).toEqual({
      parts: [1, 2, 3].map((part_number) => ({ part_number, etag: `"part-${part_number}"` })),
    })
    expect(polls).toEqual([2_000, 5_000])
    expectSubmission()
  })

  it("uses the ETags from status and skips parts already uploaded after a lost response", async () => {
    setupRelay().mockResolvedValueOnce(partUrls(1, 2, 3))
      .mockRejectedValueOnce(new Error("Connection lost")).mockResolvedValueOnce(partReply(2))
      .mockResolvedValueOnce(reply({ status: "uploading", uploaded_parts: [
        { part_number: 1, etag: '"recovered-1"', size: 2 },
        { part_number: 3, etag: '"recovered-3"', size: 1 },
      ] }))
      .mockResolvedValueOnce(reply({ status: "copying" }, 202))
      .mockResolvedValueOnce(reply({ status: "copied" })).mockResolvedValueOnce(reply(job))

    await finishUpload()
    expect(requestedRoutes().filter((route) => route.startsWith("PUT "))).toEqual([
      `PUT ${partUrl(1)}`, `PUT ${partUrl(2)}`,
    ])
    const complete = request.mock.calls.find(([, url]) => url === `${relayUrl}/complete`)!
    expect(JSON.parse(String(complete[2].body)).parts.map((part: { etag: string }) => part.etag))
      .toEqual(['"recovered-1"', '"part-2"', '"recovered-3"'])
  })

  it("deletes the relay and falls back if init fails", async () => {
    setupRelay(reply({ detail: { code: "relay_unavailable" } }, 409))
    mockProxyFallback()

    await finishUpload()
    expect(requestedRoutes()).toEqual([
      `POST ${base}/uploads`, `POST ${relayUrl}/init`, ...fallbackRoutes,
    ])
    expectProxyFallback()
  })

  it("stops after the first two parts fail and status confirms neither was uploaded", async () => {
    setupRelay().mockResolvedValueOnce(partUrls(1, 2, 3))
      .mockResolvedValueOnce(reply(null, 503)).mockResolvedValueOnce(reply(null, 503))
      .mockResolvedValueOnce(reply({ status: "uploading", uploaded_parts: [] }))
    mockProxyFallback()

    await finishUpload()
    expect(requestedRoutes().slice(3)).toEqual([
      `PUT ${partUrl(1)}`, `PUT ${partUrl(2)}`, `GET ${relayUrl}/status`, ...fallbackRoutes,
    ])
    expectProxyFallback()
  })

  it("checks status before each retry and falls back after three attempts", async () => {
    const unavailable = reply(null, 503)
    const uploading = reply({ status: "uploading" })
    setupRelay().mockResolvedValueOnce(partUrls(1, 2, 3))
      .mockResolvedValueOnce(partReply(1)).mockResolvedValueOnce(partReply(2))
      .mockResolvedValueOnce(unavailable).mockResolvedValueOnce(uploading)
      .mockResolvedValueOnce(unavailable).mockResolvedValueOnce(uploading)
      .mockResolvedValueOnce(unavailable)
    mockProxyFallback()

    await finishUpload()
    expect(requestedRoutes().slice(5, 11)).toEqual([
      `PUT ${partUrl(3)}`, `GET ${relayUrl}/status`, `PUT ${partUrl(3)}`,
      `GET ${relayUrl}/status`, `PUT ${partUrl(3)}`, `DELETE ${relayUrl}`,
    ])
    expectProxyFallback()
  })

  function mockUploadedRelayParts() {
    return setupRelay().mockResolvedValueOnce(partUrls(1, 2, 3))
      .mockResolvedValueOnce(partReply(1)).mockResolvedValueOnce(partReply(2)).mockResolvedValueOnce(partReply(3))
  }

  it.each([0, 429, 503])("retries relay status after HTTP %i during part reconciliation", async (status) => {
    setupRelay().mockResolvedValueOnce(partUrls(1, 2, 3))
      .mockResolvedValueOnce(partReply(1)).mockResolvedValueOnce(partReply(2))
      .mockResolvedValueOnce(reply(null, 503))
      .mockResolvedValueOnce(reply(null, status))
      .mockResolvedValueOnce(reply({ status: "uploading", uploaded_parts: [{ part_number: 3, etag: '"part-3"' }] }))
      .mockResolvedValueOnce(reply({ status: "copying" }, 202))
      .mockResolvedValueOnce(reply({ status: "copied" }))
      .mockResolvedValueOnce(reply(job))

    await finishUpload()
    expect(requestedRoutes().slice(5)).toEqual([
      `PUT ${partUrl(3)}`, `GET ${relayUrl}/status`, `GET ${relayUrl}/status`,
      `POST ${relayUrl}/complete`, `GET ${relayUrl}/status`, `POST ${base}/translations`,
    ])
    expectSubmission()
  })

  it("recovers a lost complete response through relay status", async () => {
    mockUploadedRelayParts().mockRejectedValueOnce(new Error("Connection reset"))
      .mockResolvedValueOnce(reply({ status: "copying" }))
      .mockResolvedValueOnce(reply({ status: "copied" }))
      .mockResolvedValueOnce(reply(job))

    await finishUpload()
    expect(requestedRoutes().slice(6)).toEqual([
      `POST ${relayUrl}/complete`, `GET ${relayUrl}/status`,
      `GET ${relayUrl}/status`, `POST ${base}/translations`,
    ])
    expectSubmission()
  })

  it("allows status retries after a complete timeout and two status timeouts", async () => {
    const timeOut = async (_method: string, _url: string, { timeout }: { timeout?: number }) => {
      await Zotero.Promise.delay(timeout ?? 30_000)
      throw new Error("Request timed out")
    }
    mockUploadedRelayParts()
      .mockImplementationOnce(timeOut)
      .mockImplementationOnce(timeOut)
      .mockImplementationOnce(timeOut)
      .mockResolvedValueOnce(reply({ status: "copying" }))
      .mockResolvedValueOnce(reply({ status: "copied" }))
      .mockResolvedValueOnce(reply(job))

    await finishUpload()
    expect(requestedRoutes().slice(6)).toEqual([
      `POST ${relayUrl}/complete`, ...Array(4).fill(`GET ${relayUrl}/status`), `POST ${base}/translations`,
    ])
    expectSubmission()
  })

  it("keeps polling after repeated 503s and submits with the original upload ID", async () => {
    mockUploadedRelayParts().mockResolvedValueOnce(reply({ status: "copying" }, 202))
    for (let attempt = 0; attempt < 4; attempt++) request.mockResolvedValueOnce(reply(null, 503))
    request.mockResolvedValueOnce(reply({ status: "copied" })).mockResolvedValueOnce(reply(job))

    await finishUpload()
    expect(requestedRoutes().slice(7)).toEqual([
      ...Array(5).fill(`GET ${relayUrl}/status`), `POST ${base}/translations`,
    ])
    expectSubmission(uploadId)
  })

  it("retries complete once when status confirms every part is present", async () => {
    const parts = [1, 2, 3].map((part_number) => ({ part_number, etag: `"part-${part_number}"` }))
    mockUploadedRelayParts().mockResolvedValueOnce(reply(null, 503))
      .mockResolvedValueOnce(reply({ status: "uploading", uploaded_parts: parts }))
      .mockResolvedValueOnce(reply({ status: "copying" }, 202))
      .mockResolvedValueOnce(reply({ status: "copied" }))
      .mockResolvedValueOnce(reply(job))

    await finishUpload()
    expect(requestedRoutes().slice(6)).toEqual([
      `POST ${relayUrl}/complete`, `GET ${relayUrl}/status`, `POST ${relayUrl}/complete`,
      `GET ${relayUrl}/status`, `POST ${base}/translations`,
    ])
    expectSubmission()
  })

  it.each(["status", "complete"])("falls back immediately on a non-transient %s error", async (endpoint) => {
    mockUploadedRelayParts().mockResolvedValueOnce(
      endpoint === "status" ? reply({ status: "copying" }, 202) : reply(null, 403),
    )
    if (endpoint === "status") request.mockResolvedValueOnce(reply(null, 403))
    mockProxyFallback()

    await finishUpload()
    expect(requestedRoutes().slice(6, -fallbackRoutes.length)).toEqual([
      `POST ${relayUrl}/complete`, ...(endpoint === "status" ? [`GET ${relayUrl}/status`] : []),
    ])
    expectProxyFallback()
  })

  it("validates both probe URLs before starting either PUT", async () => {
    setupRelay().mockResolvedValueOnce(partUrls(1, 3))
    mockProxyFallback()

    await finishUpload()
    expect(relayRequests).toHaveLength(0)
    expectProxyFallback()
  })

  it("deletes the relay after copy fails and keeps progress monotonic across fallback", async () => {
    setupRelay().mockResolvedValueOnce(partUrls(1, 2, 3))
      .mockResolvedValueOnce(partReply(1)).mockResolvedValueOnce(partReply(2)).mockResolvedValueOnce(partReply(3))
      .mockResolvedValueOnce(reply({ status: "copying" }, 202))
      .mockResolvedValueOnce(reply({ status: "failed", failure_reason: "copy_failed" }))
    mockProxyFallback()
    const reported = vi.fn()

    const completed = expect(api.createTranslation(relayFile, opts, reported)).resolves.toEqual(job)
    await vi.runAllTimersAsync()
    await completed
    expect(requestedRoutes().at(-6)).toBe(`GET ${relayUrl}/status`)
    expect(reported.mock.calls).toEqual([[2], [4], [5]])
    expectProxyFallback()
  })

  it("reserves a new upload before proxy fallback and submits the job with the new upload ID", async () => {
    setupRelay(reply(null, 503))
    mockProxyFallback()

    await finishUpload()
    expectProxyFallback()
    const [originalReservation, freshReservationCall] = request.mock.calls.filter(
      ([method, url]) => method === "POST" && url === `${base}/uploads`,
    )
    expect(freshReservationCall[2].body).toEqual(originalReservation[2].body)
  })

  it("aborts a stalled PUT at 30 seconds and deletes the relay before falling back", async () => {
    setupRelay().mockResolvedValueOnce(partUrls(1, 2, 3))
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(partReply(2))
    mockProxyFallback()
    const completed = expect(api.createTranslation(relayFile, opts)).resolves.toEqual(job)

    await vi.advanceTimersByTimeAsync(29_999)
    const [xhr] = relayRequests
    expect(xhr.abort).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await completed
    expect(xhr.abort).toHaveBeenCalledOnce()
    expect(xhr.upload.onprogress).toBeNull()
    expectProxyFallback()
  })

  it("extends the stall deadline only when bytes advance", async () => {
    setupRelay().mockResolvedValueOnce(partUrls(1, 2, 3))
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(partReply(2))
    mockProxyFallback()
    const completed = expect(api.createTranslation(relayFile, opts)).resolves.toEqual(job)

    await vi.advanceTimersByTimeAsync(20_000)
    const [xhr] = relayRequests
    xhr.upload.onprogress?.({ loaded: 1 })
    await vi.advanceTimersByTimeAsync(29_999)
    xhr.upload.onprogress?.({ loaded: 1 })
    expect(xhr.abort).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await completed
    expect(xhr.abort).toHaveBeenCalledOnce()
    expectProxyFallback()
  })

  it("deletes the relay and propagates cancellation without a proxy upload", async () => {
    const cancelled = new CancelledException("Request cancelled")
    setupRelay().mockResolvedValueOnce(partUrls(1, 2, 3))
      .mockRejectedValueOnce(cancelled).mockResolvedValueOnce(partReply(2))
      .mockResolvedValueOnce({ status: 204 })

    await expect(api.createTranslation(relayFile, opts)).rejects.toMatchObject({ name: "AbortError" })
    expect(requestedRoutes().slice(3)).toEqual([
      `PUT ${partUrl(1)}`, `PUT ${partUrl(2)}`, `DELETE ${relayUrl}`,
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("backs off after status errors and falls back at the ten-minute deadline", async () => {
    const copying = reply({ status: "copying" })
    setupRelay().mockResolvedValueOnce(partUrls(1, 2, 3))
      .mockResolvedValueOnce(partReply(1)).mockResolvedValueOnce(partReply(2)).mockResolvedValueOnce(partReply(3))
      .mockResolvedValueOnce({ ...copying, status: 202 })
    const started = Date.now()
    const polls: number[] = []
    const timeouts: Array<number | undefined> = []
    request.mockImplementation(async (method, url, { timeout }) => {
      if (url === `${relayUrl}/status`) {
        const elapsed = Date.now() - started
        polls.push(elapsed)
        timeouts.push(timeout)
        if (elapsed === 599_000) {
          await Zotero.Promise.delay(timeout!)
          throw new Error("Request timed out")
        }
        return reply(null, 503)
      }
      if (method === "DELETE") return { status: 204 }
      if (method === "POST" && url === `${base}/uploads`) return freshReservation
      if (url.startsWith(`${freshProxy}/init`)) return freshSession
      if (url === `${freshProxy}/chunk`) return freshProgress
      if (url === `${base}/translations`) return reply(job)
      throw new Error("Unexpected request")
    })

    await finishUpload()
    expect(polls.slice(0, 6)).toEqual([2_000, 5_000, 9_000, 14_000, 19_000, 24_000])
    expect(polls.at(-1)).toBe(599_000)
    expect(timeouts).toEqual(polls.map((elapsed) => Math.min(600_000 - elapsed, 15_000)))
    expect(Date.now() - started).toBe(600_000)
    expectProxyFallback()
  })

  it("batches part URLs by 20 and runs at most three PUTs at once", async () => {
    const bytes = new Uint8Array(24)
    setupRelay(reply({ part_bytes: 1, part_count: 24 }))
    const batches: number[][] = []
    let concurrent = 0
    let peak = 0
    request.mockImplementation(async (method, url, options) => {
      if (url === `${relayUrl}/part-urls`) {
        const parts: number[] = JSON.parse(String(options.body)).part_numbers
        batches.push(parts)
        return partUrls(...parts)
      }
      if (method === "PUT" && url.startsWith(partUrl(0).slice(0, -1))) {
        peak = Math.max(peak, ++concurrent)
        await Zotero.Promise.delay(50)
        concurrent--
        return partReply(Number(url.split("/").pop()))
      }
      if (url === `${relayUrl}/complete`) return reply({ status: "copying" }, 202)
      if (url === `${relayUrl}/status`) return reply({ status: "copied" })
      if (url === `${base}/translations`) return reply(job)
      throw new Error("Unexpected request")
    })

    const completed = expect(api.createTranslation({ ...file, bytes }, opts)).resolves.toEqual(job)
    await vi.runAllTimersAsync()
    await completed
    expect(batches.map((batch) => batch.length)).toEqual([20, 4])
    expect(batches.flat()).toEqual(Array.from({ length: 24 }, (_, i) => i + 1))
    expect(peak).toBe(3)
  })
})

describe("output downloads", () => {
  const outputUrl = "https://storage.example.test/output.pdf"
  const relayOutput = "https://relay.example.test/output.pdf"
  const proxyOutput = "https://proxy.example.test/output.pdf"
  const linkEndpoint = `${base}/translations/job-1/outputs/pdf`
  const bytes = new Uint8Array([1, 2, 3])

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal("ChromeUtils", { importESModule: () => ({ setTimeout, clearTimeout }) })
  })

  it("downloads from the relay beyond 30 seconds while bytes keep arriving", async () => {
    request.mockResolvedValueOnce(reply({ relay_url: relayOutput, url: outputUrl, proxy_url: proxyOutput }))
      .mockImplementationOnce(async () => {
        await Zotero.Promise.delay(45_000)
        return { status: 200, response: bytes.buffer }
      })
      .mockResolvedValue({ status: 200, response: new Uint8Array([9]).buffer })

    const completed = expect(api.downloadOutput("job-1", "pdf")).resolves.toEqual(bytes)
    await vi.advanceTimersByTimeAsync(20_000)
    const [xhr] = relayRequests
    xhr.onprogress?.({ loaded: 1 })
    await vi.advanceTimersByTimeAsync(20_000)
    xhr.onprogress?.({ loaded: 2 })
    await vi.advanceTimersByTimeAsync(5_000)
    await completed
    expect(xhr.abort).not.toHaveBeenCalled()
    expect(requestedRoutes()).toEqual([`GET ${linkEndpoint}`, `GET ${relayOutput}`])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("aborts after 30 seconds without new bytes and falls back in URL order", async () => {
    request.mockResolvedValueOnce(reply({ relay_url: relayOutput, url: outputUrl, proxy_url: proxyOutput }))
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockRejectedValueOnce(new Error("Origin download failed"))
      .mockResolvedValueOnce({ status: 200, response: bytes.buffer })

    const completed = expect(api.downloadOutput("job-1", "pdf")).resolves.toEqual(bytes)
    await vi.advanceTimersByTimeAsync(20_000)
    const [xhr] = relayRequests
    xhr.onprogress?.({ loaded: 1 })
    await vi.advanceTimersByTimeAsync(29_999)
    xhr.onprogress?.({ loaded: 1 })
    expect(requestedRoutes()).toEqual([`GET ${linkEndpoint}`, `GET ${relayOutput}`])
    await vi.advanceTimersByTimeAsync(1)
    await completed
    expect(xhr.abort).toHaveBeenCalledOnce()
    expect(requestedRoutes().slice(2)).toEqual([`GET ${outputUrl}`, `GET ${proxyOutput}`])
    expect(request.mock.calls.slice(2).map(([, , options]) => options.timeout)).toEqual([undefined, undefined])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("falls back at the 30-minute download cap even with ongoing progress", async () => {
    request.mockResolvedValueOnce(reply({ relay_url: relayOutput, url: outputUrl }))
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce({ status: 200, response: bytes.buffer })

    const completed = expect(api.downloadOutput("job-1", "pdf")).resolves.toEqual(bytes)
    await vi.advanceTimersByTimeAsync(0)
    const [xhr] = relayRequests
    for (let loaded = 1; loaded < 90; loaded++) {
      await vi.advanceTimersByTimeAsync(20_000)
      xhr.onprogress?.({ loaded })
    }
    await vi.advanceTimersByTimeAsync(19_999)
    expect(requestedRoutes().at(-1)).toBe(`GET ${relayOutput}`)
    await vi.advanceTimersByTimeAsync(1)
    await completed
    expect(requestedRoutes().at(-1)).toBe(`GET ${outputUrl}`)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each<{ relay?: string | null; failures: string[]; order: string[] }>([
    { relay: relayOutput, failures: [], order: [relayOutput] },
    { relay: relayOutput, failures: [relayOutput], order: [relayOutput, outputUrl] },
    { relay: relayOutput, failures: [relayOutput, outputUrl], order: [relayOutput, outputUrl, proxyOutput] },
    { relay: null, failures: [outputUrl], order: [outputUrl, proxyOutput] },
    { relay: undefined, failures: [], order: [outputUrl] },
  ])("tries output URLs in order $order", async ({ relay, failures, order }) => {
    request.mockResolvedValueOnce(reply({
      relay_url: relay, url: outputUrl, proxy_url: proxyOutput, filename: "output.pdf",
    })).mockImplementation(async (_method, url) => {
      if (failures.includes(url)) {
        if (url === relayOutput) return { status: 503 }
        throw new Error("Download failed")
      }
      return { status: 200, response: bytes.buffer }
    })

    await expect(api.downloadOutput("job-1", "pdf")).resolves.toEqual(bytes)
    expect(requestedRoutes()).toEqual([`GET ${linkEndpoint}`, ...order.map((url) => `GET ${url}`)])
    expect(request.mock.calls[0][2].headers.Authorization).toBe(`Bearer ${key}`)
    expect(request.mock.calls.slice(1).every(([, , options]) => !options.headers.Authorization)).toBe(true)
  })
})

describe("edge relay", () => {
  const edgeUrl = "https://edge.example.test/upload?sig=test"
  const edgeOutput = "https://edge.example.test/output?sig=test"
  const relayOutput = "https://relay.example.test/output"
  const originOutput = "https://storage.example.test/output"
  const proxyOutput = "https://proxy.example.test/output"
  const edgeEndpoint = `${base}/uploads/${encodeURIComponent(uploadId)}/edge`
  const edgeFile = { ...file, bytes: new Uint8Array([1, 2, 3, 4, 5]) }
  const linkEndpoint = `${base}/translations/job-1/outputs/pdf`
  const edgeSession = reply({ upload_url: edgeUrl, chunk_bytes: 2, expires_at: "2026-12-04T00:00:00Z" })
  const outputLink = reply({ edge_url: edgeOutput, relay_url: relayOutput, url: originOutput, proxy_url: proxyOutput })
  const output = { status: 200, response: new Uint8Array([1, 2]).buffer }

  function reservation(edgeThreshold?: number, relayThreshold?: number, id = uploadId, url = signedUrl) {
    return reply({
      upload_id: id,
      upload_url: url,
      edge: edgeThreshold === undefined ? undefined : { upload_threshold_bytes: edgeThreshold },
      relay: relayThreshold === undefined ? undefined : { upload_threshold_bytes: relayThreshold },
    })
  }

  function incomplete(last: number) {
    return { status: 308, getResponseHeader: (name: string) => name === "Range" ? `bytes=0-${last}` : null }
  }

  async function finishUpload() {
    const completed = expect(api.createTranslation(edgeFile, opts)).resolves.toEqual(job)
    await Promise.all([vi.runAllTimersAsync(), completed])
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal("ChromeUtils", { importESModule: () => ({ setTimeout, clearTimeout }) })
  })

  afterEach(() => {
    vi.advanceTimersByTime(15 * 60_000)
    shouldSkipEdge()
    rememberEdgeSuccess()
  })

  it.each([undefined, 5, 6])("keeps the existing route with edge threshold %s", async (threshold) => {
    request.mockResolvedValueOnce(reservation(threshold))
      .mockResolvedValueOnce({ status: 200 })
      .mockResolvedValueOnce(reply(job))

    await finishUpload()
    expect(requestedRoutes()).toEqual([
      `POST ${base}/uploads`, `PUT ${directUrl}`, `POST ${base}/translations`,
    ])
  })

  it("uses the hinted edge only and resumes from the offset returned after a lost chunk response", async () => {
    request.mockResolvedValueOnce(reservation(4, 3))
      .mockResolvedValueOnce(edgeSession)
      .mockResolvedValueOnce(incomplete(1))
      .mockRejectedValueOnce(new Error("Connection lost"))
      .mockResolvedValueOnce(incomplete(2))
      .mockResolvedValueOnce({ status: 201 })
      .mockResolvedValueOnce(reply(job))

    await finishUpload()
    expect(requestedRoutes()).toEqual([
      `POST ${base}/uploads`, `POST ${edgeEndpoint}`,
      ...Array(4).fill(`PUT ${edgeUrl.split("?")[0]}`), `POST ${base}/translations`,
    ])
    expect(JSON.parse(String(request.mock.calls[1][2].body))).toEqual({
      file_size: 5, content_type: edgeFile.contentType,
    })
    expect(request.mock.calls.slice(2, 6).map(([, , { body, headers }]) => [headers, body])).toEqual([
      [{ "Content-Range": "bytes 0-1/5" }, new Uint8Array([1, 2])],
      [{ "Content-Range": "bytes 2-3/5" }, new Uint8Array([3, 4])],
      [{ "Content-Range": "bytes */5" }, undefined],
      [{ "Content-Range": "bytes 3-4/5" }, new Uint8Array([4, 5])],
    ])
    expectSubmission()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("tries Beijing with the original reservation after 409 edge_unavailable", async () => {
    const part = "https://relay.example.test/part"
    request.mockResolvedValueOnce(reservation(4, 3))
      .mockResolvedValueOnce(reply({ code: "edge_unavailable" }, 409))
      .mockResolvedValueOnce(reply({ part_bytes: 5, part_count: 1 }))
      .mockResolvedValueOnce(reply({ urls: [{ part_number: 1, url: part }] }))
      .mockResolvedValueOnce({ status: 200, getResponseHeader: () => '"part-1"' })
      .mockResolvedValueOnce(reply({ status: "copying" }, 202))
      .mockResolvedValueOnce(reply({ status: "copied" }))
      .mockResolvedValueOnce(reply(job))

    await finishUpload()
    expect(requestedRoutes()).toEqual([
      `POST ${base}/uploads`, `POST ${edgeEndpoint}`, `POST ${relayUrl}/init`,
      `POST ${relayUrl}/part-urls`, `PUT ${part}`, `POST ${relayUrl}/complete`,
      `GET ${relayUrl}/status`, `POST ${base}/translations`,
    ])
    expectSubmission()
  })

  it("still tries edge on a third file after two 409 edge_unavailable responses", async () => {
    const ids = [uploadId, "second-reservation", "third-reservation"]
    for (const [index, id] of ids.entries()) {
      request.mockResolvedValueOnce(reservation(4, undefined, id))
        .mockResolvedValueOnce(reply({ code: "edge_unavailable" }, 409))
        .mockResolvedValueOnce({ status: 200 })
        .mockResolvedValueOnce(reply(job))
      await expect(api.createTranslation({ ...edgeFile, attachmentId: index + 1 }, opts)).resolves.toEqual(job)
      expect(requestedRoutes().slice(-4)).toEqual([
        `POST ${base}/uploads`, `POST ${base}/uploads/${encodeURIComponent(id)}/edge`,
        `PUT ${directUrl}`, `POST ${base}/translations`,
      ])
    }
  })

  it("submits the original reservation on 409 upload_already_complete", async () => {
    request.mockResolvedValueOnce(reservation(4, 3))
      .mockResolvedValueOnce(reply({ code: "upload_already_complete" }, 409))
      .mockResolvedValueOnce(reply(job))

    await finishUpload()
    expect(requestedRoutes()).toEqual([
      `POST ${base}/uploads`, `POST ${edgeEndpoint}`, `POST ${base}/translations`,
    ])
    expectSubmission()
  })

  it("falls back from a mid-upload edge failure through Beijing to the existing proxy", async () => {
    const relayId = "fresh-relay"
    const freshRelay = `${base}/uploads/${relayId}/relay`
    const freshId = "fresh"
    const freshProxy = `${base}/uploads/${freshId}/proxy`
    request.mockResolvedValueOnce(reservation(4))
      .mockResolvedValueOnce(edgeSession)
      .mockResolvedValueOnce(incomplete(1))
      .mockResolvedValueOnce({ status: 503 })
      .mockResolvedValueOnce({ status: 503 })
      .mockResolvedValueOnce({ status: 503 })
      .mockResolvedValueOnce({ status: 503 })
      .mockResolvedValueOnce(reservation(4, 3, relayId))
      .mockResolvedValueOnce(reply({ detail: { code: "relay_unavailable" } }, 409))
      .mockResolvedValueOnce({ status: 204 })
      .mockResolvedValueOnce(reservation(4, 3, freshId))
      .mockResolvedValueOnce(session(5, "session-1", freshId))
      .mockResolvedValueOnce(progress(5, true, freshId))
      .mockResolvedValueOnce(reply(job))

    await finishUpload()
    expect(requestedRoutes()).toEqual([
      `POST ${base}/uploads`, `POST ${edgeEndpoint}`, ...Array(5).fill(`PUT ${edgeUrl.split("?")[0]}`),
      `POST ${base}/uploads`, `POST ${freshRelay}/init`, `DELETE ${freshRelay}`, `POST ${base}/uploads`,
      `POST ${freshProxy}/init`, `PUT ${freshProxy}/chunk`, `POST ${base}/translations`,
    ])
    expect(request.mock.calls.slice(4, 7).map(([, , options]) => options.headers["Content-Range"])).toEqual(
      Array(3).fill("bytes */5"),
    )
    expectSubmission(freshId)
  })

  it("aborts a stalled edge PUT and uses the fresh reservation's direct upload URL", async () => {
    const freshId = "fresh-direct"
    const freshDirectUrl = "https://storage.googleapis.com/bucket/fresh.pdf"
    request.mockResolvedValueOnce(reservation(4, 3))
      .mockResolvedValueOnce(edgeSession)
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(reservation(4, undefined, freshId, `${freshDirectUrl}?X-Goog-Signature=fresh`))
      .mockResolvedValueOnce({ status: 200 })
      .mockResolvedValueOnce(reply(job))
    const completed = expect(api.createTranslation(edgeFile, opts)).resolves.toEqual(job)
    await vi.advanceTimersByTimeAsync(29_999)
    expect(relayRequests[0].abort).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await completed
    expect(relayRequests[0].abort).toHaveBeenCalledOnce()
    expect(requestedRoutes()).toEqual([
      `POST ${base}/uploads`, `POST ${edgeEndpoint}`, `PUT ${edgeUrl.split("?")[0]}`,
      `POST ${base}/uploads`, `PUT ${freshDirectUrl}`, `POST ${base}/translations`,
    ])
    expectSubmission(freshId)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("falls back from a stalled edge GET to Beijing, the origin URL, then the proxy", async () => {
    request.mockResolvedValueOnce(outputLink)
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce({ status: 503 })
      .mockRejectedValueOnce(new Error("Direct download failed"))
      .mockResolvedValueOnce(output)

    const completed = expect(api.downloadOutput("job-1", "pdf")).resolves.toEqual(new Uint8Array([1, 2]))
    await vi.advanceTimersByTimeAsync(29_999)
    expect(requestedRoutes()).toEqual([`GET ${linkEndpoint}`, `GET ${edgeOutput.split("?")[0]}`])
    await vi.advanceTimersByTimeAsync(1)
    await completed
    expect(relayRequests[0].abort).toHaveBeenCalledOnce()
    expect(requestedRoutes().slice(2)).toEqual([`GET ${relayOutput}`, `GET ${originOutput}`, `GET ${proxyOutput}`])
    expect(request.mock.calls[1][2].headers).toEqual({})
    expect(vi.getTimerCount()).toBe(0)
  })

  it("shares the pause across transfers after two different files fail and retries after 15 minutes", async () => {
    for (const id of [uploadId, "new-reservation"]) {
      const freshId = `${id}-fallback`
      request.mockResolvedValueOnce(reservation(4, undefined, id))
        .mockResolvedValueOnce(reply(null, 503))
        .mockResolvedValueOnce(reservation(4, undefined, freshId))
        .mockResolvedValueOnce({ status: 200 })
        .mockResolvedValueOnce(reply(job))
      await expect(api.createTranslation({ ...edgeFile, attachmentId: 1 }, opts)).resolves.toEqual(job)
      expect(requestedRoutes().slice(-5)).toEqual([
        `POST ${base}/uploads`, `POST ${base}/uploads/${encodeURIComponent(id)}/edge`,
        `POST ${base}/uploads`, `PUT ${directUrl}`, `POST ${base}/translations`,
      ])
    }
    expect(requestedRoutes().filter((route) => route.endsWith("/edge"))).toHaveLength(2)

    const download = (id: string) => api.downloadOutput(id, "pdf")
    async function failAtEdge(id: string) {
      request.mockResolvedValueOnce(outputLink)
        .mockResolvedValueOnce({ status: 403 })
        .mockResolvedValueOnce(output)
      await download(id)
    }

    await failAtEdge("job-1")
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1)
    request.mockResolvedValueOnce(outputLink).mockResolvedValueOnce(output)
    await download("job-2")

    await vi.advanceTimersByTimeAsync(1)
    request.mockResolvedValueOnce(outputLink).mockResolvedValueOnce(output)
    await download("job-3")
    expect(requestedRoutes().slice(10)).toEqual([
      `GET ${linkEndpoint}`, `GET ${edgeOutput.split("?")[0]}`, `GET ${relayOutput}`,
      `GET ${base}/translations/job-2/outputs/pdf`, `GET ${relayOutput}`,
      `GET ${base}/translations/job-3/outputs/pdf`, `GET ${edgeOutput.split("?")[0]}`,
    ])
  })

  it("counts failed formats from one job once and resets the streak on edge success", async () => {
    for (const [id, format, status] of [["job-1", "pdf", 403], ["job-1", "docx", 403], ["job-2", "pdf", 200],
      ["job-3", "pdf", 403], ["job-4", "pdf", 200]] as const) {
      request.mockResolvedValueOnce(outputLink)
        .mockResolvedValueOnce({ ...output, status })
      if (status === 403) request.mockResolvedValueOnce(output)
      await expect(api.downloadOutput(id, format)).resolves.toEqual(new Uint8Array([1, 2]))
    }
    expect(requestedRoutes().filter((route) => route === `GET ${edgeOutput.split("?")[0]}`)).toHaveLength(5)
  })
})
