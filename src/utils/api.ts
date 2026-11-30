import { clearCredentials, getCredentials } from "../modules/auth"
import { withPluginIdentity } from "./http"

// Credentials (api_key and api_base_url) come from encrypted prefs written by
// the auth flow in modules/auth. Requests use Zotero.HTTP.request, which is
// exempt from web CORS. Its body accepts only string | Uint8Array, so FormData
// is unavailable. Reserve the file, upload raw bytes, then create the job with
// a form-urlencoded request. Upload directly to the signed URL, or use the
// chunked /uploads/{upload_id}/proxy routes when the backend suggests proxied
// transfer or the direct upload fails.

const UPLOAD_TIMEOUT_BASE_MS = 60_000
const UPLOAD_TIMEOUT_BYTES_PER_SECOND = 512 * 1024
const UPLOAD_TIMEOUT_MAX_MS = 15 * 60_000
const PROXY_CHUNK_QUANTUM = 256 * 1024
const PROXY_CHUNK_MAX_BYTES = 30 * 1024 * 1024
const PROXY_CHUNK_ATTEMPTS = 3

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string, readonly code?: string) {
    super(message)
    this.status = status
  }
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
}

interface UploadTarget {
  upload_id: string
  upload_url: string
  transfer_route?: "direct" | "proxied"
}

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
    const detail = JSON.parse(text)?.detail
    if (typeof detail === "string") return { message: detail }
    return {
      message: typeof detail?.message === "string" ? detail.message : undefined,
      code: typeof detail?.code === "string" ? detail.code : undefined,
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
  } = {},
): Promise<any> {
  let xhr: XMLHttpRequest
  try {
    xhr = await Zotero.HTTP.request(method, url, withPluginIdentity(url, {
      headers: opts.headers,
      body: opts.body,
      responseType: "text",
      timeout: opts.timeout,
      // The caller checks committed bytes before retrying a chunk.
      ...(opts.singleAttempt ? { successCodes: false, noCache: true, debug: false } : {}),
    }))
  } catch (e: any) {
    if (isUploadCancelled(e)) throw e
    const exhr: XMLHttpRequest | undefined = e?.xmlhttp ?? e?.xhr
    if (exhr) {
      const { message, code } = parseErrorDetail(exhr.responseText)
      if (exhr.status === 401) clearCredentials()
      throw new ApiError(exhr.status, message || `HTTP ${exhr.status}`, code)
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

function uploadTimeout(bytes: number): number {
  return Math.min(
    UPLOAD_TIMEOUT_BASE_MS + Math.ceil(bytes / UPLOAD_TIMEOUT_BYTES_PER_SECOND) * 1000,
    UPLOAD_TIMEOUT_MAX_MS,
  )
}

async function tryDirectUpload(url: string, file: UploadFile): Promise<boolean> {
  try {
    const response = await Zotero.HTTP.request("PUT", url, withPluginIdentity(url, {
      headers: { "Content-Type": file.contentType },
      body: file.bytes,
      timeout: uploadTimeout(file.bytes.length),
      successCodes: false,
      debug: false,
    }))
    return response.status >= 200 && response.status < 300
  } catch (error) {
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
): Promise<void> {
  const total = file.bytes.length
  const query = encodeForm({
    filename: file.name,
    file_size: total,
    content_type: file.contentType || undefined,
  })
  let init: ProxySession
  try {
    init = await requestJSON("POST", `${url}/init?${query}`, {
      headers,
      singleAttempt: true,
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
        timeout: uploadTimeout(body.length),
      }))
      if (progress.done) return
      if (progress.committed === offset) throw new Error("Proxy upload stalled")
      offset = progress.committed
      attempts = 0
    } catch (error) {
      if (stopProxyRetry(error)) throw error
      attempts++
      try {
        const progress = await status()
        if (progress.done) return
        offset = progress.committed
      } catch (statusError) {
        if (stopProxyRetry(statusError)) throw statusError
        // A failed status check leaves the last confirmed offset in place.
      }
      if (attempts >= PROXY_CHUNK_ATTEMPTS && offset < total) throw error
    }
  }

  if (!(await status()).done) throw new Error("Proxy upload incomplete")
}

async function uploadViaProxy(
  base: string,
  key: string,
  uploadId: string,
  file: UploadFile,
): Promise<void> {
  const url = `${base}/uploads/${encodeURIComponent(uploadId)}/proxy`
  const headers = authHeaders(key)
  try {
    try {
      await uploadProxySession(url, headers, file)
    } catch (error) {
      if (!isProxySessionInvalid(error)) throw error
      await uploadProxySession(url, headers, file)
    }
  } catch (error) {
    if (isUploadCancelled(error)) throw error
    const { status, code } = error instanceof ApiError ? error : { status: 0 }
    const detail = status ? ` (HTTP ${status})` : ""
    throw new ApiError(status, `Proxied upload failed${detail}. Please retry.`, code)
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
  ): Promise<Job> {
    const { key, base } = requireCreds()

    // 1. Reserve the upload.
    const target: UploadTarget = await requestJSON("POST", `${base}/uploads`, {
      headers: { ...authHeaders(key), "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: file.name,
        content_type: file.contentType,
        file_size: file.bytes.length,
      }),
    })

    // 2. Upload the raw bytes.
    if (target.transfer_route === "proxied" || !(await tryDirectUpload(target.upload_url, file))) {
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
  ): Promise<{ url: string; filename: string; proxy_url?: string | null }> {
    const { key, base } = requireCreds()
    return requestJSON("GET", `${base}/translations/${jobId}/outputs/${fmt}`, {
      headers: authHeaders(key),
    })
  },
}
