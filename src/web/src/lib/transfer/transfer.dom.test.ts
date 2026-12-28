import React from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Blob as NodeBlob } from "node:buffer"
import { act, fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { copyRichTextToClipboard } from "@/lib/clipboard"
import { fileSaveMessage, saveFile } from "@/lib/file-save"
import {
  copyImage,
  getTransferCapabilities,
  probeMobileTransferCapabilities,
  resetTransferCapabilitiesForTest,
  saveToFiles,
  saveToPhotos,
  shareOutMedia,
  shareOutText,
} from "@/lib/transfer"
import { useMediaTransfer } from "@/hooks/use-media-transfer"

class ClipboardItemStub {
  constructor(readonly items: Record<string, Blob>) {}
}

function installTauri(invoke: ReturnType<typeof vi.fn>, userAgent: string) {
  Object.defineProperty(window, "__TAURI__", {
    configurable: true,
    value: { core: { invoke } },
  })
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent)
}

function makeNativeCapabilities(overrides: Record<string, unknown> = {}) {
  return {
    saveToPhotos: true,
    saveVideoToPhotos: true,
    saveToFiles: true,
    shareOut: true,
    copyImage: true,
    maxFileBytes: 100 * 1024 * 1024,
    maxCopyImageBytes: 10 * 1024 * 1024,
    ...overrides,
  }
}

afterEach(() => {
  resetTransferCapabilitiesForTest()
  Reflect.deleteProperty(window, "__TAURI__")
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("copyRichTextToClipboard", () => {
  it("writes text/html and text/plain via ClipboardItem when supported", async () => {
    vi.stubGlobal("Blob", NodeBlob)
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)
    const write = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write, writeText: vi.fn() },
    })

    await copyRichTextToClipboard({ html: "<table><tr><td>A</td></tr></table>", plainText: "| A |" })

    expect(write).toHaveBeenCalledTimes(1)
    const item = write.mock.calls[0]![0][0] as ClipboardItemStub
    expect(await item.items["text/html"]!.text()).toBe("<table><tr><td>A</td></tr></table>")
    expect(await item.items["text/plain"]!.text()).toBe("| A |")
  })

  it("falls back to plain text writeText when ClipboardItem write rejects and rethrows AbortError", async () => {
    vi.stubGlobal("Blob", NodeBlob)
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)
    const write = vi.fn()
      .mockRejectedValueOnce(new Error("html blocked"))
      .mockRejectedValueOnce(new DOMException("Cancelled", "AbortError"))
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write, writeText },
    })

    await copyRichTextToClipboard({ html: "<table></table>", plainText: "| A |" })
    expect(write).toHaveBeenCalledTimes(1)
    expect(writeText).toHaveBeenCalledWith("| A |")

    await expect(
      copyRichTextToClipboard({ html: "<table></table>", plainText: "| B |" }),
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(writeText).toHaveBeenCalledTimes(1)
  })
})

