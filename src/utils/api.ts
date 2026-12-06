import { clearCredentials, getCredentials } from "../modules/auth"
import { rememberEdgeFallback, rememberEdgeSuccess, shouldSkipEdge } from "./edge-session"
import { withPluginIdentity } from "./http"
import { getString } from "./locale"

// Credentials (api_key and api_base_url) come from encrypted prefs written by
// the auth flow in modules/auth. Requests use Zotero.HTTP.request, which is
// exempt from web CORS. Its body accepts only string | Uint8Array, so FormData
// is unavailable. Reserve the file, upload raw bytes, then create the job with
// a form-urlencoded request. For large files, the reservation can offer edge
// and domestic relays before the direct upload or chunked proxy.

const GCS_UPLOAD_STALL_MS = 30_000
const GCS_FINALIZE_STALL_MS = 120_000
const PROXY_INIT_TIMEOUT_MS = 130_000
const PROXY_CHUNK_TIMEOUT_BASE_MS = 60_000
const PROXY_CHUNK_TIMEOUT_BYTES_PER_SECOND = 512 * 1024
const PROXY_CHUNK_TIMEOUT_MAX_MS = 15 * 60_000
const PROXY_CHUNK_QUANTUM = 256 * 1024
const PROXY_CHUNK_MAX_BYTES = 30 * 1024 * 1024
const PROXY_CHUNK_RETRY_DELAYS_MS = [1_000, 3_000]
const RELAY_STALL_MS = 30_000
const RELAY_COPY_TIMEOUT_MS = 10 * 60_000
const RELAY_PART_RETRY_DELAYS_MS = [500, 1_000]
const RELAY_STATUS_RETRY_DELAYS_MS = [250, 500, 1_000]
const RELAY_API_TIMEOUT_MS = 15_000
const RELAY_DOWNLOAD_CAP_MS = 30 * 60_000
const EDGE_CHUNK_ATTEMPTS = 3
const EDGE_MAX_CHUNK_BYTES = 16 * 1024 * 1024

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string, readonly code?: string) {
    super(message)
    this.status = status
  }
}

const PAYMENT_REQUIRED_CODE = "download_requires_payment"

export function isPaymentRequired(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 402 && error.code === PAYMENT_REQUIRED_CODE
}

export interface AccountInfo {
  email: string
  credit_balance: number
  available: number
  held: number
  membership_tier: string | null
  membership_active: boolean
  tier_expires_at: string | null
  // GEYI-423 起 /v1/me 下发的权益与档位上限。**全部 optional**:字段缺失
  // (旧后端 / 灰度期间)时值为 undefined,而 undefined ≠ 空数组 —— 这个区别正是
  // fail-OPEN 的判据来源,见 modules/memberFeatures。不许在插件里按 membership_tier
  // 反推权益(那是 GEYI-403 明令禁止的第二事实源)。
  member_features?: string[]
  concurrent_translate_limit?: number | null
  batch_upload_limit?: number | null
  max_file_mb?: number | null
}

export interface Job {
  id: string
  status: "queued" | "processing" | "succeeded" | "failed" | "canceled"
  progress: number | null
  page_count: number | null
  filename: string | null
  source_language?: string | null
  target_language?: string | null
  layout_mode?: string | null
  precision_mode?: string | null
  error: string | null
  created_at?: string | null
  completed_at?: string | null
  // Result fields are sent only for a succeeded job and only by newer backends;
  // an absent or null field means unknown (see modules/resultGaps).
  result_status?: "usable" | "partial" | "unusable" | null
  failed_paragraphs?: number | null
  missing_formats?: string[] | null
  incomplete_formats?: string[] | null
  low_coverage_pages?: number[] | null
}

export interface JobList {
  data: Job[]
  count: number
  skip: number
  limit: number
}

export interface GlossaryEntry {
  id: string
  src: string
  dst: string
  info: string
  case_sensitive: boolean
}

export interface GlossaryList {
  data: GlossaryEntry[]
  count: number
  note?: string | null
}

export interface OutputItem {
  format: string
  filename: string
}

/** A format that was not generated, or was generated incomplete; it may also be listed in outputs. */
export interface SkippedOutput {
  format: string
  reason: string
}

export interface OutputList {
  outputs: OutputItem[]
  skipped?: SkippedOutput[]
}

export interface TranslateOptions {
  targetLanguage: string
  sourceLanguage?: string
  layoutMode: string
  precisionMode: string
  bilingual?: boolean
  outputFormats?: string[]
  speed?: "fast" | "slow"
}

interface UploadFile {
  name: string
  bytes: Uint8Array
  contentType: string
  attachmentId?: number
}

