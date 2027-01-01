import { afterEach, describe, expect, it, vi } from "vitest"
import { MAX_MEME_SIZE_BYTES, MAX_STICKER_IMAGE_DIMENSION_PX } from "@alook/shared"
import { fitMemeDimensions, isAnimatedWebpBytes, prepareMemeUpload } from "./meme-media"

function makeWebpHeader({ animated }: { animated: boolean }): Uint8Array {
  const buf = new Uint8Array(30)
  buf.set([0x52, 0x49, 0x46, 0x46], 0)
  buf.set([0x16, 0x00, 0x00, 0x00], 4)
  buf.set([0x57, 0x45, 0x42, 0x50], 8)
  buf.set([0x56, 0x50, 0x38, 0x58], 12)
  buf.set([0x0a, 0x00, 0x00, 0x00], 16)
  buf[20] = animated ? 0x12 : 0x10
  return buf
}

function makeFileWithBytes(bytes: Uint8Array, name: string, type: string): File {
  const file = new File([bytes.slice().buffer], name, { type })
  Object.defineProperty(file, "slice", {
    value: (start?: number, end?: number) => {
      const sliced = bytes.slice(start, end)
      return { arrayBuffer: () => Promise.resolve(sliced.buffer) }
    },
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

  it("detects animated WebP VP8X byte signatures", () => {
    expect(isAnimatedWebpBytes(makeWebpHeader({ animated: true }))).toBe(true)
    expect(isAnimatedWebpBytes(makeWebpHeader({ animated: false }))).toBe(false)
  })

  it("rejects non-image MIME types", async () => {
    const file = new File(["hello"], "notes.txt", { type: "text/plain" })
    await expect(prepareMemeUpload(file)).rejects.toThrow(/PNG, JPEG, WebP, or GIF/i)
  })

  it("resizes and compresses large static PNGs into <= 512px WebP and closes bitmap", async () => {
    const close = vi.fn()
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 1024, height: 768, close })))
    const webpBlob = new Blob([new Uint8Array(120)], { type: "image/webp" })
    class FakeOffscreenCanvas {
      getContext() { return { drawImage: vi.fn(), clearRect: vi.fn() } }
      convertToBlob() { return Promise.resolve(webpBlob) }
    }
    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas)

    const prepared = await prepareMemeUpload(makeFileWithBytes(new Uint8Array(1000), "cat.png", "image/png"))
    expect(prepared.isAnimated).toBe(false)
    expect(prepared.file.type).toBe("image/webp")
    expect(prepared.file.name).toBe("cat.webp")
    expect(prepared.width).toBe(512)
    expect(prepared.height).toBe(384)
    expect(prepared.thumbnailBlob).toBeUndefined()
    expect(close).toHaveBeenCalledOnce()
  })

  it("keeps original static file when encoded output is larger, even if dimensions exceed 512px (no bloat)", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 800, height: 800, close: vi.fn() })))
    const largerPng = new Blob([new Uint8Array(800)], { type: "image/png" })
    class FakeOffscreenCanvas {
      getContext() { return { drawImage: vi.fn(), clearRect: vi.fn() } }
      convertToBlob() { return Promise.resolve(largerPng) }
    }
    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas)

    const smallPng = makeFileWithBytes(new Uint8Array(200), "tiny.png", "image/png")
    const prepared = await prepareMemeUpload(smallPng)
    expect(prepared.file).toBe(smallPng)
    expect(prepared.width).toBe(800)
    expect(prepared.height).toBe(800)
  })

  it("still resizes <= 2 MiB images exceeding MAX_STICKER_IMAGE_DIMENSION_PX even if encoded output is larger", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({
      width: MAX_STICKER_IMAGE_DIMENSION_PX + 100,
      height: 1000,
      close: vi.fn(),
    })))
    const largerWebp = new Blob([new Uint8Array(800)], { type: "image/webp" })
    class FakeOffscreenCanvas {
      getContext() { return { drawImage: vi.fn(), clearRect: vi.fn() } }
      convertToBlob() { return Promise.resolve(largerWebp) }
    }
    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas)

    const hugeEdgePng = makeFileWithBytes(new Uint8Array(200), "banner.png", "image/png")
    const prepared = await prepareMemeUpload(hugeEdgePng)
    expect(prepared.file.type).toBe("image/webp")
    expect(prepared.file.name).toBe("banner.webp")
    expect(prepared.width).toBe(512)
    expect(prepared.height).toBeLessThanOrEqual(512)
  })

  it("skips re-encoding animated WebP and extracts a static first-frame thumbnail", async () => {
    const close = vi.fn()
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 320, height: 320, close })))
    const thumbBlob = new Blob([new Uint8Array(64)], { type: "image/webp" })
    class FakeOffscreenCanvas {
      getContext() { return { drawImage: vi.fn(), clearRect: vi.fn() } }
      convertToBlob() { return Promise.resolve(thumbBlob) }
    }
    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas)

    const animWebp = makeFileWithBytes(makeWebpHeader({ animated: true }), "loop.webp", "image/webp")
    const prepared = await prepareMemeUpload(animWebp)
    expect(prepared.isAnimated).toBe(true)
    expect(prepared.file).toBe(animWebp)
    expect(prepared.thumbnailBlob).toBe(thumbBlob)
    expect(close).toHaveBeenCalledOnce()
  })

  it("preserves animated GIFs <= 2 MiB and extracts a first-frame WebP thumbnail", async () => {
    const close = vi.fn()
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 320, height: 320, close })))
    const thumbBlob = new Blob([new Uint8Array(64)], { type: "image/webp" })
    class FakeOffscreenCanvas {
      getContext() { return { drawImage: vi.fn(), clearRect: vi.fn() } }
      convertToBlob() { return Promise.resolve(thumbBlob) }
    }
    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas)

    const gif = makeFileWithBytes(new Uint8Array(128), "party.gif", "image/gif")
    const prepared = await prepareMemeUpload(gif)
    expect(prepared.isAnimated).toBe(true)
    expect(prepared.file).toBe(gif)
    expect(prepared.thumbnailBlob).toBe(thumbBlob)
    expect(prepared.width).toBe(320)
    expect(prepared.height).toBe(320)
    expect(close).toHaveBeenCalledOnce()
  })

  it("rejects animated GIFs larger than 2 MiB", async () => {
    const gif = makeFileWithBytes(new Uint8Array(MAX_MEME_SIZE_BYTES + 10), "huge.gif", "image/gif")
    await expect(prepareMemeUpload(gif)).rejects.toThrow(/2 MB or smaller/i)
  })

  it("falls back to JPEG (.jpg) for opaque images and keeps PNG (.png) for transparent images when Safari WebP encoding returns PNG", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 1024, height: 768, close: vi.fn() })))
    const pngBlob = new Blob([new Uint8Array(400)], { type: "image/png" })
    const jpegBlob = new Blob([new Uint8Array(90)], { type: "image/jpeg" })
    let alphaByte = 255
    class SafariOffscreenCanvas {
      getContext() {
        return {
          drawImage: vi.fn(),
          clearRect: vi.fn(),
          getImageData: () => ({ data: new Uint8ClampedArray([255, 128, 64, alphaByte]) }),
        }
      }
      convertToBlob(opts?: { type?: string }) {
        if (opts?.type === "image/jpeg") return Promise.resolve(jpegBlob)
        return Promise.resolve(pngBlob)
      }
    }
    vi.stubGlobal("OffscreenCanvas", SafariOffscreenCanvas)

    const opaque = await prepareMemeUpload(makeFileWithBytes(new Uint8Array(1000), "IMG_5042.png", "image/png"))
    expect(opaque.file.type).toBe("image/jpeg")
    expect(opaque.file.name).toBe("IMG_5042.jpg")
    expect(opaque.width).toBe(512)
    expect(opaque.height).toBe(384)

    alphaByte = 128
    const transparent = await prepareMemeUpload(makeFileWithBytes(new Uint8Array(1000), "logo.png", "image/png"))
    expect(transparent.file.type).toBe("image/png")
    expect(transparent.file.name).toBe("logo.png")
  })

  it("rejects static images that remain over 2 MB after shrinking", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 2048, height: 2048, close: vi.fn() })))
    const stillTooLarge = new Blob([new Uint8Array(MAX_MEME_SIZE_BYTES + 1)], { type: "image/webp" })
    class OversizedOffscreenCanvas {
      getContext() { return { drawImage: vi.fn(), clearRect: vi.fn() } }
      convertToBlob() { return Promise.resolve(stillTooLarge) }
    }
    vi.stubGlobal("OffscreenCanvas", OversizedOffscreenCanvas)

    const hugeStatic = makeFileWithBytes(new Uint8Array(MAX_MEME_SIZE_BYTES + 100), "huge.png", "image/png")
    await expect(prepareMemeUpload(hugeStatic)).rejects.toThrow(/still over 2 MB after shrinking/i)

    class NullContextCanvas {
      getContext() { return null }
    }
    vi.stubGlobal("OffscreenCanvas", NullContextCanvas)
    await expect(prepareMemeUpload(hugeStatic)).rejects.toMatchObject({
      domainCode: "meme_size_limit",
    })
  })
})
