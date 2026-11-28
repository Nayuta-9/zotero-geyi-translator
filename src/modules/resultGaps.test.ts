import { describe, expect, it } from "vitest"
import type { Job, OutputItem } from "../utils/api"
import {
  assessResultGaps,
  describeResultGaps,
  hasListedGaps,
  readJobResult,
  sanitizeJobResult,
  sanitizeResultGaps,
  type ResultGaps,
} from "./resultGaps"

const outputs = (...formats: string[]): OutputItem[] =>
  formats.map((format) => ({ format, filename: `paper.${format}` }))

const job = (fields: Partial<Job>): Partial<Job> => ({
  id: "job-1",
  status: "succeeded",
  ...fields,
})

const t = (key: string, args?: Record<string, string | number>): string =>
  args ? `${key}(${Object.entries(args).map(([k, v]) => `${k}=${v}`).join(";")})` : key

describe("reading the job result", () => {
  it("treats a job from an older backend as unknown", () => {
    expect(readJobResult(job({}))).toBeUndefined()
  })

  it("keeps the fields a newer backend sends", () => {
    expect(
      readJobResult(
        job({
          result_status: "partial",
          failed_paragraphs: 3,
          missing_formats: ["docx"],
          incomplete_formats: ["pdf"],
          low_coverage_pages: [2, 9],
        }),
      ),
    ).toEqual({
      status: "partial",
      failedParagraphs: 3,
      missingFormats: ["docx"],
      incompleteFormats: ["pdf"],
      lowCoveragePages: [2, 9],
    })
  })

  it("drops null fields and values of the wrong shape", () => {
    expect(
      readJobResult(
        job({
          result_status: "bogus" as Job["result_status"],
          failed_paragraphs: null,
          missing_formats: null,
          incomplete_formats: "pdf" as unknown as string[],
          low_coverage_pages: [0, -1, 1.5, "3" as unknown as number, 4],
        }),
      ),
    ).toEqual({ lowCoveragePages: [4] })
  })

  it("restores what it stored and nothing else", () => {
    const stored = readJobResult(job({ result_status: "usable", failed_paragraphs: 0 }))
    expect(sanitizeJobResult(JSON.parse(JSON.stringify(stored)))).toEqual(stored)
    expect(sanitizeJobResult("partial")).toBeUndefined()
    expect(sanitizeJobResult(null)).toBeUndefined()
  })
})

describe("assessing the imported result", () => {
  it("leaves a complete result without gaps", () => {
    expect(
      assessResultGaps({
        result: {
          status: "usable",
          failedParagraphs: 0,
          missingFormats: [],
          incompleteFormats: [],
          lowCoveragePages: [],
        },
        outputs: outputs("pdf", "docx", "epub"),
        skipped: [],
        requested: ["pdf"],
        imported: ["pdf"],
      }),
    ).toBeUndefined()
  })

  it("leaves a result from an older backend without skipped outputs unchanged", () => {
    expect(
      assessResultGaps({
        outputs: outputs("pdf"),
        requested: ["pdf"],
        imported: ["pdf"],
      }),
    ).toBeUndefined()
  })

  it("flags paragraphs kept in the original language", () => {
    expect(
      assessResultGaps({
        result: { status: "partial", failedParagraphs: 4, missingFormats: [], incompleteFormats: [] },
        outputs: outputs("pdf"),
        requested: ["pdf"],
        imported: ["pdf"],
      }),
    ).toEqual({
      failedParagraphs: 4,
      lowCoveragePages: [],
      incompleteFormats: [],
      missingFormats: [],
      unexplained: null,
    })
  })

  it("flags an imported PDF that the backend lists as skipped, even from an older backend", () => {
    const gaps = assessResultGaps({
      outputs: outputs("pdf", "docx"),
      skipped: [{ format: "pdf", reason: "some lines were removed to finish the compile" }],
      requested: ["pdf"],
      imported: ["pdf"],
    })
    expect(gaps?.incompleteFormats).toEqual(["pdf"])
    expect(gaps?.unexplained).toBeNull()
  })

  it("flags a requested format that was not generated", () => {
    const gaps = assessResultGaps({
      result: { status: "partial", missingFormats: ["pdf_bilingual"], incompleteFormats: [] },
      outputs: outputs("pdf"),
      requested: ["pdf_bilingual"],
      imported: ["pdf"],
    })
    expect(gaps?.missingFormats).toEqual(["pdf_bilingual"])
  })

  it("ignores gaps in formats the plugin does not import", () => {
    expect(
      assessResultGaps({
        result: {
          status: "partial",
          failedParagraphs: 0,
          missingFormats: ["epub"],
          incompleteFormats: [],
        },
        outputs: outputs("pdf", "docx"),
        skipped: [{ format: "epub", reason: "render failed" }],
        requested: ["pdf"],
        imported: ["pdf"],
      }),
    ).toBeUndefined()
  })

  it("reports a partial verdict that no listed gap explains", () => {
    const gaps = assessResultGaps({
      result: { status: "partial" },
      outputs: outputs("pdf"),
      skipped: [],
      requested: ["pdf"],
      imported: ["pdf"],
    })
    expect(gaps).toEqual({
      failedParagraphs: 0,
      lowCoveragePages: [],
      incompleteFormats: [],
      missingFormats: [],
      unexplained: "partial",
    })
  })

  it("lists low-coverage pages of a preserve-layout result", () => {
    const gaps = assessResultGaps({
      result: { status: "usable", lowCoveragePages: [12, 3] },
      outputs: outputs("pdf", "pdf_dual"),
      requested: ["pdf"],
      imported: ["pdf"],
    })
    expect(gaps?.lowCoveragePages).toEqual([12, 3])
  })

  it("matches markdown and md as one format", () => {
    const gaps = assessResultGaps({
      result: { incompleteFormats: ["markdown"] },
      outputs: outputs("md"),
      requested: ["md"],
      imported: ["md"],
    })
    expect(gaps?.incompleteFormats).toEqual(["markdown"])
  })
})

