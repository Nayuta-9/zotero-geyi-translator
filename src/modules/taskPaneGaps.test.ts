import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { config } from "../utils/config"
import { registerTaskPane, unregisterTaskPane } from "./taskPane"
import { saveTrackedTasks, type TrackedTask } from "./taskState"

// Minimal stand-in for the item pane DOM: enough to read back what the pane renders.
class FakeNode {
  textContent = ""
  style: Record<string, string> = { cssText: "" }
  children: FakeNode[] = []
  type = ""
  max = 0
  value = 0
  constructor(
    readonly tag: string,
    readonly ownerDocument: FakeDocument,
  ) {}
  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes)
  }
  replaceChildren(): void {
    this.children = []
  }
  prepend(...nodes: FakeNode[]): void {
    this.children.unshift(...nodes)
  }
  click?: () => void
  addEventListener(event: string, listener: () => void): void {
    if (event === "click") this.click = listener
  }
  all(): FakeNode[] {
    return [this, ...this.children.flatMap((child) => child.all())]
  }
}

class FakeDocument {
  createElement(tag: string): FakeNode {
    return new FakeNode(tag, this)
  }
}

const launchURL = vi.fn()
const prefs = new Map<string, string | number | boolean>()
let render: (body: FakeNode) => void

beforeEach(() => {
  prefs.clear()
  launchURL.mockClear()
  vi.stubGlobal("Zotero", {
    locale: "en-US",
    launchURL,
    Prefs: {
      get: (key: string) => prefs.get(key),
      set: (key: string, value: string | number | boolean) => prefs.set(key, value),
      clear: (key: string) => prefs.delete(key),
    },
    ItemPaneManager: {
      registerSection: (options: { paneID: string; onRender: (args: { body: unknown }) => void }) => {
        render = (body) => options.onRender({ body })
        return options.paneID
      },
      unregisterSection: () => {},
    },
  })
  registerTaskPane({ refresh: async () => {}, retry: async () => {}, report: () => {} })
})

afterEach(() => {
  unregisterTaskPane()
  vi.unstubAllGlobals()
})

const attached = (overrides: Partial<TrackedTask> = {}): TrackedTask => ({
  jobId: "job-1",
  sourceLibraryID: 1,
  sourceAttachmentKey: "source",
  originalName: "paper",
  options: { targetLanguage: "zh-CN", layoutMode: "preserve", precisionMode: "high" },
  duplicateChoice: "version",
  overwriteItemKeys: [],
  status: "succeeded",
  progress: 100,
  error: null,
  submittedAt: "2026-11-10T01:00:00.000Z",
  attachedAt: "2026-11-10T01:10:00.000Z",
  attachedOutputs: [{ format: "pdf", itemKey: "ITEM" }],
  ...overrides,
})

function renderedTexts(): string[] {
  const body = new FakeDocument().createElement("div")
  render(body)
  return body.all().map((node) => node.textContent).filter(Boolean)
}

describe("task pane for an imported result", () => {
  it("shows a complete result as before", () => {
    saveTrackedTasks([attached()])
    const texts = renderedTexts()
    expect(texts).toContain("Completed and attached")
    expect(texts.some((text) => text.includes("untranslated"))).toBe(false)
  })

  it("says the result may be incomplete and lists each gap", () => {
    saveTrackedTasks([
      attached({
        gaps: {
          failedParagraphs: 2,
          lowCoveragePages: [7, 3],
          incompleteFormats: ["pdf"],
          missingFormats: [],
          unexplained: null,
        },
      }),
    ])
    const texts = renderedTexts()
    expect(texts).toContain("Attached; the result may be incomplete")
    expect(texts).toContain(
      "2 paragraph(s) could not be translated and were kept in the original language.",
    )
    expect(texts).toContain("Incomplete file: PDF.")
    expect(texts).toContain("These pages may contain untranslated content: 3, 7.")
  })
})

it("opens the attributed plans URL from the payment-blocked task", () => {
  saveTrackedTasks([attached({ attachedAt: undefined, attachedOutputs: [], paymentRequired: true })])
  const body = new FakeDocument().createElement("div")
  render(body)
  const upgrade = body.all().find((node) => node.tag === "button" && node.textContent === "Upgrade")
  expect(upgrade?.click).toBeTypeOf("function")
  upgrade?.click?.()
  expect(launchURL).toHaveBeenCalledExactlyOnceWith(`${config.webBase}/billing?source=zotero_plugin`)
})

describe("copy for incomplete results", () => {
  const source = readFileSync(fileURLToPath(new URL("../utils/locale.ts", import.meta.url)), "utf8")

  for (const key of [
    "task-status-attached-incomplete",
    "notify-done-incomplete",
    "note-incomplete",
    "result-gap-paragraphs",
    "result-gap-incomplete",
    "result-gap-missing",
    "result-gap-pages",
    "result-gap-pages-more",
    "result-gap-unknown-partial",
    "result-gap-unknown-unusable",
    "result-format-bilingual-pdf",
    "result-list-separator",
  ]) {
    it(`${key} exists in both languages`, () => {
      expect(source.match(new RegExp(`"${key}":`, "g"))?.length).toBe(2)
    })
  }
})