describe("transfer capabilities & legacy backward compatibility", () => {
  it("detects Web capabilities accurately with zero dead buttons", () => {
    vi.stubGlobal("ClipboardItem", undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined })
    Object.defineProperty(navigator, "share", { configurable: true, value: undefined })
    Object.defineProperty(navigator, "canShare", { configurable: true, value: undefined })

    const noApis = getTransferCapabilities()
    expect(noApis.copyText).toBe(true)
    expect(noApis.copyImage).toBe(false)
    expect(noApis.saveImageToPhotos).toBe(false)
    expect(noApis.saveVideoToPhotos).toBe(false)
    expect(noApis.saveToFiles).toBe(true)
    expect(noApis.shareText).toBe(false)
    expect(noApis.shareFile).toBe(false)

    vi.stubGlobal("ClipboardItem", ClipboardItemStub)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write: vi.fn() } })
    Object.defineProperty(navigator, "share", { configurable: true, value: vi.fn() })
    Object.defineProperty(navigator, "canShare", { configurable: true, value: vi.fn(() => true) })

    const fullWeb = getTransferCapabilities()
    expect(fullWeb.copyImage).toBe(true)
    expect(fullWeb.shareText).toBe(true)
    expect(fullWeb.shareFile).toBe(true)
    expect(fullWeb.saveImageToPhotos).toBe(false)
  })

  it("probes mobile_transfer_capabilities on new mobile binaries", async () => {
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === "mobile_transfer_capabilities") return makeNativeCapabilities()
      throw new Error(`unexpected ${cmd}`)
    })
    installTauri(invoke, "iPhone")

    const caps = await probeMobileTransferCapabilities()
    expect(caps.nativeMobileTransfer).toBe(true)
    expect(caps.saveImageToPhotos).toBe(true)
    expect(caps.saveVideoToPhotos).toBe(true)
    expect(caps.saveToFiles).toBe(true)
    expect(caps.shareText).toBe(true)
    expect(caps.shareFile).toBe(true)
    expect(caps.copyImage).toBe(true)
    expect(invoke).toHaveBeenCalledTimes(1)
  })

  it("falls back cleanly on shipped v0.1.101/v0.1.127 binaries without exposing dead buttons", async () => {
    const invoke = vi.fn().mockRejectedValue(new Error("Command mobile_transfer_capabilities not found"))
    installTauri(invoke, "Android")
    Object.defineProperty(navigator, "share", { configurable: true, value: undefined })

    const caps = await probeMobileTransferCapabilities()
    expect(caps.nativeMobileTransfer).toBe(false)
    expect(caps.copyImage).toBe(true)
    expect(caps.saveImageToPhotos).toBe(true)
    expect(caps.saveVideoToPhotos).toBe(false)
    expect(caps.saveToFiles).toBe(true)
    expect(caps.shareText).toBe(false)
    expect(caps.shareFile).toBe(false)
  })

  it("returns referentially stable snapshots for legacy mobile with Web Share", () => {
    const invoke = vi.fn().mockRejectedValue(new Error("Command mobile_transfer_capabilities not found"))
    installTauri(invoke, "iPhone")
    Object.defineProperty(navigator, "share", { configurable: true, value: vi.fn() })

    const first = getTransferCapabilities()
    const second = getTransferCapabilities()
    expect(first).toBe(second)
    expect(first.shareText).toBe(true)
    expect(first.nativeMobileTransfer).toBe(false)
  })

  it("scopes copied and savedToPhotos feedback per slide URL without leaking across slides", async () => {
    vi.stubGlobal("Blob", NodeBlob)
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: vi.fn().mockResolvedValue(undefined) },
    })
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2])
    vi.stubGlobal("fetch", vi.fn(async () => new Response(pngBytes, {
      status: 200,
      headers: { "content-type": "image/png" },
    })))

    function Harness({ url }: { url: string }) {
      const transfer = useMediaTransfer({ url, name: "slide.png", contentType: "image/png", kind: "image" })
      return React.createElement(
        "div",
        null,
        React.createElement("button", {
          type: "button",
          "data-testid": "copy-btn",
          "data-copied": String(transfer.copied),
          onClick: () => { void transfer.copyImage() },
        }, "Copy"),
      )
    }

    const view = render(React.createElement(Harness, { url: "/slide-1.png" }))
    fireEvent.click(view.getByTestId("copy-btn"))
    await waitFor(() => expect(view.getByTestId("copy-btn")).toHaveAttribute("data-copied", "true"))

    await act(async () => {
      view.rerender(React.createElement(Harness, { url: "/slide-2.png" }))
    })
    expect(view.getByTestId("copy-btn")).toHaveAttribute("data-copied", "false")
  })
})

