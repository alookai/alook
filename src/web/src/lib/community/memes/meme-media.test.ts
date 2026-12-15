import { afterEach, describe, expect, it, vi } from "vitest"
import {
  fitMemeDimensions,
  isAnimatedGifBytes,
  isAnimatedWebpBytes,
  prepareMemeUpload,
} from "./meme-media"
import { MAX_MEME_SIZE_BYTES } from "./types"

function makeWebpHeader({ animated }: { animated: boolean }): Uint8Array {
  // RIFF + size + WEBP + VP8X + chunkSize(10) + flags + reserved + canvas dims
  const buf = new Uint8Array(30)
  buf.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
  buf.set([0x16, 0x00, 0x00, 0x00], 4)
  buf.set([0x57, 0x45, 0x42, 0x50], 8) // WEBP
  buf.set([0x56, 0x50, 0x38, 0x58], 12) // VP8X
  buf.set([0x0a, 0x00, 0x00, 0x00], 16) // chunk size 10
  buf[20] = animated ? 0x12 : 0x10 // 0x02 animation bit + 0x10 alpha bit
  return buf
}

function makeGifBytes(frameCount: 1 | 2): Uint8Array {
  const header = [
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
    0x01, 0x00, 0x01, 0x00, // 1x1
    0x00, 0x00, 0x00, // no GCT
  ]
  const frame = [
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, // image descriptor
    0x02, // LZW min code size
    0x02, 0x4c, 0x01, // sub-block
    0x00, // block terminator
  ]
  const bytes = [...header, ...frame, ...(frameCount === 2 ? frame : []), 0x3b]
  return new Uint8Array(bytes)
}

function makeFileWithBytes(bytes: Uint8Array, name: string, type: string): File {
  const file = new File([bytes.slice().buffer], name, { type })
  Object.defineProperty(file, "arrayBuffer", {
    value: () => Promise.resolve(bytes.slice().buffer),
  })
  return file
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("meme-media", () => {
  it("fits dimensions to <= 512px without upscaling smaller images", () => {
    expect(fitMemeDimensions(1024, 512)).toEqual({ width: 512, height: 256 })
    expect(fitMemeDimensions(400, 800)).toEqual({ width: 256, height: 512 })
    expect(fitMemeDimensions(320, 320)).toEqual({ width: 320, height: 320 })
  })

  it("detects animated WebP and animated GIF byte signatures", () => {
    expect(isAnimatedWebpBytes(makeWebpHeader({ animated: true }))).toBe(true)
    expect(isAnimatedWebpBytes(makeWebpHeader({ animated: false }))).toBe(false)
    expect(isAnimatedGifBytes(makeGifBytes(2))).toBe(true)
    expect(isAnimatedGifBytes(makeGifBytes(1))).toBe(false)
  })

  it("rejects non-image MIME types", async () => {
    const file = new File(["hello"], "notes.txt", { type: "text/plain" })
    await expect(prepareMemeUpload(file)).rejects.toThrow(/PNG, JPEG, WebP, or GIF/i)
  })

  it("resizes and compresses large static PNGs into <= 512px WebP", async () => {
    const close = vi.fn()
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 1024, height: 768, close })))
    const drawImage = vi.fn()
    const clearRect = vi.fn()
    const webpBlob = new Blob([new Uint8Array(120)], { type: "image/webp" })
    class FakeOffscreenCanvas {
      width: number
      height: number
      constructor(width: number, height: number) {
        this.width = width
        this.height = height
      }
      getContext() {
        return { drawImage, clearRect }
      }
      convertToBlob() {
        return Promise.resolve(webpBlob)
      }
    }
    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas)

    const source = makeFileWithBytes(new Uint8Array(1000), "cat.png", "image/png")
    const prepared = await prepareMemeUpload(source)

    expect(prepared.isAnimated).toBe(false)
    expect(prepared.file.type).toBe("image/webp")
    expect(prepared.file.name).toBe("cat.webp")
    expect(prepared.width).toBe(512)
    expect(prepared.height).toBe(384)
    expect(prepared.thumbnailBlob).toBeUndefined()
    expect(close).toHaveBeenCalledOnce()
  })

  it("keeps original static file when encoded WebP is larger and dimensions fit", async () => {
    const close = vi.fn()
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 256, height: 256, close })))
    const largerWebp = new Blob([new Uint8Array(800)], { type: "image/webp" })
    class FakeOffscreenCanvas {
      getContext() {
        return { drawImage: vi.fn(), clearRect: vi.fn() }
      }
      convertToBlob() {
        return Promise.resolve(largerWebp)
      }
    }
    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas)

    const smallPng = makeFileWithBytes(new Uint8Array(200), "tiny.png", "image/png")
    const prepared = await prepareMemeUpload(smallPng)

    expect(prepared.file).toBe(smallPng)
    expect(prepared.width).toBe(256)
    expect(prepared.height).toBe(256)
  })

  it("preserves animated GIFs <= 2 MiB and extracts a first-frame WebP thumbnail", async () => {
    const close = vi.fn()
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 320, height: 320, close })))
    const thumbBlob = new Blob([new Uint8Array(64)], { type: "image/webp" })
    class FakeOffscreenCanvas {
      getContext() {
        return { drawImage: vi.fn(), clearRect: vi.fn() }
      }
      convertToBlob() {
        return Promise.resolve(thumbBlob)
      }
    }
    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas)

    const gif = makeFileWithBytes(makeGifBytes(2), "party.gif", "image/gif")
    const prepared = await prepareMemeUpload(gif)

    expect(prepared.isAnimated).toBe(true)
    expect(prepared.file).toBe(gif)
    expect(prepared.thumbnailBlob).toBe(thumbBlob)
    expect(prepared.width).toBe(320)
    expect(prepared.height).toBe(320)
  })

  it("rejects animated GIFs larger than 2 MiB", async () => {
    const oversized = new Uint8Array(MAX_MEME_SIZE_BYTES + 10)
    oversized.set(makeGifBytes(2), 0)
    const gif = makeFileWithBytes(oversized, "huge.gif", "image/gif")
    await expect(prepareMemeUpload(gif)).rejects.toThrow(/2 MB or smaller/i)
  })
})
