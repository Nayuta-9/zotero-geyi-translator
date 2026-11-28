import type { Job, OutputItem, SkippedOutput } from "../utils/api"

/** Result fields of a succeeded job as the plugin keeps them; an absent field is unknown. */
export interface JobResult {
  status?: "usable" | "partial" | "unusable"
  failedParagraphs?: number
  missingFormats?: string[]
  incompleteFormats?: string[]
  lowCoveragePages?: number[]
}

/**
 * What an imported result lacks, as far as the backend reports it.
 *
 * `missingFormats` and `incompleteFormats` hold only formats the task requested
 * or imported; gaps in other formats do not touch the files in Zotero.
 * `unexplained` holds a partial or unusable verdict that none of the listed
 * gaps, nor a gap in a format the plugin does not import, accounts for, as
 * from a backend that names no gaps; null otherwise.
 */
export interface ResultGaps {
  failedParagraphs: number
  lowCoveragePages: number[]
  incompleteFormats: string[]
  missingFormats: string[]
  unexplained: "partial" | "unusable" | null
}

const RESULT_STATUSES = new Set(["usable", "partial", "unusable"])

// Pages listed before the rest is summarized as a count.
const MAX_LISTED_PAGES = 20

// The preserve pipeline names its bilingual PDF `pdf_dual` while the plugin
// requests `pdf_bilingual`; both are the same file for gap reporting.
function canonicalFormat(format: string): string {
  if (format === "md") return "markdown"
  if (format === "pdf_dual") return "pdf_bilingual"
  return format
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === "string" && !!item)
}

function pageList(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter(
    (item): item is number => typeof item === "number" && Number.isInteger(item) && item > 0,
  )
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined
}

/** Reads the result fields of a job; undefined when the job carries none of them. */
export function readJobResult(job: Partial<Job>): JobResult | undefined {
  const result: JobResult = {}
  if (typeof job.result_status === "string" && RESULT_STATUSES.has(job.result_status)) {
    result.status = job.result_status
  }
  const failed = count(job.failed_paragraphs)
  if (failed !== undefined) result.failedParagraphs = failed
  const missing = stringList(job.missing_formats)
  if (missing) result.missingFormats = missing
  const incomplete = stringList(job.incomplete_formats)
  if (incomplete) result.incompleteFormats = incomplete
  const pages = pageList(job.low_coverage_pages)
  if (pages) result.lowCoveragePages = pages
  return Object.keys(result).length ? result : undefined
}

/** Restores a stored {@link JobResult}; anything unreadable is dropped. */
export function sanitizeJobResult(value: unknown): JobResult | undefined {
  if (!value || typeof value !== "object") return undefined
  const stored = value as Record<string, unknown>
  return readJobResult({
    result_status: stored.status as Job["result_status"],
    failed_paragraphs: stored.failedParagraphs as number,
    missing_formats: stored.missingFormats as string[],
    incomplete_formats: stored.incompleteFormats as string[],
    low_coverage_pages: stored.lowCoveragePages as number[],
  })
}

/** Restores stored {@link ResultGaps}; undefined when they are unreadable or empty. */
export function sanitizeResultGaps(value: unknown): ResultGaps | undefined {
  if (!value || typeof value !== "object") return undefined
  const stored = value as Record<string, unknown>
  const gaps: ResultGaps = {
    failedParagraphs: count(stored.failedParagraphs) ?? 0,
    lowCoveragePages: pageList(stored.lowCoveragePages) ?? [],
    incompleteFormats: stringList(stored.incompleteFormats) ?? [],
    missingFormats: stringList(stored.missingFormats) ?? [],
    unexplained:
      stored.unexplained === "partial" || stored.unexplained === "unusable"
        ? stored.unexplained
        : null,
  }
  return hasGaps(gaps) ? gaps : undefined
}

/** Whether the backend named at least one concrete gap of the imported files. */
export function hasListedGaps(gaps: ResultGaps | undefined): boolean {
  return (
    !!gaps &&
    (gaps.failedParagraphs > 0 ||
      gaps.lowCoveragePages.length > 0 ||
      gaps.incompleteFormats.length > 0 ||
      gaps.missingFormats.length > 0)
  )
}

function hasGaps(gaps: ResultGaps): boolean {
  return hasListedGaps(gaps) || gaps.unexplained !== null
}

