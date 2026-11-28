import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  addVersionSuffix,
  languageSuffix,
  loadTrackedTasks,
  nextVersion,
  outputBaseName,
  saveTrackedTasks,
  type TrackedTask,
  updateTrackedJob,
} from "./taskState"

const prefs = new Map<string, string | number | boolean>()

beforeEach(() => {
  prefs.clear()
  vi.stubGlobal("Zotero", {
    Prefs: {
      get: (key: string) => prefs.get(key),
      set: (key: string, value: string | number | boolean) => prefs.set(key, value),
      clear: (key: string) => prefs.delete(key),
    },
  })
})

describe("GEYI-398 output naming", () => {
  it("brands the output and keeps simplified-Chinese as the unqualified default", () => {
    expect(outputBaseName("paper", "pdf", "zh-CN")).toBe(
      "paper_Translated by Geyi.pdf",
    )
    expect(outputBaseName("paper", "docx", "zh-CN")).toBe(
      "paper_Translated by Geyi.docx",
    )
  })

  it("qualifies the variants that would otherwise collide", () => {
    expect(outputBaseName("paper", "pdf_bilingual", "zh-CN")).toBe(
      "paper_Translated by Geyi (Bilingual).pdf",
    )
    expect(outputBaseName("paper", "pdf", "zh-TW")).toBe(
      "paper_Translated by Geyi (zh-TW).pdf",
    )
    expect(outputBaseName("paper", "pdf_dual", "zh-TW")).toBe(
      "paper_Translated by Geyi (Bilingual, zh-TW).pdf",
    )
  })

  it("keeps useful language suffixes", () => {
    expect(languageSuffix("zh-TW")).toBe("zh-TW")
    expect(languageSuffix("ja-JP")).toBe("ja")
  })

  it("increments versions without skipping the base version", () => {
    const base = "paper_Translated by Geyi.pdf"
    expect(nextVersion(base, [])).toBe(1)
    expect(nextVersion(base, [base])).toBe(2)
    expect(
      nextVersion(base, [
        base,
        "paper_Translated by Geyi_v2.pdf",
        "other.pdf",
      ]),
    ).toBe(3)
    expect(addVersionSuffix(base, 3)).toBe("paper_Translated by Geyi_v3.pdf")
  })

  it("versions the qualified variants independently", () => {
    const base = outputBaseName("paper", "pdf", "zh-TW")
    expect(
      nextVersion(base, [base, "paper_Translated by Geyi.pdf"]),
    ).toBe(2)
  })
})

describe("GEYI-329 tracked task persistence", () => {
  it("round-trips and sorts newest first", () => {
    const makeTask = (jobId: string, submittedAt: string): TrackedTask => ({
      jobId,
      sourceLibraryID: 1,
      sourceAttachmentKey: `source-${jobId}`,
      originalName: `paper-${jobId}`,
      options: {
        targetLanguage: "zh-CN",
        layoutMode: "reflow",
        precisionMode: "high",
      },
      duplicateChoice: "version",
      overwriteItemKeys: [],
      status: "queued",
      progress: 0,
      error: null,
      submittedAt,
      attachedOutputs: [],
    })
    saveTrackedTasks([
      makeTask("old", "2026-07-20T01:00:00.000Z"),
      makeTask("new", "2026-07-20T02:00:00.000Z"),
    ])
    expect(loadTrackedTasks().map((task) => task.jobId)).toEqual(["new", "old"])
  })

  it("rejects malformed persisted data", () => {
    prefs.set("extensions.zotero.geyi.trackedTasks", "not-json")
    expect(loadTrackedTasks()).toEqual([])
  })
})

describe("result completeness kept on the tracked task", () => {
  const task = (overrides: Partial<TrackedTask> = {}): TrackedTask => ({
    jobId: "job-1",
    sourceLibraryID: 1,
    sourceAttachmentKey: "source",
    originalName: "paper",
    options: { targetLanguage: "zh-CN", layoutMode: "reflow", precisionMode: "high" },
    duplicateChoice: "version",
    overwriteItemKeys: [],
    status: "processing",
    progress: 50,
    error: null,
    submittedAt: "2026-11-10T01:00:00.000Z",
    attachedOutputs: [],
    ...overrides,
  })

  it("stores the result fields of a succeeded job", () => {
    saveTrackedTasks([task()])
    updateTrackedJob({
      id: "job-1",
      status: "succeeded",
      progress: 100,
      page_count: 3,
      filename: "paper.pdf",
      error: null,
      result_status: "partial",
      failed_paragraphs: 2,
      missing_formats: [],
      incomplete_formats: [],
      low_coverage_pages: null,
    })
    expect(loadTrackedTasks()[0].result).toEqual({
      status: "partial",
      failedParagraphs: 2,
      missingFormats: [],
      incompleteFormats: [],
    })
  })

  it("keeps a task from an older backend without a result", () => {
    saveTrackedTasks([task()])
    updateTrackedJob({
      id: "job-1",
      status: "succeeded",
      progress: 100,
      page_count: 3,
      filename: "paper.pdf",
      error: null,
    })
    const [stored] = loadTrackedTasks()
    expect(stored.status).toBe("succeeded")
    expect(stored.result).toBeUndefined()
    expect(stored.gaps).toBeUndefined()
  })

  it("restores stored gaps and drops unreadable ones", () => {
    saveTrackedTasks([
      task({
        jobId: "kept",
        gaps: {
          failedParagraphs: 1,
          lowCoveragePages: [],
          incompleteFormats: [],
          missingFormats: [],
          unexplained: null,
        },
      }),
      task({
        jobId: "dropped",
        submittedAt: "2026-11-10T00:00:00.000Z",
        gaps: "broken" as unknown as TrackedTask["gaps"],
      }),
    ])
    const [kept, dropped] = loadTrackedTasks()
    expect(kept.gaps?.failedParagraphs).toBe(1)
    expect(dropped.gaps).toBeUndefined()
    expect("gaps" in dropped).toBe(false)
  })
})
