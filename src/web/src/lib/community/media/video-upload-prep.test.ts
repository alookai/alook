// @vitest-environment jsdom
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as analyticsFoundation from "@/lib/analytics-foundation"
import { isVideoUploadFile, prepareCommunityVideo } from "./video-upload-prep"

function buildNonFaststartMp4(): Uint8Array {
  const box = (t: string, p: Uint8Array) => {
    const out = new Uint8Array(8 + p.byteLength)
    new DataView(out.buffer).setUint32(0, out.byteLength, false)
    for (let i = 0; i < 4; i++) out[4 + i] = t.charCodeAt(i)
    out.set(p, 8)
    return out
  }
  const ftyp = box("ftyp", new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d]))
  const mdat = box("mdat", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))
  const stco = new Uint8Array(12)
  new DataView(stco.buffer).setUint32(4, 1, false)
  new DataView(stco.buffer).setUint32(8, ftyp.byteLength + 8, false)
  const moov = box("moov", box("trak", box("mdia", box("minf", box("stbl", box("stco", stco))))))
  return new Uint8Array(Buffer.concat([ftyp, mdat, moov]))
}

function atomOrder(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const names: string[] = []
  for (let off = 0; off + 8 <= bytes.byteLength; ) {
    const size = view.getUint32(off, false)
    if (size < 8 || off + size > bytes.byteLength) break
    names.push(String.fromCharCode(bytes[off + 4]!, bytes[off + 5]!, bytes[off + 6]!, bytes[off + 7]!))
    off += size
  }
  return names
}

function mockObjectUrl() {
  const create = vi.fn(() => "blob:video-prep-test")
  const revoke = vi.fn()
  const OriginalURL = URL
  vi.stubGlobal("URL", class extends OriginalURL {
    static createObjectURL = create
    static revokeObjectURL = revoke
  })
  return { create, revoke }
}

let createElementSpy: ReturnType<typeof vi.spyOn> | null = null

function mockVideoDom(opts: {
  width?: number
  height?: number
  duration?: number
  readyState?: number
  event?: "seeked" | "error" | "metadata_only" | "hang"
  onSrc?: (video: HTMLVideoElement) => void
  canvasMode?: "ok" | "null_ctx" | "throw_ctx"
  onToBlob?: (cb: BlobCallback) => void
} = {}) {
  createElementSpy?.mockRestore()
  const video = document.createElement("video")
  const canvas = document.createElement("canvas")
  Object.defineProperties(video, {
    videoWidth: { configurable: true, value: opts.width ?? 1280 },
    videoHeight: { configurable: true, value: opts.height ?? 720 },
    duration: { configurable: true, value: opts.duration ?? 8 },
    readyState: { configurable: true, value: opts.readyState ?? 4 },
  })
  const pauseSpy = vi.spyOn(video, "pause").mockImplementation(() => undefined)
  const removeAttrSpy = vi.spyOn(video, "removeAttribute")
  const loadSpy = vi.spyOn(video, "load").mockImplementation(() => undefined)
  if (opts.event !== "hang" || opts.onSrc) {
    Object.defineProperty(video, "src", {
      configurable: true,
      set() {
        if (opts.onSrc) {
          opts.onSrc(video)
          return
        }
        queueMicrotask(() => {
          if (opts.event === "error") {
            video.onerror?.(new Event("error"))
            return
          }
          video.onloadedmetadata?.(new Event("loadedmetadata"))
          if (opts.event !== "metadata_only") {
            queueMicrotask(() => video.onseeked?.(new Event("seeked")))
          }
        })
      },
      get() { return "" },
    })
  }
  createElementSpy = vi.spyOn(document, "createElement").mockImplementation(((tag: string) => (
    tag === "video" ? video : canvas
  )) as never)
  if (opts.canvasMode === "null_ctx") {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)
  } else if (opts.canvasMode === "throw_ctx") {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => { throw new Error("canvas boom") })
  } else {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
      if (opts.onToBlob) {
        opts.onToBlob(cb)
        return
      }
      cb(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" }))
    })
  }
  return { video, pauseSpy, removeAttrSpy, loadSpy }
}

