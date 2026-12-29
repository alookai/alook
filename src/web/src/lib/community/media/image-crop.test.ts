import { describe, it, expect, vi } from "vitest"
import { MAX_ICON_SOURCE_FILE_SIZE_BYTES } from "@alook/shared"
import { acquireIconCropSource, validateIconSourceFile, deriveCroppedFileName, buildCroppedIconFile, getCroppedIconBlob } from "./image-crop"

function fakeFile(name: string, type: string, size: number): File {
  return {
    name,
    type,
    size,
  } as File
}

describe("validateIconSourceFile", () => {
  it("accepts png/jpeg/webp, image/jpg alias, and case-insensitive MIME under the size cap", () => {
    for (const type of [
      "image/png",
      "image/jpeg",
      "image/webp",
      "image/jpg",
      "IMAGE/PNG",
      "Image/Jpeg",
      "IMAGE/JPG",
      "IMAGE/WEBP",
    ]) {
      expect(validateIconSourceFile(fakeFile("f.png", type, 1024))).toEqual({ ok: true })
    }
  })

  it("accepts empty file.type when filename ends with a supported image extension", () => {
    for (const name of ["avatar.png", "photo.jpg", "IMG_001.JPEG", "icon.WEBP"]) {
      expect(validateIconSourceFile(fakeFile(name, "", 1024))).toEqual({ ok: true })
    }
  })

  it("rejects empty file.type when filename has an unsupported or missing extension", () => {
    for (const name of ["anim.gif", "photo.heic", "doc.pdf", "avatar"]) {
      expect(validateIconSourceFile(fakeFile(name, "", 1024)).ok).toBe(false)
    }
  })

  it("rejects oversized files regardless of MIME or extension", () => {
    const file = fakeFile("big.png", "image/png", MAX_ICON_SOURCE_FILE_SIZE_BYTES + 1)
    expect(validateIconSourceFile(file).ok).toBe(false)
    const emptyMime = fakeFile("big.jpg", "", MAX_ICON_SOURCE_FILE_SIZE_BYTES + 1)
    expect(validateIconSourceFile(emptyMime).ok).toBe(false)
  })

  it("rejects disallowed MIME types even when filename has an image extension", () => {
    expect(validateIconSourceFile(fakeFile("f.gif", "image/gif", 1024)).ok).toBe(false)
    expect(validateIconSourceFile(fakeFile("spoof.png", "image/gif", 1024)).ok).toBe(false)
  })
})

describe("deriveCroppedFileName", () => {
  it("strips various extensions and appends exactly one .webp", () => {
    expect(deriveCroppedFileName("photo.png")).toBe("photo.webp")
    expect(deriveCroppedFileName("photo.jpeg")).toBe("photo.webp")
    expect(deriveCroppedFileName("my.photo.jpg")).toBe("my.photo.webp")
  })

  it("appends .webp when there is no extension", () => {
    expect(deriveCroppedFileName("photo")).toBe("photo.webp")
  })
})

describe("buildCroppedIconFile", () => {
  it("resulting File.type is always image/webp, name ends in .webp", () => {
    const blob = new Blob(["x"], { type: "image/png" })
    const file = buildCroppedIconFile(blob, "original.png")
    expect(file.type).toBe("image/webp")
    expect(file.name.endsWith(".webp")).toBe(true)
  })
})

it("validates before acquiring an object URL and releases the exact source once", () => {
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:owned-source")
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
  try {
    expect(acquireIconCropSource(fakeFile("bad.gif", "image/gif", 1)).ok).toBe(false)
    expect(create).not.toHaveBeenCalled()
    const file = new File(["valid"], "photo.png", { type: "image/png" })
    const result = acquireIconCropSource(file)
    if (!result.ok) throw new Error("Expected source acquisition")
    expect(create).toHaveBeenCalledExactlyOnceWith(file)
    expect(result.source.fileName).toBe("photo.png")
    result.source.release(); result.source.release()
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:owned-source")
  } finally { vi.restoreAllMocks() }
})

it("encodes cropped icons as image/webp at quality 0.8", async () => {
  const toBlob = vi.fn((cb: (blob: Blob | null) => void) => cb(new Blob(["webp"], { type: "image/webp" })))
  const drawImage = vi.fn()
  const canvas = { width: 0, height: 0, getContext: () => ({ drawImage }), toBlob }
  vi.stubGlobal("document", { createElement: vi.fn(() => canvas) })
  vi.stubGlobal("Image", class {
    onload: (() => void) | null = null
    set src(_value: string) { queueMicrotask(() => this.onload?.()) }
  })
  try {
    const blob = await getCroppedIconBlob("blob:src", { x: 0, y: 0, width: 512, height: 512 }, 256)
    expect(blob).toBeInstanceOf(Blob)
    expect(canvas.width).toBe(256)
    expect(canvas.height).toBe(256)
    expect(toBlob).toHaveBeenCalledWith(expect.any(Function), "image/webp", 0.8)
  } finally {
    vi.unstubAllGlobals()
  }
})
