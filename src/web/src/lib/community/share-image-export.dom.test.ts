import { afterEach, describe, expect, it, vi } from "vitest"
import { ShareImageSessionError } from "./share-image-session"
import {
  DESKTOP_CLIPBOARD_MAX_BYTES,
  ShareImageExportError,
  isOutdatedNativeError,
  shareImageErrorMessage,
  writeShareCardToClipboard,
} from "./share-image-export"

class ClipboardItemStub {
  constructor(readonly items: Record<string, Blob | Promise<Blob>>) {}
}

describe("share-image-export", () => {
  afterEach(() => {
    Reflect.deleteProperty(window, "__TAURI__")
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("passes a Promise<Blob> synchronously into ClipboardItem on Web to preserve Safari user activation", async () => {
    const write = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write },
    })
    let resolveBlob!: (blob: Blob) => void
    const pendingBlob = new Promise<Blob>((resolve) => { resolveBlob = resolve })

    const copyPromise = writeShareCardToClipboard(pendingBlob)
    expect(write).toHaveBeenCalledTimes(1)
    const item = write.mock.calls[0]![0]![0] as ClipboardItemStub
    expect(item.items["image/png"]).toBeInstanceOf(Promise)

    const blob = new Blob(["png"], { type: "image/png" })
    resolveBlob(blob)
    await copyPromise
    await expect(item.items["image/png"]).resolves.toBe(blob)
  })

  it("propagates ShareImageSessionError if the async PNG promise fails on Web", async () => {
    const write = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write },
    })
    const failure = new ShareImageSessionError("rasterize", true)

    await expect(writeShareCardToClipboard(Promise.reject(failure))).rejects.toBe(failure)
  })

  it("maps missing desktop clipboard command to outdated_client", async () => {
    const invoke = vi.fn().mockRejectedValue(new Error("Command desktop_clipboard_write_image not found"))
    vi.stubGlobal("window", { __TAURI__: { core: { invoke } } })
    vi.stubGlobal("navigator", { userAgent: "Macintosh" })

    await expect(writeShareCardToClipboard(new Blob(["png"], { type: "image/png" }))).rejects.toMatchObject({
      name: "ShareImageExportError",
      code: "outdated_client",
    })
    expect(shareImageErrorMessage(
      new ShareImageExportError("outdated_client", "old desktop"),
      "copy",
      false,
    )).toBe("Update Alook Desktop to the latest version to copy images")
  })

  it("detects outdated native errors and oversize desktop limit", () => {
    expect(isOutdatedNativeError("Command desktop_clipboard_write_image not found")).toBe(true)
    expect(isOutdatedNativeError({ message: "Image payload must use binary IPC" })).toBe(true)
    expect(isOutdatedNativeError(new Error("network failed"))).toBe(false)
    expect(DESKTOP_CLIPBOARD_MAX_BYTES).toBe(10 * 1024 * 1024)
  })
})