interface UploadTarget {
  upload_id: string
  upload_url: string
  transfer_route?: "direct" | "proxied"
  edge?: { upload_threshold_bytes: number }
  relay?: { upload_threshold_bytes: number }
}

interface EdgeUploadSession {
  upload_url: string
  chunk_bytes: number
  expires_at: string
}

interface DownloadTarget {
  url: string
  filename: string
  proxy_url?: string | null
  relay_url?: string | null
  edge_url?: string | null
}

interface RelaySession {
  part_bytes: number
  part_count: number
}

interface RelayPart {
  part_number: number
  etag: string
}

interface RelayStatus {
  status: "uploading" | "copying" | "copied" | "failed"
  uploaded_parts?: RelayPart[]
}

type UploadProgress = (bytes: number) => void


interface ProxySession {
  gcs_path: string
  session: string
  exp: number
  sig: string
  total: number
  chunk_bytes: number
}

interface ProxyProgress {
  done: boolean
  committed: number
  gcs_path: string
}

function requireCreds(): { key: string; base: string } {
  const c = getCredentials()
  if (!c) throw new ApiError(401, "Not signed in")
  return c
}

function authHeaders(key: string): Record<string, string> {
  return { Authorization: `Bearer ${key}` }
}

function parseErrorDetail(text: string | undefined): { message?: string; code?: string } {
  if (!text) return {}
  try {
    const payload = JSON.parse(text)
    const detail = payload?.detail
    return {
      message: typeof detail === "string" ? detail :
        typeof detail?.message === "string" ? detail.message : undefined,
      code: typeof payload?.code === "string" ? payload.code :
        typeof detail?.code === "string" ? detail.code : undefined,
    }
  } catch {
    return {}
  }
}

/** Reads JSON and preserves the backend's error detail for ordinary API calls. */
async function requestJSON(
  method: string,
  url: string,
  opts: {
    headers?: Record<string, string>
    body?: string | Uint8Array
    singleAttempt?: boolean
    timeout?: number
    requestObserver?: (xhr: XMLHttpRequest) => void
  } = {},
): Promise<any> {
  let xhr: XMLHttpRequest
  try {
    xhr = await Zotero.HTTP.request(method, url, withPluginIdentity(url, {
      headers: opts.headers,
      body: opts.body,
      responseType: "text",
      timeout: opts.timeout,
      ...(opts.requestObserver ? { requestObserver: opts.requestObserver } : {}),
      // The caller checks committed bytes before retrying a chunk.
      ...(opts.singleAttempt ? { successCodes: false, noCache: true, debug: false } : {}),
    }))
  } catch (e: any) {
    if (opts.singleAttempt && isUploadCancelled(e)) throw e
    // Zotero's UnexpectedStatusException exposes the response as xmlhttp.
    const paymentResponse: XMLHttpRequest | undefined = e?.xhr ?? e?.xmlhttp
    if (paymentResponse?.status === 402) {
      const { code, message } = parseErrorDetail(paymentResponse.responseText)
      if (code === PAYMENT_REQUIRED_CODE) {
        throw new ApiError(402, message || "HTTP 402", code)
      }
    }
    const exhr: XMLHttpRequest | undefined = e?.xhr
    if (exhr) {
      const { message } = parseErrorDetail(exhr.responseText)
      if (exhr.status === 401) clearCredentials()
      throw new ApiError(exhr.status, message || `HTTP ${exhr.status}`)
    }
    throw new ApiError(0, e?.message || "Network error")
  }
  if (opts.singleAttempt && (xhr.status < 200 || xhr.status >= 300)) {
    if (xhr.status === 401) clearCredentials()
    const { code } = parseErrorDetail(xhr.responseText)
    throw new ApiError(xhr.status, `HTTP ${xhr.status}`, code)
  }
  const text = xhr.responseText || ""
  return text ? JSON.parse(text) : null
}

function isUploadCancelled(error: unknown): boolean {
  const cancelled = (Zotero.HTTP as typeof Zotero.HTTP & {
    CancelledException?: new () => Error
  }).CancelledException
  return (error as Error | undefined)?.name === "AbortError" ||
    (typeof cancelled === "function" && error instanceof cancelled)
}

function proxyChunkTimeout(bytes: number): number {
  return Math.min(
    PROXY_CHUNK_TIMEOUT_BASE_MS + Math.ceil(bytes / PROXY_CHUNK_TIMEOUT_BYTES_PER_SECOND) * 1000,
    PROXY_CHUNK_TIMEOUT_MAX_MS,
  )
}

function zoteroTimers() {
  // The plugin is loaded in a scope without window timers.
  return ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs") as {
    setTimeout: (callback: () => void, delay: number) => number
    clearTimeout: (timer: number) => void
  }
}