describe("the preserve pipeline's bilingual PDF", () => {
  it("reports pdf_dual missing as the requested bilingual PDF", () => {
    const gaps = assessResultGaps({
      result: { status: "partial", missingFormats: ["pdf_dual"], incompleteFormats: [] },
      outputs: outputs("pdf"),
      requested: ["pdf_bilingual"],
      imported: ["pdf"],
    })
    expect(gaps?.missingFormats).toEqual(["pdf_bilingual"])
    expect(gaps?.unexplained).toBeNull()
  })

  it("does not report a delivered pdf_dual as missing", () => {
    expect(
      assessResultGaps({
        result: { status: "usable", missingFormats: [], incompleteFormats: [] },
        outputs: outputs("pdf", "pdf_dual"),
        requested: ["pdf_bilingual"],
        imported: ["pdf"],
      }),
    ).toBeUndefined()
  })
})

describe("verdicts whose details are unknown", () => {
  it("names an unusable verdict as unusable", () => {
    const gaps = assessResultGaps({
      result: { status: "unusable" },
      outputs: outputs("pdf_bilingual"),
      requested: ["pdf"],
      imported: ["pdf_bilingual"],
    })
    expect(gaps?.unexplained).toBe("unusable")
    expect(describeResultGaps(gaps as ResultGaps, t)).toEqual([
      "result-gap-unknown-unusable",
    ])
  })

  it("adds only the verdict to an unusable result whose gaps are listed", () => {
    const gaps = assessResultGaps({
      result: { status: "unusable", missingFormats: ["pdf"], incompleteFormats: [] },
      outputs: outputs("epub"),
      requested: ["pdf"],
      imported: ["epub"],
    })
    expect(describeResultGaps(gaps as ResultGaps, t)).toEqual([
      "result-gap-missing(formats=PDF)",
      "result-gap-verdict-unusable",
    ])
  })

  it("counts as a notice but not as a named gap, so it is not tagged", () => {
    const unknown = assessResultGaps({
      result: { status: "partial" },
      outputs: outputs("pdf"),
      requested: ["pdf"],
      imported: ["pdf"],
    })
    expect(unknown?.unexplained).toBe("partial")
    expect(hasListedGaps(unknown)).toBe(false)
    const named = assessResultGaps({
      result: { status: "partial", failedParagraphs: 1 },
      outputs: outputs("pdf"),
      requested: ["pdf"],
      imported: ["pdf"],
    })
    expect(hasListedGaps(named)).toBe(true)
    expect(hasListedGaps(undefined)).toBe(false)
  })

  it("reads a verdict stored by an earlier build as unknown details of a partial result", () => {
    expect(
      sanitizeResultGaps({
        failedParagraphs: 0,
        lowCoveragePages: [],
        incompleteFormats: [],
        missingFormats: [],
        unexplained: "unusable",
      })?.unexplained,
    ).toBe("unusable")
    expect(
      sanitizeResultGaps({
        failedParagraphs: 1,
        lowCoveragePages: [],
        incompleteFormats: [],
        missingFormats: [],
        unexplained: "bogus",
      })?.unexplained,
    ).toBeNull()
  })
})

describe("describing gaps", () => {
  const gaps: ResultGaps = {
    failedParagraphs: 2,
    lowCoveragePages: [9, 3, 3],
    incompleteFormats: ["pdf"],
    missingFormats: ["pdf_bilingual"],
    unexplained: "partial",
  }

  it("writes one line per gap in a fixed order", () => {
    expect(describeResultGaps(gaps, t)).toEqual([
      "result-gap-paragraphs(n=2)",
      "result-gap-incomplete(formats=PDF)",
      "result-gap-missing(formats=result-format-bilingual-pdf)",
      "result-gap-pages(pages=3result-list-separator9)",
      "result-gap-unknown-partial",
    ])
  })

  it("summarizes a long page list", () => {
    const pages = Array.from({ length: 25 }, (_, i) => i + 1)
    const [line] = describeResultGaps(
      { ...gaps, failedParagraphs: 0, incompleteFormats: [], missingFormats: [], unexplained: null, lowCoveragePages: pages },
      (key, args) => (key === "result-list-separator" ? "," : t(key, args)),
    )
    expect(line).toBe(
      "result-gap-pages(pages=result-gap-pages-more(pages=1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20;n=5))",
    )
  })

  it("restores stored gaps and drops empty ones", () => {
    expect(sanitizeResultGaps(JSON.parse(JSON.stringify(gaps)))).toEqual(gaps)
    expect(
      sanitizeResultGaps({
        failedParagraphs: 0,
        lowCoveragePages: [],
        incompleteFormats: [],
        missingFormats: [],
        unexplained: null,
      }),
    ).toBeUndefined()
    expect(sanitizeResultGaps("gaps")).toBeUndefined()
  })
})