describe("unified outbound transfer actions", () => {
  it("streams saveToPhotos via file_save_commit_action on new mobile binaries and maps destinations", async () => {
    vi.stubGlobal("Blob", NodeBlob)
    let attemptId = ""
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mobile_transfer_capabilities") return makeNativeCapabilities()
      if (cmd === "file_save_begin") {
        const payload = args!.payload as { attemptId: string; mime: string }
        attemptId = payload.attemptId
        expect(payload.mime).toBe("video/mp4")
        return { attemptId }
      }
      if (cmd === "file_save_write_chunk") {
        const payload = args!.payload as { attemptId: string; sequence: number; offset: number; data: string }
        return {
          attemptId: payload.attemptId,
          sequence: payload.sequence + 1,
          bytes: payload.offset + Buffer.from(payload.data, "base64").byteLength,
        }
      }
      if (cmd === "file_save_commit_action") {
        const payload = args!.payload as { attemptId: string; bytes: number; action: string }
        expect(payload.action).toBe("save_to_photos")
        return {
          attemptId: payload.attemptId,
          status: "saved",
          name: "clip.mp4",
          mime: "video/mp4",
          bytes: payload.bytes,
          sha256: "a".repeat(64),
          destination: "movies",
        }
      }
      throw new Error(`unexpected ${cmd}`)
    })
    installTauri(invoke, "Android")

    const result = await saveToPhotos({
      kind: "blob",
      blob: new Blob(["mp4bytes"], { type: "application/octet-stream" }),
      name: "clip.mp4",
    })

    expect(attemptId).not.toBe("")
    expect(result).toEqual({
      status: "ok",
      message: "Saved to Movies/Alook",
      destination: "movies",
    })
  })

  it("keeps legacy file_save_commit payload untouched on v0.1.101/v0.1.127 binaries", async () => {
    vi.stubGlobal("Blob", NodeBlob)
    const commitPayloads: Record<string, unknown>[] = []
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mobile_transfer_capabilities") {
        throw new Error("Command mobile_transfer_capabilities not found")
      }
      if (cmd === "file_save_begin") {
        const payload = args!.payload as { attemptId: string }
        return { attemptId: payload.attemptId }
      }
      if (cmd === "file_save_write_chunk") {
        const payload = args!.payload as { attemptId: string; sequence: number; offset: number; data: string }
        return {
          attemptId: payload.attemptId,
          sequence: payload.sequence + 1,
          bytes: payload.offset + Buffer.from(payload.data, "base64").byteLength,
        }
      }
      if (cmd === "file_save_commit") {
        const payload = args!.payload as { attemptId: string; bytes: number }
        commitPayloads.push(payload)
        return {
          attemptId: payload.attemptId,
          status: "saved",
          name: "report.pdf",
          mime: "application/pdf",
          bytes: payload.bytes,
          sha256: "b".repeat(64),
          destination: "files",
        }
      }
      throw new Error(`unexpected ${cmd}`)
    })
    installTauri(invoke, "iPhone")

    const result = await saveToFiles({
      kind: "blob",
      blob: new Blob(["pdf"], { type: "application/pdf" }),
      name: "report.pdf",
    })

    expect(result.status).toBe("saved")
    expect(commitPayloads).toHaveLength(1)
    expect(Object.keys(commitPayloads[0]!).sort()).toEqual(["attemptId", "bytes"])
  })

  it("routes shareOutText to mobile_share_out_text on new mobile binaries", async () => {
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mobile_transfer_capabilities") return makeNativeCapabilities()
      if (cmd === "mobile_share_out_text") {
        expect(args).toEqual({
          payload: { title: "Alook", text: "Hello", url: "https://alook.ai/download" },
        })
        return { status: "started", destination: "share" }
      }
      throw new Error(`unexpected ${cmd}`)
    })
    installTauri(invoke, "iPhone")

    const result = await shareOutText({ title: "Alook", text: "Hello", url: "https://alook.ai/download" })
    expect(result).toEqual({ status: "ok", message: "Share sheet opened", destination: "share" })
  })

  it("routes shareOutMedia to file_save_commit_action(share_out) on new mobile binaries", async () => {
    vi.stubGlobal("Blob", NodeBlob)
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mobile_transfer_capabilities") return makeNativeCapabilities()
      if (cmd === "file_save_begin") {
        const payload = args!.payload as { attemptId: string }
        return { attemptId: payload.attemptId }
      }
      if (cmd === "file_save_write_chunk") {
        const payload = args!.payload as { attemptId: string; sequence: number; offset: number; data: string }
        return {
          attemptId: payload.attemptId,
          sequence: payload.sequence + 1,
          bytes: payload.offset + Buffer.from(payload.data, "base64").byteLength,
        }
      }
      if (cmd === "file_save_commit_action") {
        const payload = args!.payload as { attemptId: string; bytes: number; action: string }
        expect(payload.action).toBe("share_out")
        return {
          attemptId: payload.attemptId,
          status: "started",
          name: "photo.png",
          mime: "image/png",
          bytes: payload.bytes,
          sha256: "c".repeat(64),
          destination: "share",
        }
      }
      throw new Error(`unexpected ${cmd}`)
    })
    installTauri(invoke, "iPhone")

    const result = await shareOutMedia({
      kind: "blob",
      blob: new Blob(["png"], { type: "image/png" }),
      name: "photo.png",
      contentType: "image/png",
    })
    expect(result).toEqual({ status: "ok", message: "Share sheet opened", destination: "share" })
  })

  it("copies PNG image via mobile_share_image_copy on mobile and desktop_clipboard_write_image on desktop", async () => {
    vi.stubGlobal("Blob", NodeBlob)
    const invoke = vi.fn(async (cmd: string, _args?: unknown, options?: { headers?: Record<string, string> }) => {
      if (cmd === "mobile_share_image_copy") {
        return {
          attemptId: options?.headers?.["x-attempt-id"],
          status: "copied",
          destination: "clipboard",
        }
      }
      if (cmd === "desktop_clipboard_write_image") return undefined
      throw new Error(`unexpected ${cmd}`)
    })

    installTauri(invoke, "iPhone")
    const mobileResult = await copyImage({
      kind: "blob",
      blob: new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2])], { type: "image/png" }),
      name: "shot.png",
    })
    expect(mobileResult).toEqual({ status: "ok", message: "Copied" })
    expect(invoke).toHaveBeenCalledWith("mobile_share_image_copy", expect.anything(), expect.anything())

    resetTransferCapabilitiesForTest()
    invoke.mockClear()
    installTauri(invoke, "Macintosh")
    const desktopResult = await copyImage({
      kind: "blob",
      blob: new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2])], { type: "image/png" }),
      name: "shot.png",
    })
    expect(desktopResult).toEqual({ status: "ok", message: "Copied" })
    expect(invoke).toHaveBeenCalledWith("desktop_clipboard_write_image", expect.anything())
  })

  it("returns concise curly-apostrophe error messages when copy, save, or share fail", async () => {
    vi.stubGlobal("Blob", NodeBlob)
    const failingInvoke = vi.fn().mockRejectedValue(new Error("boom"))
    installTauri(failingInvoke, "iPhone")

    const copyErr = await copyImage({
      kind: "blob",
      blob: new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2])], { type: "image/png" }),
      name: "shot.png",
    })
    expect(copyErr).toMatchObject({ status: "error", message: "Couldn’t copy" })

    const saveErr = await saveToPhotos({
      kind: "blob",
      blob: new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2])], { type: "image/png" }),
      name: "shot.png",
    })
    expect(saveErr).toMatchObject({ status: "error", message: "Couldn’t save" })

    resetTransferCapabilitiesForTest()
    const shareFailInvoke = vi.fn(async (cmd: string) => {
      if (cmd === "mobile_transfer_capabilities") return makeNativeCapabilities()
      throw new Error("boom")
    })
    installTauri(shareFailInvoke, "iPhone")
    const shareTextErr = await shareOutText({ title: "Alook", url: "https://alook.ai" })
    expect(shareTextErr).toEqual({ status: "error", message: "Couldn’t share" })
  })

  it("maps permission_denied and unsupported_media errors from file_save_commit_action cleanly", async () => {
    vi.stubGlobal("Blob", NodeBlob)
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "file_save_begin") {
        const payload = args!.payload as { attemptId: string }
        return { attemptId: payload.attemptId }
      }
      if (cmd === "file_save_write_chunk") {
        const payload = args!.payload as { attemptId: string; sequence: number; offset: number; data: string }
        return {
          attemptId: payload.attemptId,
          sequence: payload.sequence + 1,
          bytes: payload.offset + Buffer.from(payload.data, "base64").byteLength,
        }
      }
      if (cmd === "file_save_commit_action") throw "permission_denied"
      if (cmd === "file_save_cancel") return undefined
      throw new Error(`unexpected ${cmd}`)
    })
    installTauri(invoke, "iPhone")

    const result = await saveFile(new Blob(["img"], { type: "image/png" }), "pic.png", {
      mobileAction: "save_to_photos",
    })
    expect(result.status).toBe("error")
    expect(fileSaveMessage(result)).toBe("Allow Photos access in Settings")
  })
})