async function tryDirectUpload(url: string, file: UploadFile): Promise<boolean> {
  let stalled = false
  let stopWatchdog: (() => void) | undefined
  try {
    const response = await Zotero.HTTP.request("PUT", url, withPluginIdentity(url, {
      headers: { "Content-Type": file.contentType },
      body: file.bytes,
      timeout: 0, // Disable Zotero's total timeout and watch for idle time instead.
      successCodes: false,
      debug: false,
      requestObserver: (xhr: XMLHttpRequest) => {
        const { setTimeout, clearTimeout } = zoteroTimers()
        const abortStalledUpload = () => {
          stalled = true
          xhr.abort()
        }
        let loaded = 0
        let timer = setTimeout(abortStalledUpload, GCS_UPLOAD_STALL_MS)
        stopWatchdog = () => {
          clearTimeout(timer)
          xhr.upload.onprogress = null
        }
        xhr.upload.onprogress = (event) => {
          if (event.loaded <= loaded) return
          loaded = event.loaded
          clearTimeout(timer)
          const idleLimit = loaded >= file.bytes.length ? GCS_FINALIZE_STALL_MS : GCS_UPLOAD_STALL_MS
          timer = setTimeout(abortStalledUpload, idleLimit)
        }
      },
    }))
    return !stalled && response.status >= 200 && response.status < 300
  } catch (error) {
    if (!stalled && isUploadCancelled(error)) throw error
    return false
  } finally {
    stopWatchdog?.()
  }
}

function uploadQuery(file: UploadFile): string {
  return encodeForm({
    filename: file.name,
    file_size: file.bytes.length,
    content_type: file.contentType || undefined,
  })
}

type PrivilegedXHR = new (options: { mozAnon: boolean }) =>
  XMLHttpRequest & { mozBackgroundRequest: boolean }

let privilegedXHR: PrivilegedXHR | undefined

function requestRelayObject(
  method: "GET" | "PUT",
  url: string,
  body?: Uint8Array,
  observe?: (xhr: XMLHttpRequest) => void,
  contentRange?: string,
): Promise<XMLHttpRequest> {
  // Signed relay URLs use system-principal XHR to avoid default PUT headers
  // and query logging by Zotero.HTTP.
  const XHR = privilegedXHR ??= (Components.utils.Sandbox(
    Services.scriptSecurityManager.getSystemPrincipal(),
    { wantGlobalProperties: ["XMLHttpRequest"] },
  ) as { XMLHttpRequest: PrivilegedXHR }).XMLHttpRequest
  let stopWatchdog: (() => void) | undefined
  return new Promise<XMLHttpRequest>((resolve, reject) => {
    const xhr = new XHR({ mozAnon: true })
    xhr.mozBackgroundRequest = true
    xhr.open(method, url)
    if (contentRange !== undefined) xhr.setRequestHeader("Content-Range", contentRange)
    if (method === "GET") {
      xhr.responseType = "arraybuffer"
      xhr.timeout = RELAY_DOWNLOAD_CAP_MS
      const { setTimeout, clearTimeout } = zoteroTimers()
      const abort = () => xhr.abort()
      let loaded = 0
      let timer = setTimeout(abort, RELAY_STALL_MS)
      stopWatchdog = () => {
        clearTimeout(timer)
        xhr.onprogress = null
      }
      xhr.onprogress = (event) => {
        if (event.loaded <= loaded) return
        loaded = event.loaded
        clearTimeout(timer)
        timer = setTimeout(abort, RELAY_STALL_MS)
      }
    }
    xhr.onload = () => {
      if (contentRange !== undefined || (xhr.status >= 200 && xhr.status < 300)) resolve(xhr)
      else reject(new ApiError(xhr.status, `HTTP ${xhr.status}`))
    }
    xhr.onerror = () => reject(new Error("Relay transfer failed"))
    xhr.ontimeout = () => reject(new Error("Relay transfer timed out"))
    xhr.onabort = () => reject(Object.assign(new Error("Relay transfer cancelled"), { name: "AbortError" }))
    observe?.(xhr)
    const bytes = body?.buffer instanceof ArrayBuffer ? body as Uint8Array<ArrayBuffer> : body && new Uint8Array(body)
    xhr.send(bytes)
  }).finally(() => stopWatchdog?.())
}

function edgeCommittedOffset(xhr: XMLHttpRequest, total: number, end: number, start: number): number {
  if (xhr.status === 200 || xhr.status === 201) {
    if (end === total) return total
    throw new Error("Edge upload completed before the last chunk")
  }
  if (xhr.status !== 308) throw new ApiError(xhr.status, `HTTP ${xhr.status}`)
  const range = xhr.getResponseHeader("Range")
  const match = /^bytes=0-(\d+)$/i.exec(range ?? "")
  const committed = range === null ? 0 : match ? Number(match[1]) + 1 : NaN
  if (!Number.isSafeInteger(committed) || committed < start || committed > end || committed >= total) {
    throw new Error("Invalid edge upload Range")
  }
  return committed
}

