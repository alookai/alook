// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { isVideoUploadFile, prepareCommunityVideo } from "./video-upload-prep"

function atom(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, out.byteLength, false)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(payload, 8)
  return out
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

function buildNonFaststartMp4(): Uint8Array {
  const ftyp = atom("ftyp", new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d]))
  const mdat = atom("mdat", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))
  const stcoPayload = new Uint8Array(12)
  const stcoView = new DataView(stcoPayload.buffer)
  stcoView.setUint32(4, 1, false)
  stcoView.setUint32(8, ftyp.byteLength + 8, false)
  const moov = atom("moov", atom("trak", atom("mdia", atom("minf", atom("stbl", atom("stco", stcoPayload))))))
  return concatBytes(ftyp, mdat, moov)
}

function atomOrder(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const names: string[] = []
  let offset = 0
  while (offset + 8 <= bytes.byteLength) {
    const size = view.getUint32(offset, false)
    if (size < 8 || offset + size > bytes.byteLength) break
    names.push(String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!))
    offset += size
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

function stubCreatedVideo(onVideo: (video: HTMLVideoElement) => void) {
  const video = document.createElement("video")
  const canvas = document.createElement("canvas")
  onVideo(video)
  vi.spyOn(document, "createElement").mockImplementation(((tag: string) => (tag === "video" ? video : canvas)) as never)
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("video-upload-prep", () => {
  it("detects video uploads via MIME or filename extension fallback including application/octet-stream", () => {
    expect(isVideoUploadFile({ name: "clip.mp4", type: "application/octet-stream" })).toBe(true)
    expect(isVideoUploadFile({ name: "capture.MOV", type: "" })).toBe(true)
    expect(isVideoUploadFile({ name: "screen.webm", type: "application/octet-stream" })).toBe(true)
    expect(isVideoUploadFile({ name: "blob", type: "video/mp4" })).toBe(true)
    expect(isVideoUploadFile({ name: "report.mp4", type: "application/pdf" })).toBe(false)
    expect(isVideoUploadFile({ name: "photo.png", type: "image/png" })).toBe(false)
  })

  it("relocates moov before mdat via real relocateMp4MoovToFront, captures poster JPEG, and revokes ObjectURL", async () => {
    const urls = mockObjectUrl()
    const mp4 = buildNonFaststartMp4()
    expect(atomOrder(mp4)).toEqual(["ftyp", "mdat", "moov"])

    stubCreatedVideo((video) => {
      Object.defineProperties(video, {
        videoWidth: { configurable: true, value: 1280 },
        videoHeight: { configurable: true, value: 720 },
        duration: { configurable: true, value: 8 },
        readyState: { configurable: true, value: 4 },
      })
      vi.spyOn(video, "pause").mockImplementation(() => undefined)
      vi.spyOn(video, "load").mockImplementation(() => undefined)
      Object.defineProperty(video, "src", {
        configurable: true,
        set() {
          queueMicrotask(() => {
            video.onloadedmetadata?.(new Event("loadedmetadata"))
            queueMicrotask(() => video.onseeked?.(new Event("seeked")))
          })
        },
        get() { return "" },
      })
    })

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
      cb(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" }))
    })

    const input = new File([new Uint8Array(mp4)], "demo.mp4", { type: "application/octet-stream", lastModified: 12345 })
    const result = await prepareCommunityVideo(input)
    expect(result).not.toBeNull()
    expect(result!.width).toBe(1280)
    expect(result!.height).toBe(720)
    expect(result!.blob).toBeInstanceOf(Blob)
    expect(result!.blob?.type).toBe("image/jpeg")
    expect(result!.file.name).toBe("demo.mp4")
    expect(result!.file.type).toBe("video/mp4")
    expect(result!.file.lastModified).toBe(12345)
    expect(atomOrder(new Uint8Array(await result!.file.arrayBuffer()))).toEqual(["ftyp", "moov", "mdat"])
    expect(urls.revoke).toHaveBeenCalledExactlyOnceWith("blob:video-prep-test")
  })

  it("fails soft on decode timeout without hanging upload and still revokes ObjectURL", async () => {
    const urls = mockObjectUrl()
    stubCreatedVideo((video) => {
      vi.spyOn(video, "pause").mockImplementation(() => undefined)
      vi.spyOn(video, "load").mockImplementation(() => undefined)
    })

    const input = new File([new Uint8Array([0, 1, 2, 3])], "hevc.mov", { type: "application/octet-stream" })
    const result = await prepareCommunityVideo(input, undefined, { timeoutMs: 20 })
    expect(result).toEqual({ file: input, blob: null })
    expect(urls.revoke).toHaveBeenCalledExactlyOnceWith("blob:video-prep-test")
  })

  it("detaches video src and calls load() on decode error/timeout so decoder never leaks", async () => {
    const urls = mockObjectUrl()
    let createdVideo!: HTMLVideoElement
    let removeAttrSpy!: ReturnType<typeof vi.spyOn>
    let loadSpy!: ReturnType<typeof vi.spyOn>
    stubCreatedVideo((video) => {
      createdVideo = video
      vi.spyOn(createdVideo, "pause").mockImplementation(() => undefined)
      removeAttrSpy = vi.spyOn(createdVideo, "removeAttribute")
      loadSpy = vi.spyOn(createdVideo, "load").mockImplementation(() => undefined)
      Object.defineProperty(createdVideo, "src", {
        configurable: true,
        set() { queueMicrotask(() => createdVideo.onerror?.(new Event("error"))) },
        get() { return "" },
      })
    })

    const input = new File([new Uint8Array([0, 1, 2, 3])], "broken.mp4", { type: "video/mp4" })
    const result = await prepareCommunityVideo(input)
    expect(result).toEqual({ file: input, blob: null })
    expect(removeAttrSpy).toHaveBeenCalledWith("src")
    expect(loadSpy).toHaveBeenCalledOnce()
    expect(urls.revoke).toHaveBeenCalledExactlyOnceWith("blob:video-prep-test")
  })

  it("fails open to original file when faststart throws a non-abort error, but rethrows on abort", async () => {
    mockObjectUrl()
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined)
    const input = new File([new Uint8Array([0, 1, 2, 3])], "clip.mp4", { type: "video/mp4" })
    const explodingFaststart = () => { throw new RangeError("allocation failed") }

    const res = await prepareCommunityVideo(input, undefined, { faststart: explodingFaststart, timeoutMs: 10 })
    expect(res).toEqual({ file: input, blob: null })

    const controller = new AbortController()
    controller.abort(new DOMException("cancelled", "AbortError"))
    await expect(
      prepareCommunityVideo(input, controller.signal, { faststart: explodingFaststart }),
    ).rejects.toThrow("cancelled")
  })
})
