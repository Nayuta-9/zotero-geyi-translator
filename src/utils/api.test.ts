import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { config } from "./config"
import { api, type TranslateOptions } from "./api"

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

describe("createTranslation uploads", () => {
  beforeEach(() => {
    request.mockReset()
    vi.stubGlobal("Zotero", { HTTP: { request, CancelledException } })
  })

  afterEach(() => vi.unstubAllGlobals())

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
      timeout: 61_000,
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

  it("skips the proxy when the direct request is cancelled", async () => {
    const cancelled = new CancelledException("Request cancelled")
    request.mockResolvedValueOnce(reserve("direct")).mockRejectedValueOnce(cancelled)

    await expect(api.createTranslation(file, opts)).rejects.toBe(cancelled)
    expect(requestedRoutes()).toEqual([`POST ${base}/uploads`, `PUT ${directUrl}`])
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
      .mockResolvedValueOnce(reply(null, 409))

    await expect(api.createTranslation(file, opts)).rejects.toMatchObject({
      status: 409,
      message: "Proxied upload failed (HTTP 409). Please retry.",
    })
    expect(requestedRoutes().slice(1)).toEqual([
      `POST ${proxyUrl}/init`, `PUT ${proxyUrl}/chunk`, `GET ${proxyUrl}/status`,
      `POST ${proxyUrl}/init`, `PUT ${proxyUrl}/chunk`,
    ])
  })

  it("stops after three failed attempts and surfaces a clear error", async () => {
    request.mockResolvedValueOnce(reserve("proxied")).mockResolvedValueOnce(session())
    for (let attempt = 0; attempt < 3; attempt++) {
      request.mockResolvedValueOnce(reply({ detail: signedUrl }, 502))
        .mockResolvedValueOnce(progress(0, false))
    }

    await expect(api.createTranslation(file, opts)).rejects.toMatchObject({
      status: 502,
      message: "Proxied upload failed (HTTP 502). Please retry.",
    })
    expect(requestedRoutes().slice(2)).toEqual(Array.from({ length: 3 }).flatMap(() => [
      `PUT ${proxyUrl}/chunk`, `GET ${proxyUrl}/status`,
    ]))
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