async function uploadEdgeChunks(
  { upload_url, chunk_bytes }: EdgeUploadSession,
  file: UploadFile,
  report: UploadProgress,
): Promise<void> {
  const { setTimeout, clearTimeout } = zoteroTimers()
  const total = file.bytes.length
  let active: XMLHttpRequest | undefined
  let stalled = false
  let timer: number | undefined
  let resetWatchdog!: () => void
  const watchdog = new Promise<never>((_, reject) => {
    resetWatchdog = () => {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => {
        stalled = true
        reject(new Error("Edge upload stalled"))
        active?.abort()
      }, RELAY_STALL_MS)
    }
  })

  async function put(range: string, body?: Uint8Array, offset = 0): Promise<XMLHttpRequest> {
    try {
      return await requestRelayObject("PUT", upload_url, body, (xhr) => {
        active = xhr
        let loaded = 0
        xhr.upload.onprogress = (event) => {
          if (!body || event.loaded <= loaded) return
          loaded = event.loaded
          resetWatchdog()
          report(offset + loaded)
        }
      }, range)
    } finally {
      if (active) active.upload.onprogress = null
      active = undefined
    }
  }

  async function transfer() {
    let offset = 0
    while (offset < total) {
      const chunkEnd = Math.min(offset + chunk_bytes, total)
      let queryStatus = false
      for (let attempt = 1; offset < chunkEnd; attempt++) {
        if (stalled) return
        const start = offset
        const end = Math.min(start + chunk_bytes, total)
        if (!queryStatus) {
          try {
            offset = edgeCommittedOffset(
              await put(`bytes ${start}-${end - 1}/${total}`, file.bytes.subarray(start, end), start),
              total, end, start,
            )
          } catch (error) {
            if (stalled || start === 0) throw error
            queryStatus = true
          }
        }
        if (queryStatus) {
          // Ask GCS which bytes it committed before resending a failed chunk.
          try {
            offset = edgeCommittedOffset(await put(`bytes */${total}`), total, end, start)
            queryStatus = false
          } catch (error) {
            if (stalled) throw error
          }
        }
        if (offset > start) resetWatchdog()
        report(offset)
        if (offset >= chunkEnd) break
        if (attempt >= EDGE_CHUNK_ATTEMPTS) throw new Error("Edge upload retries exhausted")
        await Zotero.Promise.delay(1_000 * 2 ** (attempt - 1))
      }
    }
  }

  resetWatchdog()
  try {
    await Promise.race([watchdog, transfer()])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function tryEdgeUpload(
  uploadEndpoint: string,
  key: string,
  file: UploadFile,
  report: UploadProgress,
): Promise<"uploaded" | "unavailable" | "failed"> {
  let sessionGranted = false
  try {
    const session: EdgeUploadSession = await requestJSON("POST", `${uploadEndpoint}/edge`, {
      headers: { ...authHeaders(key), "Content-Type": "application/json" },
      body: JSON.stringify({
        file_size: file.bytes.length,
        content_type: file.contentType || "application/octet-stream",
      }),
      singleAttempt: true,
      timeout: RELAY_STALL_MS,
    })
    sessionGranted = true
    if (!session?.upload_url || !Number.isSafeInteger(session.chunk_bytes) ||
        session.chunk_bytes <= 0 || session.chunk_bytes > EDGE_MAX_CHUNK_BYTES) {
      throw new Error("Invalid edge upload session")
    }
    await uploadEdgeChunks(session, file, report)
  } catch (error) {
    const initConflict = !sessionGranted && error instanceof ApiError && error.status === 409
    if (initConflict) {
      if (error.code === "edge_unavailable") return "unavailable"
      if (error.code !== "upload_already_complete") return "failed"
    } else {
      const fileKey = file.attachmentId ?? uploadEndpoint
      rememberEdgeFallback(JSON.stringify(["upload", fileKey]))
      return "failed"
    }
  }
  rememberEdgeSuccess()
  return "uploaded"
}

function isTransientRelayError(error: unknown): boolean {
  return error instanceof ApiError &&
    (error.status === 0 || error.status === 429 || (error.status >= 500 && error.status < 600))
}

async function readRelayStatus(
  requestStatus: (timeout: number) => Promise<RelayStatus>,
): Promise<RelayStatus> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestStatus(RELAY_API_TIMEOUT_MS)
    } catch (error) {
      const delay = RELAY_STATUS_RETRY_DELAYS_MS[attempt]
      if (!isTransientRelayError(error) || delay === undefined) throw error
      await Zotero.Promise.delay(delay)
    }
  }
}