afterEach(() => {
  createElementSpy = null
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("video-upload-prep", () => {
  it("detects video uploads via MIME or extension fallback including application/octet-stream", () => {
    expect(isVideoUploadFile({ name: "clip.mp4", type: "application/octet-stream" })).toBe(true)
    expect(isVideoUploadFile({ name: "capture.MOV", type: "" })).toBe(true)
    expect(isVideoUploadFile({ name: "screen.webm", type: "application/octet-stream" })).toBe(true)
    expect(isVideoUploadFile({ name: "blob", type: "video/mp4" })).toBe(true)
    expect(isVideoUploadFile({ name: "report.mp4", type: "application/pdf" })).toBe(false)
    expect(isVideoUploadFile({ name: "photo.png", type: "image/png" })).toBe(false)
  })

  it("relocates moov, captures poster JPEG, revokes ObjectURL, and emits valid video.upload_prep WAE", async () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => undefined)
    const urls = mockObjectUrl()
    const mp4 = buildNonFaststartMp4()
    expect(atomOrder(mp4)).toEqual(["ftyp", "mdat", "moov"])
    mockVideoDom({ event: "seeked" })

    const input = new File([new Uint8Array(mp4)], "demo.mp4", { type: "application/octet-stream", lastModified: 12345 })
    const result = await prepareCommunityVideo(input)
    expect(result).toMatchObject({ width: 1280, height: 720 })
    expect(result!.blob?.type).toBe("image/jpeg")
    expect(result!.file.type).toBe("video/mp4")
    expect(result!.file.lastModified).toBe(12345)
    expect(atomOrder(new Uint8Array(await result!.file.arrayBuffer()))).toEqual(["ftyp", "moov", "mdat"])
    expect(urls.revoke).toHaveBeenCalledExactlyOnceWith("blob:video-prep-test")
    expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
      kind: "operation", name: "video.upload_prep", surface: "web_upload", target: "relocated", outcome: "ok",
    }))
    expect(parseAnalyticsEvent(trackSpy.mock.calls[0]![0])).not.toBeNull()

    // Already-fast MP4 + WebM mobile_share_in surface.
    mockVideoDom({ width: 640, height: 360, duration: 4, event: "seeked" })
    const fastMp4 = new File([new Uint8Array([0, 1, 2, 3])], "fast.mp4", { type: "video/mp4" })
    await prepareCommunityVideo(fastMp4, undefined, {
      faststart: (bytes) => ({ bytes, relocated: false }),
    })
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "video.upload_prep", surface: "web_upload", target: "already_fast", outcome: "ok",
    }))

    mockVideoDom({ width: 640, height: 360, duration: 4, event: "seeked" })
    const webm = new File([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], "c.webm", { type: "video/webm" })
    await prepareCommunityVideo(webm, undefined, {
      surface: "mobile_share_in",
    })
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "video.upload_prep", surface: "mobile_share_in", target: "thumb_only", outcome: "ok",
    }))
    expect(parseAnalyticsEvent(trackSpy.mock.calls.at(-1)![0])).not.toBeNull()
  })

  it("handles timeout, decode error, readyState>=2 salvage, and detaches video element cleanly", async () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => undefined)
    const urls = mockObjectUrl()

    // Hang timeout with zero dims -> passthrough timeout.
    mockVideoDom({ width: 0, height: 0, readyState: 0, event: "hang" })
    const hevc = new File([new Uint8Array([0, 1, 2, 3])], "hevc.mov", { type: "application/octet-stream" })
    expect(await prepareCommunityVideo(hevc, undefined, { timeoutMs: 15 })).toEqual({ file: hevc, blob: null })
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "video.upload_prep", target: "passthrough", outcome: "timeout", errorCode: "thumb_timeout",
    }))

    // Decode error after faststart -> detaches video src and emits relocated_no_thumb.
    const { removeAttrSpy, loadSpy } = mockVideoDom({ width: 0, height: 0, event: "error" })
    const broken = new File([new Uint8Array(buildNonFaststartMp4())], "broken.mp4", { type: "video/mp4" })
    const brokenRes = await prepareCommunityVideo(broken)
    expect(brokenRes?.blob).toBeNull()
    expect(atomOrder(new Uint8Array(await brokenRes!.file.arrayBuffer()))).toEqual(["ftyp", "moov", "mdat"])
    expect(removeAttrSpy).toHaveBeenCalledWith("src")
    expect(loadSpy).toHaveBeenCalledOnce()
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "video.upload_prep", target: "relocated_no_thumb", outcome: "error", errorCode: "thumb_failed",
    }))

    // Timeout after metadata loaded (videoWidth > 0, readyState < 2) vs readyState >= 2 salvage.
    mockVideoDom({ width: 320, height: 180, readyState: 1, event: "hang" })
    const metaTimeout = await prepareCommunityVideo(
      new File([new Uint8Array([0, 1])], "t.webm", { type: "video/webm" }),
      undefined,
      { timeoutMs: 10 },
    )
    expect(metaTimeout?.blob).toBeNull()
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "video.upload_prep", target: "passthrough", outcome: "timeout", errorCode: "thumb_timeout",
    }))

    mockVideoDom({ width: 320, height: 180, readyState: 2, event: "hang" })
    const salvaged = await prepareCommunityVideo(
      new File([new Uint8Array([0, 1])], "s.webm", { type: "video/webm" }),
      undefined,
      { timeoutMs: 10 },
    )
    expect(salvaged?.blob).toBeInstanceOf(Blob)
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "video.upload_prep", target: "thumb_only", outcome: "ok",
    }))
    expect(urls.revoke).toHaveBeenCalledTimes(4)
  })

  it("handles faststart failure, no-DOM, canvas/zero-dim errors, and aborts at faststart/seek/toBlob", async () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => undefined)
    const explodingFaststart = () => { throw new RangeError("oom") }

    // Non-video returns null without telemetry.
    expect(await prepareCommunityVideo(new File(["hi"], "readme.txt", { type: "text/plain" }))).toBeNull()
    expect(trackSpy).not.toHaveBeenCalled()

    // Faststart throws (non-abort) -> fails open to original file and still captures thumb.
    mockObjectUrl()
    mockVideoDom({ width: 320, height: 180, duration: 2, event: "seeked" })
    const input = new File([new Uint8Array([0, 1, 2, 3])], "clip.mp4", { type: "video/mp4" })
    const failOpenRes = await prepareCommunityVideo(input, undefined, { faststart: explodingFaststart })
    expect(failOpenRes?.file).toBe(input)
    expect(failOpenRes?.blob).toBeInstanceOf(Blob)
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "video.upload_prep", target: "thumb_only", outcome: "error", errorCode: "faststart_failed",
    }))

    // Pre-aborted signal rethrows and emits cancelled.
    const preAbort = new AbortController()
    preAbort.abort(new DOMException("cancelled", "AbortError"))
    await expect(prepareCommunityVideo(input, preAbort.signal, { faststart: explodingFaststart }))
      .rejects.toThrow("cancelled")
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "video.upload_prep", target: "passthrough", outcome: "cancelled", errorCode: "aborted",
    }))

    // Mid-seek abort and mid-toBlob abort both emit cancelled and rethrow.
    const seekAbort = new AbortController()
    mockVideoDom({ onSrc: () => queueMicrotask(() => seekAbort.abort(new DOMException("stop-seek", "AbortError"))) })
    await expect(prepareCommunityVideo(
      new File([new Uint8Array([0, 1])], "a.webm", { type: "video/webm" }),
      seekAbort.signal,
    )).rejects.toThrow("stop-seek")
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "video.upload_prep", outcome: "cancelled", errorCode: "aborted",
    }))

    const blobAbort = new AbortController()
    mockVideoDom({
      event: "seeked",
      onToBlob: (cb) => {
        blobAbort.abort(new DOMException("stop-blob", "AbortError"))
        cb(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" }))
      },
    })
    await expect(prepareCommunityVideo(
      new File([new Uint8Array([0, 1])], "b.webm", { type: "video/webm" }),
      blobAbort.signal,
    )).rejects.toThrow("stop-blob")
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "video.upload_prep", outcome: "cancelled", errorCode: "aborted",
    }))

    // Null 2d context, throwing getContext, and zero dims all emit thumb_failed.
    for (const cfg of [
      { width: 320, height: 180, duration: 0, event: "seeked" as const, canvasMode: "null_ctx" as const },
      { width: 320, height: 180, event: "seeked" as const, canvasMode: "throw_ctx" as const },
      { width: 0, height: 0, event: "metadata_only" as const },
    ]) {
      mockVideoDom(cfg)
      const r = await prepareCommunityVideo(new File([new Uint8Array([0, 1])], "e.webm", { type: "video/webm" }))
      expect(r?.blob).toBeNull()
      expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
        name: "video.upload_prep", outcome: "error", errorCode: "thumb_failed",
      }))
    }
  })

  it("emits relocated_no_thumb ok when URL.createObjectURL is unavailable (no-DOM)", async () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => undefined)
    const OriginalURL = URL
    vi.stubGlobal("URL", class extends OriginalURL {
      static createObjectURL = undefined as unknown as typeof URL.createObjectURL
    })
    const noDomRes = await prepareCommunityVideo(
      new File([new Uint8Array(buildNonFaststartMp4())], "nodom.mp4", { type: "video/mp4" }),
    )
    expect(noDomRes?.blob).toBeNull()
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "video.upload_prep", target: "relocated_no_thumb", outcome: "ok",
    }))
  })
})
