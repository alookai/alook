import React from "react"
import { renderToString } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Blob as NodeBlob } from "node:buffer"
import { toast } from "sonner"
import { act, fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { createApplicationOwner } from "@/lib/application-owner"
import { copyRichTextToClipboard } from "@/lib/clipboard"
import { startFileDownload } from "@/lib/file-download"
import { fileSaveMessage, saveFile } from "@/lib/file-save"
import { MessageImageAttachment } from "@/components/community/messages/media/message-image-attachment"
import {
  copyImage,
  getTransferCapabilities,
  probeMobileTransferCapabilities,
  resetTransferCapabilitiesForTest,
  saveToFiles,
  saveToPhotos,
  setTransferCapabilitiesOverrideForTest,
  shareOutMedia,
  shareOutText,
  useTransferCapabilities,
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
      if (cmd === "mobile_transfer_capabilities") return { ...makeNativeCapabilities(), shareIn: true }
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
    expect(caps.shareIn).toBe(true)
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
    expect(caps.shareIn).toBe(false)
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
      if (cmd === "trigger_mobile_haptic") return undefined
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

    invoke.mockClear()
    const validPngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2])
    const parameterizedPngResult = await copyImage({
      kind: "blob",
      blob: new Blob([validPngBytes], { type: "image/png; charset=binary" }),
      name: "shot.png",
    })
    expect(parameterizedPngResult).toEqual({ status: "ok", message: "Copied" })
    const magicBytesEmptyTypeResult = await copyImage({
      kind: "blob",
      blob: new Blob([validPngBytes], { type: "" }),
      name: "shot.png",
    })
    expect(magicBytesEmptyTypeResult).toEqual({ status: "ok", message: "Copied" })
    const magicBytesOctetStreamResult = await copyImage({
      kind: "blob",
      blob: new Blob([validPngBytes], { type: "application/octet-stream" }),
      name: "shot.png",
    })
    expect(magicBytesOctetStreamResult).toEqual({ status: "ok", message: "Copied" })
    const mobileCopyCalls = invoke.mock.calls.filter(([cmd]) => cmd === "mobile_share_image_copy")
    const mobileHapticCalls = invoke.mock.calls.filter(([cmd]) => cmd === "trigger_mobile_haptic")
    expect(mobileCopyCalls).toHaveLength(3)
    expect(mobileHapticCalls).toEqual([
      ["trigger_mobile_haptic", { style: "success" }],
      ["trigger_mobile_haptic", { style: "success" }],
      ["trigger_mobile_haptic", { style: "success" }],
    ])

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
    expect(invoke).not.toHaveBeenCalledWith("trigger_mobile_haptic", expect.anything())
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

  it("handles capability probe edge cases, SSR snapshot, and malformed native payloads", async () => {
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write: vi.fn() } })
    Object.defineProperty(navigator, "share", { configurable: true, value: vi.fn() })
    Object.defineProperty(navigator, "canShare", {
      configurable: true,
      value: vi.fn(() => {
        throw new Error("canShare boom")
      }),
    })
    expect(getTransferCapabilities().shareFile).toBe(false)

    function SsrProbe() {
      const caps = useTransferCapabilities()
      return React.createElement("span", null, String(caps.copyText))
    }
    expect(renderToString(React.createElement(SsrProbe))).toContain("true")

    resetTransferCapabilitiesForTest()
    expect((await probeMobileTransferCapabilities()).nativeMobileTransfer).toBe(false)

    Object.defineProperty(window, "__TAURI__", { configurable: true, value: { core: {} } })
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone")
    expect((await probeMobileTransferCapabilities()).nativeMobileTransfer).toBe(false)

    resetTransferCapabilitiesForTest()
    let resolveProbe!: (value: unknown) => void
    const invoke = vi.fn(() => new Promise((resolve) => { resolveProbe = resolve }))
    installTauri(invoke, "iPhone")
    const p1 = probeMobileTransferCapabilities()
    const p2 = probeMobileTransferCapabilities()
    resolveProbe({ saveToPhotos: "invalid" })
    const [r1, r2] = await Promise.all([p1, p2])
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(r1.nativeMobileTransfer).toBe(false)
    expect(r2).toBe(r1)
    expect(await probeMobileTransferCapabilities()).toBe(r1)
  })

  it("transcodes non-PNG blobs to PNG via canvas and reports decode/size/unsupported errors", async () => {
    vi.stubGlobal("Blob", NodeBlob)
    vi.stubGlobal("ClipboardItem", undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined })
    expect(await copyImage({
      kind: "blob",
      blob: new Blob(["abc"], { type: "image/jpeg" }),
      name: "pic.jpg",
    })).toEqual({
      status: "error",
      code: "unsupported",
      message: "Copying images isn’t supported here",
    })

    const write = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } })
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:jpeg")
    const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
    const drawImage = vi.fn()
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D)
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, "toBlob")
      .mockImplementation((cb) => cb(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" })))

    class FakeImage {
      naturalWidth = 64
      naturalHeight = 48
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_v: string) {
        queueMicrotask(() => this.onload?.())
      }
    }
    vi.stubGlobal("Image", FakeImage)

    const ok = await copyImage({
      kind: "blob",
      blob: new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1])], { type: "image/jpeg" }),
      name: "photo.jpg",
    })
    expect(ok).toEqual({ status: "ok", message: "Copied" })
    expect(drawImage).toHaveBeenCalledTimes(1)
    expect(createUrl).toHaveBeenCalledTimes(1)
    expect(revokeUrl).toHaveBeenCalledWith("blob:jpeg")

    // Aborted before transcode
    const ac = new AbortController()
    ac.abort()
    expect(await copyImage(
      { kind: "blob", blob: new Blob(["x"], { type: "image/jpeg" }), name: "x.jpg" },
      { signal: ac.signal },
    )).toEqual({ status: "cancelled" })

    // Image load error
    class ErrorImage {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(_v: string) {
        queueMicrotask(() => this.onerror?.())
      }
    }
    vi.stubGlobal("Image", ErrorImage)
    expect(await copyImage({
      kind: "blob",
      blob: new Blob(["bad"], { type: "image/jpeg" }),
      name: "bad.jpg",
    })).toMatchObject({ status: "error", message: "Couldn’t copy" })

    // Missing 2D context & empty PNG output
    vi.stubGlobal("Image", FakeImage)
    getContext.mockReturnValueOnce(null)
    expect(await copyImage({
      kind: "blob",
      blob: new Blob(["abc"], { type: "image/jpeg" }),
      name: "ctx.jpg",
    })).toMatchObject({ status: "error", message: "Couldn’t copy" })

    toBlob.mockImplementationOnce((cb) => cb(null))
    expect(await copyImage({
      kind: "blob",
      blob: new Blob(["abc"], { type: "image/jpeg" }),
      name: "empty.jpg",
    })).toMatchObject({ status: "error", message: "Couldn’t copy" })

    // URL fetch errors: HTTP 500, oversized content-length, oversized body
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response("err", { status: 500 }))
      .mockResolvedValueOnce(new Response("x", {
        status: 200,
        headers: { "content-length": String(20 * 1024 * 1024) },
      }))
      .mockResolvedValueOnce(new Response(new Uint8Array(16), {
        status: 200,
        headers: { "content-type": "image/png" },
      })))
    expect(await copyImage({ kind: "url", url: "/a.png", name: "a.png" }))
      .toMatchObject({ status: "error", message: "Couldn’t copy" })
    expect(await copyImage({ kind: "url", url: "/big.png", name: "big.png" }))
      .toEqual({ status: "error", code: "image_too_large", message: "Image is too large to copy" })
    setTransferCapabilitiesOverrideForTest({
      copyText: true,
      copyImage: true,
      saveImageToPhotos: false,
      saveVideoToPhotos: false,
      saveToFiles: true,
      shareText: false,
      shareFile: false,
      maxFileBytes: 100,
      maxCopyImageBytes: 8,
      nativeMobileTransfer: false,
    })
    expect(await copyImage({ kind: "url", url: "/body-big.png", name: "body-big.png" }))
      .toEqual({ status: "error", code: "image_too_large", message: "Image is too large to copy" })

    // Busy and cancelled error codes on copyImage
    resetTransferCapabilitiesForTest()
    write.mockRejectedValueOnce({ code: "busy" }).mockRejectedValueOnce({ code: "cancelled" })
    const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1])], { type: "image/png" })
    expect(await copyImage({ kind: "blob", blob: pngBlob, name: "b.png" }))
      .toEqual({ status: "error", code: "busy", message: "Another transfer is already in progress" })
    expect(await copyImage({ kind: "blob", blob: pngBlob, name: "c.png" }))
      .toEqual({ status: "cancelled" })
  })

  it("covers saveToPhotos legacy/native/error paths and saveToFiles URL routing", async () => {
    vi.stubGlobal("Blob", NodeBlob)
    expect(await saveToPhotos({ kind: "blob", blob: new Blob(["x"]), name: "x.png" })).toEqual({
      status: "error",
      code: "unsupported",
      message: "Saving to Photos isn’t supported here",
    })

    const legacyInvoke = vi.fn(async (cmd: string, _a?: unknown, opts?: { headers?: Record<string, string> }) => {
      if (cmd === "mobile_transfer_capabilities") throw new Error("not found")
      if (cmd === "mobile_share_image_save") {
        return { attemptId: opts?.headers?.["x-attempt-id"], status: "saved", destination: "pictures" }
      }
      throw new Error(`unexpected ${cmd}`)
    })
    installTauri(legacyInvoke, "Android")

    expect(await saveToPhotos({
      kind: "blob",
      blob: new Blob(["v"], { type: "video/mp4" }),
      name: "clip.mp4",
      contentType: "video/mp4",
    })).toEqual({
      status: "error",
      code: "unsupported",
      message: "Update Alook App to save videos to Photos",
    })

    const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1])], { type: "image/png" })
    expect(await saveToPhotos({ kind: "blob", blob: pngBlob, name: "pic.jpg" }))
      .toEqual({ status: "ok", message: "Saved to Pictures/Alook", destination: "pictures" })

    legacyInvoke.mockImplementationOnce(
      async (cmd: string, _a?: unknown, opts?: { headers?: Record<string, string> }) => {
        if (cmd === "mobile_share_image_save") {
          return { attemptId: opts?.headers?.["x-attempt-id"], status: "saved", destination: "document" }
        }
        throw new Error(`unexpected ${cmd}`)
      },
    )
    expect(await saveToPhotos({ kind: "blob", blob: pngBlob, name: "doc.png" }))
      .toEqual({ status: "ok", message: "Saved", destination: "document" })

    legacyInvoke.mockRejectedValueOnce({ code: "permission_denied" })
    expect(await saveToPhotos({ kind: "blob", blob: pngBlob, name: "p.png" }))
      .toEqual({ status: "error", code: "permission_denied", message: "Allow Photos access in Settings" })

    legacyInvoke.mockRejectedValueOnce({ code: "cancelled" })
    expect(await saveToPhotos({ kind: "blob", blob: pngBlob, name: "c.png" }))
      .toEqual({ status: "cancelled" })

    const ac = new AbortController()
    ac.abort()
    expect(await saveToPhotos({ kind: "blob", blob: pngBlob, name: "a.png" }, { signal: ac.signal }))
      .toEqual({ status: "cancelled" })

    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", {
      status: 200,
      headers: { "content-length": String(20 * 1024 * 1024) },
    })))
    expect(await saveToPhotos({ kind: "url", url: "/huge.png", name: "huge.png" })).toEqual({
      status: "error",
      code: "image_too_large",
      message: "Image is too large — try Save file",
    })

    // Native mobile URL paths for saveToPhotos, saveToFiles, and cancelled/error mapping
    resetTransferCapabilitiesForTest()
    const nativeInvoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mobile_transfer_capabilities") return makeNativeCapabilities()
      if (cmd === "file_save_begin") {
        return { attemptId: (args!.payload as { attemptId: string }).attemptId }
      }
      if (cmd === "file_save_write_chunk") {
        const p = args!.payload as { attemptId: string; sequence: number; offset: number; data: string }
        return {
          attemptId: p.attemptId,
          sequence: p.sequence + 1,
          bytes: p.offset + Buffer.from(p.data, "base64").byteLength,
        }
      }
      if (cmd === "file_save_commit_action") {
        const p = args!.payload as { attemptId: string; bytes: number; action: string }
        if (p.action === "save_to_photos") return { attemptId: p.attemptId, status: "cancelled" }
        return {
          attemptId: p.attemptId,
          status: "saved",
          name: "doc.pdf",
          mime: "application/pdf",
          bytes: p.bytes,
          sha256: "e".repeat(64),
          destination: "files",
        }
      }
      if (cmd === "file_save_cancel") return undefined
      throw new Error(`unexpected ${cmd}`)
    })
    installTauri(nativeInvoke, "iPhone")
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bytes", {
      status: 200,
      headers: { "content-type": "application/pdf" },
    })))
    expect(await saveToPhotos({ kind: "url", url: "/p.png", name: "p.png" }))
      .toEqual({ status: "cancelled" })
    const savedFile = await saveToFiles({ kind: "url", url: "/doc.pdf", name: "doc.pdf" })
    expect(savedFile.status).toBe("saved")
  })

  it("covers shareOutText and shareOutMedia across native, Web Share, abort, and unsupported paths", async () => {
    vi.stubGlobal("Blob", NodeBlob)
    Object.defineProperty(navigator, "share", { configurable: true, value: undefined })
    Object.defineProperty(navigator, "canShare", { configurable: true, value: undefined })
    expect(await shareOutText({ text: "hi" }))
      .toEqual({ status: "error", code: "unsupported", message: "Sharing isn’t supported here" })
    expect(await shareOutMedia({ kind: "blob", blob: new Blob(["x"]), name: "x.png" }))
      .toEqual({ status: "error", code: "unsupported", message: "Sharing isn’t supported here" })

    const webShare = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new DOMException("Cancelled", "AbortError"))
      .mockRejectedValueOnce(new Error("denied"))
    Object.defineProperty(navigator, "share", { configurable: true, value: webShare })
    expect(await shareOutText({ text: "hi" }))
      .toEqual({ status: "ok", message: "Shared", destination: "share" })
    expect(await shareOutText({ text: "hi" })).toEqual({ status: "cancelled" })
    expect(await shareOutText({ text: "hi" }))
      .toEqual({ status: "error", message: "Couldn’t share" })

    const canShare = vi.fn().mockReturnValueOnce(false).mockReturnValue(true)
    const mediaShare = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new DOMException("Cancelled", "AbortError"))
      .mockRejectedValueOnce(new Error("fail"))
    Object.defineProperty(navigator, "canShare", { configurable: true, value: canShare })
    Object.defineProperty(navigator, "share", { configurable: true, value: mediaShare })
    const fileSrc = { kind: "blob" as const, blob: new Blob(["a"]), name: "a.txt", contentType: "text/plain" }
    expect(await shareOutMedia(fileSrc)).toEqual({
      status: "error",
      code: "unsupported",
      message: "Sharing this file isn’t supported here",
    })
    expect(await shareOutMedia(fileSrc))
      .toEqual({ status: "ok", message: "Shared", destination: "share" })
    expect(await shareOutMedia(fileSrc)).toEqual({ status: "cancelled" })
    expect(await shareOutMedia(fileSrc)).toEqual({ status: "error", message: "Couldn’t share" })

    // Native mobile shareOutText cancelled / busy + shareOutMedia URL
    resetTransferCapabilitiesForTest()
    let mode = "cancelled"
    const nativeInvoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mobile_transfer_capabilities") return makeNativeCapabilities()
      if (cmd === "mobile_share_out_text") {
        if (mode === "cancelled") return { status: "cancelled" }
        if (mode === "thrown-cancelled") throw "cancelled"
        throw "busy"
      }
      if (cmd === "file_save_begin") {
        return { attemptId: (args!.payload as { attemptId: string }).attemptId }
      }
      if (cmd === "file_save_write_chunk") {
        const p = args!.payload as { attemptId: string; sequence: number; offset: number; data: string }
        return {
          attemptId: p.attemptId,
          sequence: p.sequence + 1,
          bytes: p.offset + Buffer.from(p.data, "base64").byteLength,
        }
      }
      if (cmd === "file_save_commit_action") {
        const p = args!.payload as { attemptId: string; bytes: number }
        return {
          attemptId: p.attemptId,
          status: "started",
          name: "pic.png",
          mime: "image/png",
          bytes: p.bytes,
          sha256: "f".repeat(64),
          destination: "share",
        }
      }
      throw new Error(`unexpected ${cmd}`)
    })
    installTauri(nativeInvoke, "iPhone")
    expect(await shareOutText({ text: "x" })).toEqual({ status: "cancelled" })
    mode = "thrown-cancelled"
    expect(await shareOutText({ text: "x" })).toEqual({ status: "cancelled" })
    mode = "busy"
    expect(await shareOutText({ text: "x" }))
      .toEqual({ status: "error", code: "busy", message: "Another share is already open" })

    vi.stubGlobal("fetch", vi.fn(async () => new Response("png", {
      status: 200,
      headers: { "content-type": "image/png" },
    })))
    expect(await shareOutMedia({ kind: "url", url: "/pic.png", name: "pic.png" }))
      .toEqual({ status: "ok", message: "Share sheet opened", destination: "share" })
  })

  it("exercises useMediaTransfer actions, concurrency guard, copy reset timer, and toasts", async () => {
    vi.stubGlobal("Blob", NodeBlob)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const successSpy = vi.spyOn(toast, "success").mockImplementation(() => "" as never)
    const errorSpy = vi.spyOn(toast, "error").mockImplementation(() => "" as never)
    let resolveCopy!: () => void
    const write = vi.fn(() => new Promise<void>((resolve) => { resolveCopy = resolve }))
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } })
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("fail")),
    })
    Object.defineProperty(navigator, "canShare", { configurable: true, value: vi.fn(() => true) })
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:dl")
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2])
    vi.stubGlobal("fetch", vi.fn(async () => new Response(pngBytes, {
      status: 200,
      headers: { "content-type": "image/png" },
    })))

    let api!: ReturnType<typeof useMediaTransfer>
    function Harness() {
      api = useMediaTransfer({ url: "/item.png", name: "item.png", contentType: "image/png", kind: "image" })
      return React.createElement("div", {
        "data-testid": "state",
        "data-copied": String(api.copied),
        "data-saved": String(api.savedToPhotos),
        "data-busy": api.busyAction ?? "",
      })
    }

    const view = render(React.createElement(Harness))

    // Copy + concurrent guard + timer reset
    let p1!: ReturnType<typeof api.copyImage>
    let p2!: ReturnType<typeof api.copyImage>
    act(() => {
      p1 = api.copyImage()
      p2 = api.copyImage()
    })
    expect(await p2).toEqual({ status: "cancelled" })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(write).toHaveBeenCalledTimes(1)
    await act(async () => {
      resolveCopy()
      await p1
    })
    expect(view.getByTestId("state")).toHaveAttribute("data-copied", "true")
    expect(successSpy).toHaveBeenCalledWith("Copied")
    act(() => { vi.advanceTimersByTime(1700) })
    expect(view.getByTestId("state")).toHaveAttribute("data-copied", "false")

    // saveToFiles ok + error + share ok (silent) + share error
    await act(async () => {
      await api.saveToFiles()
    })
    expect(anchorClick).toHaveBeenCalledTimes(1)
    expect(successSpy).toHaveBeenCalledWith("Download started")

    vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"))
    await act(async () => {
      await api.saveToFiles()
    })
    expect(errorSpy).toHaveBeenCalledWith("Couldn’t save — retry")

    successSpy.mockClear()
    await act(async () => {
      await api.share()
    })
    expect(successSpy).not.toHaveBeenCalled()

    await act(async () => {
      await api.share()
    })
    expect(errorSpy).toHaveBeenCalledWith("Couldn’t share")

    // saveToPhotos error on web
    await act(async () => {
      await api.saveToPhotos()
    })
    expect(errorSpy).toHaveBeenCalledWith("Saving to Photos isn’t supported here")

    // Retired view guard after unmount
    view.unmount()
    expect(await api.copyImage()).toEqual({ status: "cancelled" })
    vi.useRealTimers()
  })

  it("covers native saveToPhotos error/success, fallback contentType, timer unmount, and file-download mobileAction", async () => {
    vi.stubGlobal("Blob", NodeBlob)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const successSpy = vi.spyOn(toast, "success").mockImplementation(() => "" as never)
    const errorSpy = vi.spyOn(toast, "error").mockImplementation(() => "" as never)

    // 1. Legacy mobile photos destination + permission_denied
    const legacyInvoke = vi.fn(async (cmd: string, _a?: unknown, opts?: { headers?: Record<string, string> }) => {
      if (cmd === "mobile_transfer_capabilities") throw new Error("not found")
      if (cmd === "mobile_share_image_save") {
        return { attemptId: opts?.headers?.["x-attempt-id"], status: "saved", destination: "photos" }
      }
      throw new Error(`unexpected ${cmd}`)
    })
    installTauri(legacyInvoke, "iPhone")
    const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1])], { type: "image/png" })
    expect(await saveToPhotos({ kind: "blob", blob: pngBlob, name: "p.png" }))
      .toEqual({ status: "ok", message: "Saved to Photos", destination: "photos" })

    // 2. Native mobile saveToPhotos error via mapFileSaveResult + file-download save_to_files + URL contentType fallback
    resetTransferCapabilitiesForTest()
    let failPhotos = true
    const nativeInvoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mobile_transfer_capabilities") return makeNativeCapabilities()
      if (cmd === "file_save_begin") {
        return { attemptId: (args!.payload as { attemptId: string }).attemptId }
      }
      if (cmd === "file_save_write_chunk") {
        const p = args!.payload as { attemptId: string; sequence: number; offset: number; data: string }
        return {
          attemptId: p.attemptId,
          sequence: p.sequence + 1,
          bytes: p.offset + Buffer.from(p.data, "base64").byteLength,
        }
      }
      if (cmd === "file_save_commit_action") {
        const p = args!.payload as { attemptId: string; bytes: number; action: string }
        if (p.action === "save_to_photos" && failPhotos) throw "permission_denied"
        return {
          attemptId: p.attemptId,
          status: "saved",
          name: p.action === "save_to_photos" ? "photo.png" : "doc.pdf",
          mime: p.action === "save_to_photos" ? "image/png" : "application/pdf",
          bytes: p.bytes,
          sha256: "a".repeat(64),
          destination: p.action === "save_to_photos" ? "photos" : "files",
        }
      }
      if (cmd === "file_save_cancel") return undefined
      throw new Error(`unexpected ${cmd}`)
    })
    installTauri(nativeInvoke, "iPhone")
    expect(await saveToPhotos({ kind: "blob", blob: pngBlob, name: "photo.png" }))
      .toEqual({ status: "error", code: "permission_denied", message: "Allow Photos access in Settings" })

    const mockPngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(mockPngBytes, {
        status: 200,
        headers: { "content-type": "application/pdf" },
      }))
      .mockImplementation(() => Promise.resolve(new Response(mockPngBytes, {
        status: 200,
      }))))
    const owner = createApplicationOwner("viewer")
    const dlResult = await startFileDownload(owner, { url: "/doc.pdf", name: "doc.pdf" })
    expect(dlResult.status).toBe("saved")

    // Empty blob.type fallback in resolveBlobFromSource
    Object.defineProperty(navigator, "share", { configurable: true, value: vi.fn().mockResolvedValue(undefined) })
    Object.defineProperty(navigator, "canShare", { configurable: true, value: vi.fn(() => true) })
    resetTransferCapabilitiesForTest()
    Reflect.deleteProperty(window, "__TAURI__")
    expect(await shareOutMedia({ kind: "blob", blob: new Blob(["raw"]), name: "raw.bin" }))
      .toEqual({ status: "ok", message: "Shared", destination: "share" })
    expect(await shareOutMedia({ kind: "url", url: "/raw.bin", name: "raw.bin" }))
      .toEqual({ status: "ok", message: "Shared", destination: "share" })

    // 3. useMediaTransfer: savedToPhotos state + copy timer after unmount + in-flight unmount catch
    installTauri(nativeInvoke, "iPhone")
    failPhotos = false
    let api!: ReturnType<typeof useMediaTransfer>
    function PhotoHarness() {
      api = useMediaTransfer({ url: "/photo.png", name: "photo.png", contentType: "image/png", kind: "image" })
      return React.createElement("div", { "data-testid": "pstate", "data-saved": String(api.savedToPhotos) })
    }
    const photoView = render(React.createElement(PhotoHarness))
    await act(async () => {
      await api.saveToPhotos()
    })
    expect(photoView.getByTestId("pstate")).toHaveAttribute("data-saved", "true")
    expect(successSpy).toHaveBeenCalledWith("Saved to Photos")

    // Copy then unmount before 1600ms timer fires
    let resolveInFlight!: (res: Response) => void
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: vi.fn().mockResolvedValue(undefined) },
    })
    Reflect.deleteProperty(window, "__TAURI__")
    resetTransferCapabilitiesForTest()
    await act(async () => {
      await api.copyImage()
    })
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { resolveInFlight = resolve })))
    let pendingCopy!: ReturnType<typeof api.copyImage>
    act(() => { pendingCopy = api.copyImage() })
    photoView.unmount()
    act(() => { vi.advanceTimersByTime(1700) })
    resolveInFlight(new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]), {
      status: 200,
      headers: { "content-type": "image/png" },
    }))
    expect(await pendingCopy).toEqual({ status: "cancelled" })

    // 4. MessageImageAttachment hides redundant Save file when Save photo is available, and shows
    //    Save file with error toast when Save photo is unavailable
    vi.useRealTimers()
    setTransferCapabilitiesOverrideForTest({
      copyText: true,
      copyImage: true,
      saveImageToPhotos: true,
      saveVideoToPhotos: true,
      saveToFiles: true,
      shareText: true,
      shareFile: true,
      maxFileBytes: 100 * 1024 * 1024,
      maxCopyImageBytes: 10 * 1024 * 1024,
      nativeMobileTransfer: true,
    })
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")))
    const imgView = render(React.createElement(MessageImageAttachment, {
      attachment: { kind: "image", id: "img-1", name: "shot.png", url: "/shot.png", width: 200, height: 150 },
      testId: "ctx-photo",
    }))
    fireEvent.contextMenu(imgView.getByTestId("ctx-photo").parentElement!, { button: 2 })
    const copyItem = await imgView.findByRole("menuitem", { name: "Copy" })
    expect(imgView.getByRole("menuitem", { name: "Save photo" })).toBeInTheDocument()
    expect(imgView.getByRole("menuitem", { name: "Share" })).toBeInTheDocument()
    expect(imgView.queryByRole("menuitem", { name: /^(Save file|Download)$/ })).not.toBeInTheDocument()
    fireEvent.click(copyItem)
    imgView.unmount()

    setTransferCapabilitiesOverrideForTest({
      copyText: true,
      copyImage: true,
      saveImageToPhotos: false,
      saveVideoToPhotos: false,
      saveToFiles: true,
      shareText: true,
      shareFile: true,
      maxFileBytes: 100 * 1024 * 1024,
      maxCopyImageBytes: 10 * 1024 * 1024,
      nativeMobileTransfer: true,
    })
    const fallbackView = render(React.createElement(MessageImageAttachment, {
      attachment: { kind: "image", id: "img-2", name: "shot.png", url: "/shot.png", width: 200, height: 150 },
      testId: "ctx-photo-fallback",
    }))
    fireEvent.contextMenu(fallbackView.getByTestId("ctx-photo-fallback").parentElement!, { button: 2 })
    const saveItem = await fallbackView.findByRole("menuitem", { name: "Save file" })
    fireEvent.click(saveItem)
    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith("Couldn’t save"))
  })
})