async function uploadRelayParts(
  url: string,
  headers: Record<string, string>,
  file: UploadFile,
  onProgress: UploadProgress,
): Promise<void> {
  const { setTimeout, clearTimeout } = zoteroTimers()
  const active = new Set<XMLHttpRequest>()
  let stopped = false
  let activeParts = 0
  let timer: number | undefined
  let resetWatchdog!: () => void
  function clearWatchdog() {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  const watchdog = new Promise<never>((_, reject) => {
    resetWatchdog = () => {
      clearWatchdog()
      if (activeParts > 0) {
        timer = setTimeout(() => reject(new Error("Relay upload stalled")), RELAY_STALL_MS)
      }
    }
  })

  async function track<T>(
    send: (observe: (xhr: XMLHttpRequest) => void) => Promise<T>,
    progress?: UploadProgress,
  ): Promise<T> {
    if (stopped) throw new Error("Relay upload stopped")
    let xhr: XMLHttpRequest | undefined
    // Control requests have their own timeouts. Only active PUTs need the idle watchdog.
    if (progress && ++activeParts === 1) resetWatchdog()
    try {
      return await send((request) => {
        xhr = request
        active.add(request)
        if (progress) request.upload.onprogress = (event) => progress(event.loaded)
      })
    } finally {
      if (xhr) {
        active.delete(xhr)
        if (progress) xhr.upload.onprogress = null
      }
      if (progress && --activeParts === 0) clearWatchdog()
    }
  }

  function control<T>(method: string, path: string, body?: object, timeout?: number): Promise<T> {
    return track((requestObserver) => requestJSON(method, `${url}${path}`, {
      headers,
      body: body && JSON.stringify(body),
      singleAttempt: true,
      requestObserver,
      timeout,
    }))
  }

  function status(): Promise<RelayStatus> {
    return readRelayStatus((timeout) => control("GET", "/status", undefined, timeout))
  }

  async function transfer(): Promise<void> {
    const { part_bytes: partBytes, part_count: partCount } =
      await control<RelaySession>("POST", `/init?${uploadQuery(file)}`)
    if (!Number.isSafeInteger(partBytes) || partBytes <= 0 || partCount < 1 ||
        partCount !== Math.ceil(file.bytes.length / partBytes)) {
      throw new Error("Invalid relay upload session")
    }
    const etags = new Map<number, string>()
    const highWater = new Map<number, number>()
    let uploaded = 0

    function partSize(part: number): number {
      return Math.min(partBytes, file.bytes.length - (part - 1) * partBytes)
    }

    function recordProgress(part: number, loaded: number): void {
      const previous = highWater.get(part) ?? 0
      if (stopped || loaded <= previous) return
      highWater.set(part, loaded)
      uploaded += loaded - previous
      resetWatchdog()
      onProgress(uploaded)
    }

    function recordPart(part: number, etag: string): void {
      if (stopped) return
      if (!etags.has(part)) resetWatchdog()
      etags.set(part, etag)
      recordProgress(part, partSize(part))
    }

    function uploadedParts(status: RelayStatus): RelayPart[] {
      return (status.uploaded_parts ?? []).filter(({ part_number, etag }) =>
        Number.isInteger(part_number) && part_number >= 1 && part_number <= partCount && etag,
      )
    }

    async function reconcile(): Promise<void> {
      const current = await status()
      if (current.status !== "uploading") throw new Error("Relay upload is no longer accepting parts")
      for (const { part_number, etag } of uploadedParts(current)) {
        if (!etags.has(part_number)) recordPart(part_number, etag)
      }
    }

    async function complete(parts: RelayPart[]): Promise<void> {
      for (let attempt = 0; ; attempt++) {
        try {
          const result = await control<RelayStatus>("POST", "/complete", { parts })
          if (result.status === "failed") throw new Error("Relay copy failed")
          return
        } catch (error) {
          if (!isTransientRelayError(error)) throw error
          const current = await status()
          if (current.status === "copying" || current.status === "copied") return
          if (attempt > 0 || current.status !== "uploading") throw error

          const confirmed = new Map(uploadedParts(current).map(({ part_number, etag }) => [part_number, etag]))
          if (confirmed.size !== partCount) throw error
          parts = parts.map(({ part_number }) => ({ part_number, etag: confirmed.get(part_number)! }))
        }
      }
    }

    async function put(part: number, signedUrl: string): Promise<void> {
      if (etags.has(part)) return
      const offset = (part - 1) * partBytes
      try {
        const response = await track(
          (observe) => requestRelayObject("PUT", signedUrl, file.bytes.subarray(offset, offset + partBytes), observe),
          (loaded) => recordProgress(part, Math.min(loaded, partSize(part))),
        )
        const etag = response.getResponseHeader("ETag")
        if (etag) recordPart(part, etag)
      } catch (error) {
        if (stopped || isUploadCancelled(error)) throw error
        // A lost response may still have left a part in OSS. Check status before retrying.
      }
    }

    async function uploadPart(part: number, signedUrl: string, firstAttemptDone: boolean): Promise<void> {
      if (!firstAttemptDone) await put(part, signedUrl)
      for (const delay of RELAY_PART_RETRY_DELAYS_MS) {
        if (etags.has(part)) return
        await Zotero.Promise.delay(delay)
        await reconcile()
        await put(part, signedUrl)
      }
      if (!etags.has(part)) throw new Error("Relay part retries exhausted")
    }

    const partNumbers = Array.from({ length: partCount }, (_, index) => index + 1)
    for (let offset = 0; offset < partCount; offset += 20) {
      const batch = partNumbers.slice(offset, offset + 20).filter((part) => !etags.has(part))
      if (!batch.length) continue
      const { urls } = await control<{ urls: { part_number: number; url: string }[] }>(
        "POST", "/part-urls", { part_numbers: batch },
      )
      const signedUrls = new Map(urls.map(({ part_number, url: signedUrl }) => [part_number, signedUrl]))
      const signedParts = batch.map((part) => {
        const signedUrl = signedUrls.get(part)
        if (!signedUrl) throw new Error("Missing relay part URL")
        return { part, signedUrl }
      })
      const firstParts = offset === 0 ? signedParts.splice(0, 2) : []
      if (firstParts.length) {
        await Promise.all(firstParts.map(({ part, signedUrl }) => put(part, signedUrl)))
        // Check for a lost PUT response before giving up on the first two parts.
        if (firstParts.length === 2 && !firstParts.some(({ part }) => etags.has(part))) {
          await reconcile()
          if (!firstParts.some(({ part }) => etags.has(part))) throw new Error("Relay probe failed")
        }
        await Promise.all(firstParts.map(({ part, signedUrl }) => uploadPart(part, signedUrl, true)))
      }
      for (let i = 0; i < signedParts.length; i += 3) {
        await Promise.all(signedParts.slice(i, i + 3).map(({ part, signedUrl }) => uploadPart(part, signedUrl, false)))
      }
    }
    await complete(partNumbers.map((part_number) => ({ part_number, etag: etags.get(part_number)! })))
  }

  try {
    await Promise.race([watchdog, transfer()])
  } finally {
    stopped = true
    clearWatchdog()
    for (const xhr of active) xhr.abort()
  }
}

async function waitForRelayCopy(url: string, headers: Record<string, string>): Promise<void> {
  const deadline = Date.now() + RELAY_COPY_TIMEOUT_MS
  for (let interval = 2_000; Date.now() < deadline; interval = Math.min(interval + 1_000, 5_000)) {
    await Zotero.Promise.delay(Math.min(interval, deadline - Date.now()))
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    let status: RelayStatus
    try {
      status = await requestJSON("GET", `${url}/status`, {
        headers,
        singleAttempt: true,
        timeout: Math.min(remaining, RELAY_API_TIMEOUT_MS),
      })
    } catch (error) {
      if (isTransientRelayError(error)) continue
      throw error
    }
    if (status.status === "copied" && Date.now() < deadline) return
    if (status.status === "failed") throw new Error("Relay copy failed")
  }
  throw new Error("Relay copy timed out")
}

async function tryRelayUpload(url: string, key: string, file: UploadFile, onProgress: UploadProgress): Promise<boolean> {
  const headers = { ...authHeaders(key), "Content-Type": "application/json" }
  try {
    await uploadRelayParts(url, headers, file, onProgress)
    await waitForRelayCopy(url, headers)
    return true
  } catch (error) {
    try {
      await requestJSON("DELETE", url, { headers, singleAttempt: true, timeout: RELAY_API_TIMEOUT_MS })
    } catch {
      // Cleanup is best effort. The original failure determines whether to fall back.
    }
    if (isUploadCancelled(error)) throw error
    return false
  }
}

function isProxySessionInvalid(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 409 || error.status === 403)
}