export interface ResultGapsInput {
  result?: JobResult
  outputs: OutputItem[]
  skipped?: SkippedOutput[]
  /** Formats the task asked for. */
  requested: string[]
  /** Formats the plugin imports into Zotero. */
  imported: string[]
}

/**
 * Gaps of the files the plugin imports; undefined when nothing is known to be
 * missing, which is also the answer for a backend that reports neither result
 * fields nor skipped outputs.
 *
 * A skipped entry for a delivered format marks that file incomplete; one for a
 * format that was not delivered marks the format missing.
 */
export function assessResultGaps(input: ResultGapsInput): ResultGaps | undefined {
  const result = input.result || {}
  const delivered = new Set(input.outputs.map((output) => canonicalFormat(output.format)))
  const skipped = (input.skipped || [])
    .filter((entry) => entry && typeof entry.format === "string")
    .map((entry) => canonicalFormat(entry.format))
  const flaggedIncomplete = new Set([
    ...(result.incompleteFormats || []).map(canonicalFormat),
    ...skipped.filter((format) => delivered.has(format)),
  ])
  const flaggedMissing = new Set([
    ...(result.missingFormats || []).map(canonicalFormat),
    ...skipped.filter((format) => !delivered.has(format)),
  ])
  const imported = [...new Set(input.imported.map(canonicalFormat))]
  const requested = [...new Set(input.requested.map(canonicalFormat))]
  const ours = new Set([...imported, ...requested])

  const incompleteFormats = imported.filter((format) => flaggedIncomplete.has(format))
  const missingFormats = requested.filter(
    (format) => flaggedMissing.has(format) && !delivered.has(format),
  )
  const failedParagraphs = result.failedParagraphs ?? 0
  const lowCoveragePages = result.lowCoveragePages ?? []
  const otherFormatGaps = [...flaggedIncomplete, ...flaggedMissing].some(
    (format) => !ours.has(format),
  )
  const listed =
    incompleteFormats.length > 0 ||
    missingFormats.length > 0 ||
    failedParagraphs > 0 ||
    lowCoveragePages.length > 0
  const unexplained =
    result.status === "unusable"
      ? "unusable"
      : result.status === "partial" && !listed && !otherFormatGaps
        ? "partial"
        : null

  const gaps: ResultGaps = {
    failedParagraphs,
    lowCoveragePages,
    incompleteFormats,
    missingFormats,
    unexplained,
  }
  return hasGaps(gaps) ? gaps : undefined
}

type Translate = (key: string, args?: Record<string, string | number>) => string

function formatLabel(format: string, t: Translate): string {
  if (format === "pdf_bilingual" || format === "pdf_dual") return t("result-format-bilingual-pdf")
  if (format === "markdown") return "Markdown"
  return format.toUpperCase()
}

function pagesLabel(pages: number[], t: Translate): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b)
  const shown = sorted.slice(0, MAX_LISTED_PAGES).join(t("result-list-separator"))
  const rest = sorted.length - MAX_LISTED_PAGES
  return rest > 0 ? t("result-gap-pages-more", { pages: shown, n: rest }) : shown
}

/** One line per gap, in the plugin's language. */
export function describeResultGaps(gaps: ResultGaps, t: Translate): string[] {
  const lines: string[] = []
  if (gaps.failedParagraphs > 0) {
    lines.push(t("result-gap-paragraphs", { n: gaps.failedParagraphs }))
  }
  if (gaps.incompleteFormats.length) {
    const formats = gaps.incompleteFormats
      .map((f) => formatLabel(f, t))
      .join(t("result-list-separator"))
    lines.push(t("result-gap-incomplete", { formats }))
  }
  if (gaps.missingFormats.length) {
    const formats = gaps.missingFormats
      .map((f) => formatLabel(f, t))
      .join(t("result-list-separator"))
    lines.push(t("result-gap-missing", { formats }))
  }
  if (gaps.lowCoveragePages.length) {
    lines.push(t("result-gap-pages", { pages: pagesLabel(gaps.lowCoveragePages, t) }))
  }
  if (gaps.unexplained === "unusable" && lines.length) {
    // The listed gaps are the details; only the verdict is added.
    lines.push(t("result-gap-verdict-unusable"))
  } else if (gaps.unexplained) {
    lines.push(t(`result-gap-unknown-${gaps.unexplained}`))
  }
  return lines
}
