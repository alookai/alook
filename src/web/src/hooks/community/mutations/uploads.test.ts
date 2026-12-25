import { describe, it, expect, vi } from "vitest"
import { ApiError } from "@/lib/errors"
import {
  appendGeneratedThumbnail,
  buildAttachmentUploadFormData,
  isVideoThumbnailRejectError,
  uploadFormWithVideoThumbFallback,
  zipUploadResultsWithDimensions,
} from "@/lib/community/media/attachment-upload"
import type { UploadFileResult } from "@/lib/community/media/attachment-upload"

// The zip must happen BEFORE filtering out failed uploads (`null` results),
// or indices between `results` and the original `attachments` input array
// misalign once a failed upload is dropped.
describe("zipUploadResultsWithDimensions", () => {
  const upload = (name: string): UploadFileResult => ({
    url: `/media/${name}`,
    filename: name,
    contentType: "image/png",
    size: 100,
  })

  it("zips each successful result with its input's width/height, in order", () => {
    const attachments = [
      { file: new File(["a"], "a.png"), width: 100, height: 200 },
      { file: new File(["b"], "b.png"), width: 300, height: 400 },
    ]
    const results = [upload("a.png"), upload("b.png")]

    expect(zipUploadResultsWithDimensions(results, attachments)).toEqual([
      { ...upload("a.png"), width: 100, height: 200 },
      { ...upload("b.png"), width: 300, height: 400 },
    ])
  })

  it("drops a failed upload (null result) without misaligning the remaining zips", () => {
    const attachments = [
      { file: new File(["a"], "a.png"), width: 100, height: 200 },
      { file: new File(["b"], "b.png"), width: 300, height: 400 },
      { file: new File(["c"], "c.png"), width: 500, height: 600 },
    ]
    // Middle upload failed — results[1] is null, but results[0]/[2] must
    // still zip with attachments[0]/[2], not shift down by one.
    const results = [upload("a.png"), null, upload("c.png")]

    expect(zipUploadResultsWithDimensions(results, attachments)).toEqual([
      { ...upload("a.png"), width: 100, height: 200 },
      { ...upload("c.png"), width: 500, height: 600 },
    ])
  })

  it("carries width/height through as undefined for a non-image attachment", () => {
    const attachments = [{ file: new File(["a"], "a.txt") }]
    const results = [upload("a.txt")]

    expect(zipUploadResultsWithDimensions(results, attachments)).toEqual([
      { ...upload("a.txt"), width: undefined, height: undefined },
    ])
  })

  it("returns an empty array when there are no attachments", () => {
    expect(zipUploadResultsWithDimensions([], [])).toEqual([])
  })
})

describe("appendGeneratedThumbnail", () => {
  it("appends an in-cap JPEG", () => {
    const form = new FormData()
    const blob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" })
    expect(appendGeneratedThumbnail(form, "image/png", blob)).toBe(true)
    expect((form.get("thumbnail") as File).type).toBe("image/jpeg")
  })

  it("rejects a generated thumbnail over 256 KiB instead of silently dropping it", () => {
    const form = new FormData()
    const blob = new Blob([new Uint8Array(256 * 1024 + 1)], { type: "image/jpeg" })
    expect(() => appendGeneratedThumbnail(form, "image/png", blob)).toThrow("256 KiB")
    expect(form.has("thumbnail")).toBe(false)
  })

  it("rejects a non-JPEG generated thumbnail", () => {
    const form = new FormData()
    const blob = new Blob([new Uint8Array(1)], { type: "image/png" })
    expect(() => appendGeneratedThumbnail(form, "image/png", blob)).toThrow("image/jpeg")
    expect(form.has("thumbnail")).toBe(false)
  })

  it.each(["image/avif", "image/bmp"])(
    "degrades a browser-decodable %s original to original-only",
    (contentType) => {
      const form = new FormData()
      const blob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" })
      expect(appendGeneratedThumbnail(form, contentType, blob)).toBe(false)
      expect(form.has("thumbnail")).toBe(false)
    },
  )

  it.each([
    ["channel", { channelId: "channel_1" }],
    ["DM", { dmId: "dm_1" }],
  ])("builds %s retry multipart with the generated thumbnail", (_label, _target) => {
    const file = new File(["original"], "photo.png", { type: "image/png" })
    const thumbnailBlob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" })
    const form = buildAttachmentUploadFormData({ file, thumbnailBlob, width: 640, height: 480 })

    expect(form.get("file")).toBe(file)
    expect(form.get("thumbnail")).toEqual(expect.objectContaining({ type: "image/jpeg", size: 4 }))
    expect(form.get("width")).toBe("640")
    expect(form.get("height")).toBe("480")
    expect(form.get("displayMode")).toBeNull()
  })

  it("appends displayMode='sticker' when provided for built-in sticker uploads", () => {
    const file = new File(["GIF89a"], "alook-cooking.gif", { type: "image/gif" })
    const form = buildAttachmentUploadFormData({ file, width: 320, height: 320, displayMode: "sticker" })
    expect(form.get("file")).toBe(file)
    expect(form.get("width")).toBe("320")
    expect(form.get("height")).toBe("320")
    expect(form.get("displayMode")).toBe("sticker")
  })

  it("appends a JPEG thumbnail for video uploads even when contentType is application/octet-stream", () => {
    const form = new FormData()
    const blob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" })
    expect(appendGeneratedThumbnail(form, "application/octet-stream", blob, "clip.mp4")).toBe(true)
    expect((form.get("thumbnail") as File).type).toBe("image/jpeg")
  })
})

