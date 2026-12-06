import { afterEach, describe, expect, it, vi } from "vitest"
import { copyTextToClipboard } from "./clipboard"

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
