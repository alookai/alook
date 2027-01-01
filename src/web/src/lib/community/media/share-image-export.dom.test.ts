import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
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
    expect(invoke).toHaveBeenCalledWith("desktop_clipboard_write_image", {
      pngBase64: Buffer.from("png").toString("base64"),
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

  it("falls back to Web Clipboard when desktop native IPC fails with an outdated binary IPC error", async () => {
    const invoke = vi.fn().mockRejectedValue({
      code: "invalid_png",
      message: "Image payload must use binary IPC",
    })
    const write = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("window", { __TAURI__: { core: { invoke } } })
    vi.stubGlobal("navigator", { userAgent: "Macintosh", clipboard: { write } })
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)
    const blob = new Blob(["png"], { type: "image/png" })

    await writeShareCardToClipboard(blob)

    expect(invoke).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledTimes(1)
    expect((write.mock.calls[0]![0]![0] as ClipboardItemStub).items).toEqual({ "image/png": blob })
  })

  it("preserves outdated_client when desktop native outdated error also fails Web Clipboard fallback", async () => {
    const invoke = vi.fn().mockRejectedValue({
      code: "invalid_png",
      message: "Image payload must use binary IPC",
    })
    const write = vi.fn().mockRejectedValue(new Error("web clipboard denied"))
    vi.stubGlobal("window", { __TAURI__: { core: { invoke } } })
    vi.stubGlobal("navigator", { userAgent: "Macintosh", clipboard: { write } })
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)

    await expect(writeShareCardToClipboard(new Blob(["png"], { type: "image/png" }))).rejects.toMatchObject({
      name: "ShareImageExportError",
      code: "outdated_client",
    })
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledTimes(1)
  })

  it.each(["image_too_large", "untrusted_caller"] as const)(
    "does not mask desktop native %s errors with Web Clipboard fallback",
    async (code) => {
      const failure = { code, message: "blocked" }
      const invoke = vi.fn().mockRejectedValue(failure)
      const write = vi.fn().mockResolvedValue(undefined)
      vi.stubGlobal("window", { __TAURI__: { core: { invoke } } })
      vi.stubGlobal("navigator", { userAgent: "Macintosh", clipboard: { write } })
      vi.stubGlobal("ClipboardItem", ClipboardItemStub)

      await expect(writeShareCardToClipboard(new Blob(["png"], { type: "image/png" }))).rejects.toBe(failure)
      expect(invoke).toHaveBeenCalledTimes(1)
      expect(write).not.toHaveBeenCalled()
    },
  )

  it("does not fall back to Web Clipboard when assertActive aborts after desktop native failure", async () => {
    const invoke = vi.fn().mockRejectedValue(new Error("ipc failed"))
    const write = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("window", { __TAURI__: { core: { invoke } } })
    vi.stubGlobal("navigator", { userAgent: "Macintosh", clipboard: { write } })
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)

    let calls = 0
    const abortError = Object.assign(new Error("aborted"), { name: "AbortError" })
    const assertActive = () => {
      calls += 1
      if (calls >= 4) throw abortError
    }

    await expect(
      writeShareCardToClipboard(new Blob(["png"], { type: "image/png" }), assertActive),
    ).rejects.toBe(abortError)
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(write).not.toHaveBeenCalled()
  })

  it("propagates fallback error when both non-outdated desktop native IPC and Web Clipboard fail", async () => {
    const invoke = vi.fn().mockRejectedValue(new Error("write failed"))
    const fallbackError = new Error("web clipboard denied")
    const write = vi.fn().mockRejectedValue(fallbackError)
    vi.stubGlobal("window", { __TAURI__: { core: { invoke } } })
    vi.stubGlobal("navigator", { userAgent: "Macintosh", clipboard: { write } })
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)

    await expect(writeShareCardToClipboard(new Blob(["png"], { type: "image/png" }))).rejects.toBe(fallbackError)
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledTimes(1)
  })

  it("formats mobile native generic copy and download error copy concisely", () => {
    expect(shareImageErrorMessage(new Error("boom"), "copy", true)).toBe("Couldn’t copy — try Save instead")
    expect(shareImageErrorMessage(new Error("boom"), "download", true)).toBe("Couldn’t save")
    try {
      setLocale("zh-CN", { reload: false })
      expect(shareImageErrorMessage(new ShareImageExportError("outdated_client", "old"), "copy", true))
        .toBe(m.community_messages_share_update_app_images())
      expect(shareImageErrorMessage(new ShareImageExportError("outdated_client", "old"), "copy", false))
        .toBe(m.community_messages_share_update_desktop_images())
    } finally {
      setLocale("en", { reload: false })
    }
  })

  it("handles structured and JSON-encoded TauriCommandError payloads in clipboard and share messages", async () => {
    const jsonTooLarge = JSON.stringify({
      code: "image_too_large",
      message: "Image exceeds the desktop limit",
    })
    const invoke = vi.fn().mockRejectedValue(jsonTooLarge)
    const write = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("window", { __TAURI__: { core: { invoke } } })
    vi.stubGlobal("navigator", { userAgent: "Macintosh", clipboard: { write } })
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)

    await expect(
      writeShareCardToClipboard(new Blob(["png"], { type: "image/png" })),
    ).rejects.toBe(jsonTooLarge)
    expect(write).not.toHaveBeenCalled()

    expect(shareImageErrorMessage(jsonTooLarge, "copy", false)).toBe(
      m.community_messages_share_too_large_messages(),
    )
    expect(shareImageErrorMessage({ code: "cancelled", message: "Cancelled" }, "download", true)).toBeNull()
    expect(shareImageErrorMessage({ code: "permission_denied", message: "Denied" }, "download", true)).toBe(
      m.community_messages_share_photos_permission(),
    )
    expect(shareImageErrorMessage({ code: "write_failed", message: "Disk full" }, "copy", false)).toBe(
      m.community_messages_share_copy_try_download(),
    )
  })
})