describe("rolling-upgrade video thumbnail 400 fallback", () => {
  const thumb = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" })

  it("identifies HTTP 400 thumbnail rejection for video uploads only", () => {
    const video = new File(["v"], "clip.mp4", { type: "application/octet-stream" })
    const image = new File(["i"], "photo.png", { type: "image/png" })
    const rejectErr = new ApiError("thumbnail requires a supported raster image", 400)
    expect(isVideoThumbnailRejectError(rejectErr, video, thumb)).toBe(true)
    expect(isVideoThumbnailRejectError(rejectErr, video, undefined)).toBe(false)
    expect(isVideoThumbnailRejectError(rejectErr, image, thumb)).toBe(false)
    expect(isVideoThumbnailRejectError(new ApiError("invalid channel", 400), video, thumb)).toBe(false)
    expect(isVideoThumbnailRejectError(new ApiError("thumbnail failed", 500), video, thumb)).toBe(false)
  })

  it("retries ONCE without thumbnail when an older API rejects video thumbnail with 400", async () => {
    const video = new File(["v"], "clip.mp4", { type: "application/octet-stream" })
    const seenHasThumb: boolean[] = []
    const send = vi.fn(async (body: FormData) => {
      seenHasThumb.push(body.has("thumbnail"))
      if (seenHasThumb.length === 1) throw new ApiError("thumbnail requires a supported raster image", 400)
      return { id: "att-1", width: body.get("width"), height: body.get("height") }
    })

    const res = await uploadFormWithVideoThumbFallback(
      { file: video, thumbnailBlob: thumb, width: 1280, height: 720 },
      send,
    )
    expect(res).toEqual({ id: "att-1", width: "1280", height: "720" })
    expect(seenHasThumb).toEqual([true, false])
    expect(send).toHaveBeenCalledTimes(2)
  })

  it("does not swallow non-thumbnail 400 errors or image 400 errors", async () => {
    const video = new File(["v"], "clip.mp4", { type: "video/mp4" })
    const sendVideo = vi.fn().mockRejectedValue(new ApiError("file too large", 400))
    await expect(uploadFormWithVideoThumbFallback({ file: video, thumbnailBlob: thumb }, sendVideo)).rejects.toThrow("file too large")
    expect(sendVideo).toHaveBeenCalledOnce()

    const photo = new File(["p"], "photo.png", { type: "image/png" })
    const sendPhoto = vi.fn().mockRejectedValue(new ApiError("thumbnail requires a supported raster image", 400))
    await expect(uploadFormWithVideoThumbFallback({ file: photo, thumbnailBlob: thumb }, sendPhoto)).rejects.toThrow("thumbnail")
    expect(sendPhoto).toHaveBeenCalledOnce()
  })
})
