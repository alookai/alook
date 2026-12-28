import { afterEach, describe, expect, it, vi } from "vitest"
import { copyTextToClipboard, copyTextWithFeedback, writePngBlobToWebClipboard } from "./clipboard"

describe("copyTextToClipboard", () => {
  const originalClipboard = navigator.clipboard
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  const originalExecCommand = document.execCommand

  afterEach(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
    })
    Object.defineProperty(document, "execCommand", {
      value: originalExecCommand,
      configurable: true,
    })
    vi.restoreAllMocks()
  })

  it("uses navigator.clipboard.writeText when available", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    await copyTextToClipboard("hello")
    expect(writeText).toHaveBeenCalledExactlyOnceWith("hello")
  })

  it("falls back to execCommand when clipboard.writeText rejects with a non-abort error", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("NotAllowedError"))
    const execCommand = vi.fn().mockReturnValue(true)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
    })

    await copyTextToClipboard("fallback text")
    expect(writeText).toHaveBeenCalledOnce()
    expect(execCommand).toHaveBeenCalledWith("copy")
  })

  it("rethrows AbortError without running the fallback", async () => {
    const abortError = new DOMException("Aborted", "AbortError")
    const writeText = vi.fn().mockRejectedValue(abortError)
    const execCommand = vi.fn().mockReturnValue(true)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
    })

    await expect(copyTextToClipboard("aborted")).rejects.toBe(abortError)
    expect(execCommand).not.toHaveBeenCalled()
  })

  it("rethrows the primary error when fallback also fails", async () => {
    const primaryError = new Error("Clipboard unavailable")
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(primaryError) },
      configurable: true,
    })
    Object.defineProperty(document, "execCommand", {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
    })

    await expect(copyTextToClipboard("fail")).rejects.toBe(primaryError)
  })
})

describe("copyTextWithFeedback", () => {
  const originalClipboard = navigator.clipboard
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  const originalExecCommand = document.execCommand

  afterEach(() => {
    Object.defineProperty(navigator, "clipboard", { value: originalClipboard, configurable: true })
    Object.defineProperty(document, "execCommand", { value: originalExecCommand, configurable: true })
    vi.restoreAllMocks()
  })

  it("invokes onSuccess only when clipboard write succeeds", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    })
    const onSuccess = vi.fn()
    const onError = vi.fn()

    const copied = await copyTextWithFeedback("ok", { onSuccess, onError })
    expect(copied).toBe(true)
    expect(onSuccess).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()
  })

  it("invokes onError and never onSuccess when clipboard and fallback fail", async () => {
    const err = new Error("Denied")
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(err) },
      configurable: true,
    })
    Object.defineProperty(document, "execCommand", {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
    })
    const onSuccess = vi.fn()
    const onError = vi.fn()

    const copied = await copyTextWithFeedback("fail", { onSuccess, onError })
    expect(copied).toBe(false)
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledExactlyOnceWith(err)
  })

  it("suppresses callbacks when assertActive throws after async settlement", async () => {
    let active = true
    let resolveWrite!: () => void
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: vi.fn(() => new Promise<void>((resolve) => { resolveWrite = resolve })),
      },
      configurable: true,
    })
    const onSuccess = vi.fn()
    const onError = vi.fn()

    const pending = copyTextWithFeedback("stale", {
      assertActive: () => {
        if (!active) throw new Error("inactive")
      },
      onSuccess,
      onError,
    })
    active = false
    resolveWrite()

    expect(await pending).toBe(false)
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it("falls back to awaiting blob when ClipboardItem rejects Promise values synchronously", async () => {
    const write = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { write },
      configurable: true,
    })
    class SyncOnlyClipboardItem {
      constructor(readonly items: Record<string, Blob | Promise<Blob>>) {
        if ("then" in (items["image/png"] as object)) {
          throw new TypeError("Promise values unsupported")
        }
      }
    }
    vi.stubGlobal("ClipboardItem", SyncOnlyClipboardItem)
    const blob = new Blob(["png"], { type: "image/png" })
    const assertActive = vi.fn()

    await writePngBlobToWebClipboard(Promise.resolve(blob), assertActive)

    expect(write).toHaveBeenCalledTimes(1)
    expect(assertActive).toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})
