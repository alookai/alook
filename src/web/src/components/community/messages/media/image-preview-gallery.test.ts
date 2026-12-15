import { describe, expect, it } from "vitest"
import { withImageGallery } from "./image-preview-gallery"

describe("image preview gallery", () => {
  const messages = [{ id: "first", attachments: [
    { kind: "image" as const, url: "/same", name: "one" },
    { kind: "file" as const, url: "/file", name: "file", size: "1 KB" },
    { kind: "image" as const, url: "/two", name: "two" },
  ] }, { id: "second", attachments: [{ kind: "image" as const, url: "/same", name: "three" }] }]
  it("keeps message and attachment order and repeated images distinct", () => {
    const selected = withImageGallery({ key: "second:0", originalUrl: "/same", name: "three" }, messages)
    expect(selected.key).toBe("second:0")
    expect(selected.images?.map(item => item.key)).toEqual(["first:0", "first:2", "second:0"])
    expect(selected.images?.map(item => item.name)).toEqual(["one", "two", "three"])
  })
  it("preserves the original preview when outside the supplied conversation", () => {
    const selected = { key: "other:0", originalUrl: "/same", name: "other" }
    expect(withImageGallery(selected, messages)).toBe(selected)
    expect(withImageGallery(selected, [])).toBe(selected)
  })
  it("excludes displayMode='sticker' attachments from the lightbox gallery", () => {
    const mixed = [{ id: "m1", attachments: [
      { kind: "image" as const, url: "/photo-1", name: "photo-1" },
      { kind: "image" as const, url: "/sticker-1", name: "sticker-1", displayMode: "sticker" as const },
      { kind: "image" as const, url: "/photo-2", name: "photo-2" },
    ] }]
    const selected = withImageGallery({ key: "m1:0", originalUrl: "/photo-1", name: "photo-1" }, mixed)
    expect(selected.images?.map(item => item.name)).toEqual(["photo-1", "photo-2"])
  })
})
