import { afterEach, expect, it, vi } from "vitest"
import { api, ApiError, type Job } from "../utils/api"
import { config } from "../utils/config"
import { getTrackedTask, upsertTrackedTask } from "./taskState"
import { refreshTrackedTasks, retryTrackedTask } from "./translate"

vi.mock("./auth", async (importOriginal) => ({
  ...await importOriginal<typeof import("./auth")>(),
  isLoggedIn: () => true,
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each([
  ["listing", retryTrackedTask],
  ["downloading", refreshTrackedTasks],
] as const)("resumes attachment import after payment blocked %s", async (stage, resume) => {
  const job: Job = {
    id: "job-1", status: "succeeded", progress: 100,
    page_count: 1, filename: "paper.pdf", error: null,
  }
  const secondJob = { ...job, id: "job-2" }
  const prefs = new Map<string, unknown>()
  const importFromFile = vi.fn().mockResolvedValue({
    key: "translated", addTag: vi.fn(), saveTx: vi.fn(),
  })
  const dialog = {
    setDialogData: vi.fn(), addCell: vi.fn(), addButton: vi.fn(), open: vi.fn(),
    window: { close: vi.fn(), alert: vi.fn() },
  }
  const launchURL = vi.fn()
  const paneAlert = vi.fn()
  vi.stubGlobal("Zotero", {
    [config.addonInstance]: { data: { ztoolkit: { Dialog: class { constructor() { return dialog } } } } },
    Prefs: {
      get: (key: string) => prefs.get(key),
      set: (key: string, value: unknown) => prefs.set(key, value),
    },
    Items: { getByLibraryAndKeyAsync: vi.fn().mockResolvedValue({ libraryID: 1 }) },
    Attachments: { importFromFile },
    getTempDirectory: () => ({ path: "/tmp" }),
    launchURL,
    getMainWindows: () => [{ alert: paneAlert }],
  })
  vi.stubGlobal("PathUtils", { join: (...parts: string[]) => parts.join("/") })
  vi.stubGlobal("IOUtils", { makeDirectory: vi.fn(), write: vi.fn(), remove: vi.fn() })
  for (const tracked of [job, secondJob]) {
    upsertTrackedTask({
      jobId: tracked.id, sourceLibraryID: 1, sourceAttachmentKey: tracked.id,
      originalName: "paper", options: { layoutMode: "preserve", targetLanguage: "zh", precisionMode: "standard" },
      duplicateChoice: "version", overwriteItemKeys: [], attachedOutputs: [],
      status: tracked.status, progress: tracked.progress, error: null, submittedAt: new Date().toISOString(),
    })
  }
  vi.spyOn(api, "listJobs").mockResolvedValue({ data: [job, secondJob], count: 2, skip: 0, limit: 50 })
  const list = vi.spyOn(api, "listOutputs").mockResolvedValue({
    outputs: [{ format: "pdf", filename: "translated.pdf" }],
  })
  const download = vi.spyOn(api, "downloadOutput").mockResolvedValue(new Uint8Array([1]))
  const denied = new ApiError(402, "Upgrade to download", "download_requires_payment")
  if (stage === "listing") list.mockRejectedValueOnce(denied).mockRejectedValueOnce(denied)
  else download.mockRejectedValueOnce(denied).mockRejectedValueOnce(denied)

  await refreshTrackedTasks()
  expect(getTrackedTask(job.id)).toMatchObject({ status: "succeeded", paymentRequired: true })
  expect(getTrackedTask(secondJob.id)?.paymentRequired).toBe(true)
  expect(getTrackedTask(job.id)?.attachError).toBeUndefined()
  expect(importFromFile).not.toHaveBeenCalled()
  expect(dialog.open).toHaveBeenCalledOnce()
  expect(dialog.addButton.mock.calls.map(([label]) => label)).toEqual(["Upgrade", "Retry", "Close"])
  const [, , closeOptions] = dialog.addButton.mock.calls[2]
  expect(closeOptions?.noClose).toBeFalsy()
  dialog.addButton.mock.calls[0][2].callback()
  expect(launchURL).toHaveBeenCalledWith(`${config.webBase}/billing?source=zotero_plugin`)

  const lockedMessage = "Your account still needs a paid plan. After upgrading, click Retry to import the attachments."
  list.mockRejectedValueOnce(denied)
  await retryTrackedTask(job.id)
  expect(paneAlert).toHaveBeenCalledExactlyOnceWith(lockedMessage)

  list.mockClear()
  list.mockRejectedValueOnce(denied).mockRejectedValueOnce(denied)
  const retryNotice = dialog.addButton.mock.calls[1][2].callback
  await retryNotice()
  expect(list.mock.calls.map(([id]) => id).sort()).toEqual([job.id, secondJob.id])
  expect(dialog.window.alert).toHaveBeenCalledExactlyOnceWith(lockedMessage)
  expect(dialog.open).toHaveBeenCalledOnce()
  expect(dialog.window.close).not.toHaveBeenCalled()

  await resume(job.id)
  await retryNotice()
  expect(importFromFile).toHaveBeenCalledTimes(2)
  expect(dialog.window.close).toHaveBeenCalledOnce()
  for (const tracked of [job, secondJob]) {
    expect(getTrackedTask(tracked.id)).toMatchObject({
      status: "succeeded", attachedAt: expect.any(String),
      attachedOutputs: [{ format: "pdf", itemKey: "translated" }],
    })
    expect(getTrackedTask(tracked.id)?.paymentRequired).toBeUndefined()
  }
})