function stopProxyRetry(error: unknown): boolean {
  return isUploadCancelled(error) || isProxySessionInvalid(error) ||
    (error instanceof ApiError && error.status === 401)
}

async function uploadProxySession(
  url: string,
  headers: Record<string, string>,
  file: UploadFile,
  onProgress?: UploadProgress,
): Promise<void> {
  const total = file.bytes.length
  let init: ProxySession
  try {
    init = await requestJSON("POST", `${url}/init?${uploadQuery(file)}`, {
      headers,
      singleAttempt: true,
      timeout: PROXY_INIT_TIMEOUT_MS,
    })
  } catch (error) {
    if (error instanceof ApiError && error.status === 409 && error.code === "upload_already_complete") return
    throw error
  }
  if (init.total !== total || !Number.isInteger(init.chunk_bytes) ||
      init.chunk_bytes <= 0 || init.chunk_bytes > PROXY_CHUNK_MAX_BYTES ||
      init.chunk_bytes % PROXY_CHUNK_QUANTUM !== 0) {
    throw new Error("Invalid proxy upload session")
  }
  const envelope = {
    ...headers,
    "X-Upload-Gcs-Path": init.gcs_path,
    "X-Upload-Session": init.session,
    "X-Upload-Exp": String(init.exp),
    "X-Upload-Sig": init.sig,
    "X-Upload-Total": String(init.total),
  }
  let offset = 0
  let attempts = 0

  function validateProgress(progress: ProxyProgress): ProxyProgress {
    if (progress.gcs_path !== init.gcs_path || typeof progress.done !== "boolean" ||
        !Number.isInteger(progress.committed) || progress.committed < offset ||
        progress.committed > total || (progress.done && progress.committed !== total)) {
      throw new Error("Invalid proxy upload progress")
    }
    return progress
  }

  async function status(): Promise<ProxyProgress> {
    return validateProgress(await requestJSON("GET", `${url}/status`, {
      headers: envelope,
      singleAttempt: true,
    }))
  }

  while (offset < total) {
    const body = file.bytes.subarray(offset, offset + init.chunk_bytes)
    try {
      const progress = validateProgress(await requestJSON("PUT", `${url}/chunk`, {
        headers: {
          ...envelope,
          "Content-Length": String(body.length),
          "Content-Type": "application/octet-stream",
          "X-Upload-Offset": String(offset),
        },
        body,
        singleAttempt: true,
        timeout: proxyChunkTimeout(body.length),
      }))
      onProgress?.(progress.committed)
      if (progress.done) return
      if (progress.committed === offset) throw new Error("Proxy upload stalled")
      offset = progress.committed
      attempts = 0
    } catch (error) {
      if (stopProxyRetry(error)) throw error
      try {
        const progress = await status()
        onProgress?.(progress.committed)
        if (progress.done) return
        if (progress.committed > offset) {
          offset = progress.committed
          attempts = 0
          continue
        }
      } catch (statusError) {
        if (stopProxyRetry(statusError)) throw statusError
        // A failed status check leaves the last confirmed offset in place.
      }
      const delay = PROXY_CHUNK_RETRY_DELAYS_MS[attempts]
      if (delay === undefined) throw error
      attempts++
      await Zotero.Promise.delay(delay)
    }
  }

  const final = await status()
  if (!final.done) throw new Error("Proxy upload incomplete")
  onProgress?.(final.committed)
}

