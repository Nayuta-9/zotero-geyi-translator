import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { clearCredentials } from "../modules/auth"
import { config } from "./config"
import { api, type TranslateOptions } from "./api"
import { getString } from "./locale"

const base = "https://example.test/v1"
const key = "sk_test"
const uploadId = "uploads/owner/reservation.pdf"
const directUrl = "https://storage.googleapis.com/bucket/reservation.pdf"
const signedUrl = `${directUrl}?X-Goog-Signature=test-signature`
const proxyUrl = `${base}/uploads/uploads%2Fowner%2Freservation.pdf/proxy`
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
}) => Promise<{ status: number; responseText?: string }>>()

function reply(body: unknown, status = 200) {
  return { status, responseText: JSON.stringify(body) }
}

const sessionExpired = reply({ detail: { code: "upload_session_expired", message: "上传会话已失效,请重新上传" } }, 409)
const alreadyComplete = reply({ detail: { code: "upload_already_complete", message: "Upload already complete" } }, 409)

function reserve(transfer_route?: "direct" | "proxied") {
  return reply({ upload_id: uploadId, upload_url: signedUrl, transfer_route })
}

function session(total = file.bytes.length, sessionId = "session-1") {
  return reply({
    gcs_path: uploadId,
    session: sessionId,
    exp: 1_900_000_000,
    sig: "test-envelope-signature",
    total,
    chunk_bytes: chunkBytes,
  })
}

function progress(committed: number, done: boolean) {
  return reply({ gcs_path: uploadId, committed, done })
}

function requestedRoutes() {
  return request.mock.calls.map(([method, url]) => `${method} ${url.split("?")[0]}`)
}

function expectSubmission() {
  const [method, url, options] = request.mock.lastCall!
  expect([method, url]).toEqual(["POST", `${base}/translations`])
  expect(new URLSearchParams(String(options.body)).get("upload_id")).toBe(uploadId)
  for (const [, url, { headers }] of request.mock.calls) {
    expect(headers["X-Geyi-Client"]).toBe(config.userAgent)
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

beforeEach(() => {
  request.mockReset()
  vi.mocked(clearCredentials).mockClear()
  stubZotero()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("ordinary API errors", () => {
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
    ["zh-CN", "文件会直接上传至云存储。无法直传时，由格译服务器转发。"],
    ["en-US", "Files are uploaded directly to cloud storage, or through Geyi’s server when direct upload is unavailable."],
  ])("describes both upload routes in %s settings", (locale, message) => {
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