async function uploadViaProxy(
  base: string,
  key: string,
  uploadId: string,
  file: UploadFile,
  onProgress?: UploadProgress,
): Promise<void> {
  const url = `${base}/uploads/${encodeURIComponent(uploadId)}/proxy`
  const headers = authHeaders(key)
  try {
    try {
      await uploadProxySession(url, headers, file, onProgress)
    } catch (error) {
      if (!isProxySessionInvalid(error)) throw error
      await uploadProxySession(url, headers, file, onProgress)
    }
  } catch (error) {
    if (isUploadCancelled(error)) throw error
    const { status, code } = error instanceof ApiError ? error : { status: 0 }
    const messageKey = status >= 400 && status < 500
      ? "upload-rejected"
      : status ? "proxy-upload-failed-http" : "proxy-upload-failed"
    throw new ApiError(status, getString(messageKey, { status }), code)
  }
}

function encodeForm(
  fields: Record<string, string | number | boolean | undefined>,
): string {
  return Object.entries(fields)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join("&")
}

export const api = {
  async me(): Promise<AccountInfo> {
    const { key, base } = requireCreds()
    return requestJSON("GET", `${base}/me`, { headers: authHeaders(key) })
  },

  async listGlossaries(skip = 0, limit = 100): Promise<GlossaryList> {
    const { key, base } = requireCreds()
    return requestJSON(
      "GET",
      `${base}/glossaries?skip=${encodeURIComponent(skip)}&limit=${encodeURIComponent(limit)}`,
      { headers: authHeaders(key) },
    )
  },

  /** Uploads the file and starts a translation job using its reservation. */
  async createTranslation(
    file: UploadFile,
    opts: TranslateOptions,
    onUploadProgress?: UploadProgress,
  ): Promise<Job> {
    const { key, base } = requireCreds()

    // 1. Reserve the upload.
    const reserve = (): Promise<UploadTarget> => requestJSON("POST", `${base}/uploads`, {
      headers: { ...authHeaders(key), "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: file.name,
        content_type: file.contentType,
        file_size: file.bytes.length,
      }),
    })
    let target = await reserve()

    // 2. Upload the raw bytes.
    let reportedBytes = 0
    const reportProgress: UploadProgress = (bytes) => {
      if (bytes <= reportedBytes) return
      reportedBytes = bytes
      onUploadProgress?.(bytes)
    }
    const uploadEndpoint = `${base}/uploads/${encodeURIComponent(target.upload_id)}`
    const edgeResult = target.edge && file.bytes.length > target.edge.upload_threshold_bytes &&
      !shouldSkipEdge() && await tryEdgeUpload(uploadEndpoint, key, file, reportProgress)
    if (edgeResult === "failed") {
      // The edge attempt may have outlasted the reservation or its signed URL.
      target = await reserve()
    }
    const uploadedAtEdge = edgeResult === "uploaded"
    if (!uploadedAtEdge && target.relay && file.bytes.length > target.relay.upload_threshold_bytes) {
      const relayUrl = `${base}/uploads/${encodeURIComponent(target.upload_id)}/relay`
      if (!(await tryRelayUpload(relayUrl, key, file, reportProgress))) {
        // The backend refuses to create a job from a reservation whose relay
        // row was cancelled or failed, so the proxy fallback always starts
        // from a fresh reservation.
        target = await reserve()
        await uploadViaProxy(base, key, target.upload_id, file, reportProgress)
      }
    } else if (!uploadedAtEdge &&
        (target.transfer_route === "proxied" || !(await tryDirectUpload(target.upload_url, file)))) {
      await uploadViaProxy(base, key, target.upload_id, file)
    }

    // 3. Create the translation job.
    return requestJSON("POST", `${base}/translations`, {
      headers: {
        ...authHeaders(key),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: encodeForm({
        upload_id: target.upload_id,
        filename: file.name,
        file_size: file.bytes.length,
        source_language: opts.sourceLanguage || "auto",
        target_language: opts.targetLanguage,
        layout_mode: opts.layoutMode,
        precision_mode: opts.precisionMode,
        bilingual: opts.bilingual ? "true" : "false",
        on_scanned: "auto_ocr",
        speed: opts.speed || "fast",
      }),
    })
  },

  async getJob(jobId: string): Promise<Job> {
    const { key, base } = requireCreds()
    return requestJSON("GET", `${base}/translations/${jobId}`, {
      headers: authHeaders(key),
    })
  },

  async listJobs(skip = 0, limit = 50): Promise<JobList> {
    const { key, base } = requireCreds()
    return requestJSON(
      "GET",
      `${base}/translations?skip=${encodeURIComponent(skip)}&limit=${encodeURIComponent(limit)}`,
      { headers: authHeaders(key) },
    )
  },

  async listOutputs(jobId: string): Promise<OutputList> {
    const { key, base } = requireCreds()
    return requestJSON("GET", `${base}/translations/${jobId}/outputs`, {
      headers: authHeaders(key),
    })
  },

  async getDownloadUrl(
    jobId: string,
    fmt: string,
  ): Promise<DownloadTarget> {
    const { key, base } = requireCreds()
    return requestJSON("GET", `${base}/translations/${jobId}/outputs/${fmt}`, {
      headers: authHeaders(key),
    })
  },

  async downloadOutput(jobId: string, format: string): Promise<Uint8Array> {
    const { edge_url, relay_url, url, proxy_url } = await api.getDownloadUrl(jobId, format)
    let lastError: unknown
    if (edge_url && !shouldSkipEdge()) {
      try {
        const response = await requestRelayObject("GET", edge_url)
        const bytes = new Uint8Array(response.response)
        rememberEdgeSuccess()
        return bytes
      } catch (error) {
        rememberEdgeFallback(JSON.stringify(["download", jobId]))
        lastError = error
      }
    }
    if (relay_url) {
      try {
        const response = await requestRelayObject("GET", relay_url)
        return new Uint8Array(response.response)
      } catch (error) {
        lastError = error
      }
    }
    for (const candidate of [url, proxy_url]) {
      if (!candidate) continue
      try {
        const response = await Zotero.HTTP.request("GET", candidate, withPluginIdentity(candidate, {
          responseType: "arraybuffer",
        }))
        return new Uint8Array(response.response)
      } catch (error) {
        lastError = error
      }
    }
    throw lastError || new Error(getString("output-download-failed"))
  },
}
