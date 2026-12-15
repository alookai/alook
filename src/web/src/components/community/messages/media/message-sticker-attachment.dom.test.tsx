import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { toast } from "sonner"
import { ApiError } from "@/lib/errors"
import { clearMemeCache } from "@/lib/community/memes/meme-cache"
import type { Attachment } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { stickerImageFrameStyle } from "./attachment-layout"
import { ImageLightbox } from "./image-lightbox"
import { MessageImageAttachment } from "./message-image-attachment"
import { groupVisibleAttachments } from "./message-image-stack-layout"

const mocks = vi.hoisted(() => ({
  collectUserMeme: vi.fn(),
  hoverCapable: true,
  reducedMotion: false,
}))

vi.mock("@/lib/community/memes/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community/memes/api")>()
  return {
    ...actual,
    collectUserMeme: (...args: unknown[]) => mocks.collectUserMeme(...args),
  }
})

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => mocks.hoverCapable,
}))

vi.mock("@/hooks/use-reduced-motion", () => ({
  useReducedMotion: () => mocks.reducedMotion,
}))

const stickerAttachment: Extract<Attachment, { kind: "image" }> = {
  id: "att_sticker_1",
  kind: "image",
  name: "alook-cooking.gif",
  url: "https://cdn.alook.test/alook-cooking.gif",
  thumbnailUrl: "https://cdn.alook.test/alook-cooking-first.webp",
  contentType: "image/gif",
  width: 320,
  height: 320,
  displayMode: "sticker",
}

beforeEach(async () => {
  mocks.hoverCapable = true
  mocks.reducedMotion = false
  mocks.collectUserMeme.mockReset().mockResolvedValue({
    meme: {
      id: "meme_saved_1",
      attachmentId: "att_copy_1",
      sourceHash: "hash_copy_1",
      tag: "",
      contentType: "image/gif",
      size: 64_000,
      width: 320,
      height: 320,
      url: "https://cdn.alook.test/alook-cooking.gif",
      thumbnailUrl: "https://cdn.alook.test/alook-cooking-first.webp",
      displayMode: "sticker",
      lastUsedAt: null,
      createdAt: 1765792800000,
    },
    deduped: false,
  })
  vi.stubGlobal("caches", undefined)
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })))
  await clearMemeCache()
})

afterEach(async () => {
  await clearMemeCache()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("Frameless sticker attachments and 1-click Save", () => {
  it("computes 0-CLS sticker frame sizes capped at <= 160px without upscaling", () => {
    expect(stickerImageFrameStyle(320, 320)).toEqual({ width: "160px", maxWidth: "100%", aspectRatio: "320/320" })
    expect(stickerImageFrameStyle(320, 160)).toEqual({ width: "160px", maxWidth: "100%", aspectRatio: "320/160" })
    expect(stickerImageFrameStyle(160, 320)).toEqual({ width: "80px", maxWidth: "100%", aspectRatio: "160/320" })
    expect(stickerImageFrameStyle(96, 96)).toEqual({ width: "96px", maxWidth: "100%", aspectRatio: "96/96" })
  })

  it("never folds displayMode=sticker attachments into multi-image stacks", () => {
    const groups = groupVisibleAttachments([
      { attachment: stickerAttachment, index: 0 },
      { attachment: stickerAttachment, index: 1 },
      { attachment: stickerAttachment, index: 2 },
    ])
    expect(groups).toHaveLength(3)
    expect(groups.every((group) => group.kind === "single")).toBe(true)
  })

  it("renders a single sticker frameless on transparent background with max edge <= 160px and desktop hover Save pill", async () => {
    const view = renderCommunity(
      createElement(MessageImageAttachment, {
        attachment: stickerAttachment,
        testId: "sticker-img",
      }),
    )

    const img = view.getByTestId("sticker-img")
    expect(img.getAttribute("data-attachment-display-mode")).toBe("sticker")
    expect(img.getAttribute("src")).toBe("https://cdn.alook.test/alook-cooking.gif")

    const frame = view.container.querySelector<HTMLElement>("[data-remote-image-frame]")!
    expect(frame.className).toContain("bg-transparent")
    expect(frame.className).toContain("border-0")
    expect(frame.style.width).toBe("160px")
    expect(frame.style.maxWidth).toBe("100%")
    expect(frame.style.aspectRatio.replace(/\s+/g, "")).toBe("320/320")

    const saveBtn = view.getByTestId(tid.attachmentSaveMeme)
    expect(saveBtn).toHaveTextContent("Save")
    expect(saveBtn.getAttribute("data-saved")).toBe("false")

    fireEvent.click(saveBtn)
    await waitFor(() => expect(mocks.collectUserMeme).toHaveBeenCalledWith({ sourceAttachmentId: "att_sticker_1" }))
    await waitFor(() => expect(saveBtn.getAttribute("data-saved")).toBe("true"))
    expect(saveBtn).toHaveTextContent("Saved")
  })

  it("pauses animated sticker on thumbnailUrl under prefers-reduced-motion and plays on click", () => {
    mocks.reducedMotion = true
    const view = renderCommunity(
      createElement(MessageImageAttachment, {
        attachment: stickerAttachment,
        testId: "sticker-reduced",
      }),
    )

    const img = view.getByTestId("sticker-reduced")
    expect(img.getAttribute("src")).toBe("https://cdn.alook.test/alook-cooking-first.webp")
    expect(view.container.querySelector('[data-slot="sticker-paused-badge"]')).not.toBeNull()

    const playTrigger = view.getByRole("button", { name: "Play alook-cooking.gif" })
    fireEvent.click(playTrigger)
    expect(view.getByTestId("sticker-reduced").getAttribute("src")).toBe("https://cdn.alook.test/alook-cooking.gif")
  })

  it("hides the hover Save pill on touch-only mobile devices (zero occlusion at rest)", () => {
    mocks.hoverCapable = false
    const view = renderCommunity(
      createElement(MessageImageAttachment, {
        attachment: stickerAttachment,
        testId: "sticker-mobile",
      }),
    )

    expect(view.queryByTestId(tid.attachmentSaveMeme)).toBeNull()
  })

  it("exposes 1-click Save to Memes in ImageLightbox toolbar for mobile and desktop", async () => {
    const view = renderCommunity(
      createElement(ImageLightbox, {
        image: {
          attachmentId: "att_photo_42",
          originalUrl: "https://cdn.alook.test/photo.webp",
          name: "photo.webp",
          width: 400,
          height: 400,
        },
        onClose: vi.fn(),
      }),
    )

    const lightboxSave = view.getByTestId(tid.lightboxSaveMeme)
    expect(lightboxSave.getAttribute("data-saved")).toBe("false")
    fireEvent.click(lightboxSave)

    await waitFor(() => expect(mocks.collectUserMeme).toHaveBeenCalledWith({ sourceAttachmentId: "att_photo_42" }))
    await waitFor(() => expect(lightboxSave.getAttribute("data-saved")).toBe("true"))
  })

  it("handles deduped: true gracefully and shows clear errors on 409 limit / 413 size", async () => {
    const toastSpy = vi.spyOn(toast, "error").mockImplementation(() => "")
    mocks.collectUserMeme.mockRejectedValueOnce(new ApiError("meme limit reached (max 200)", 409))
    const view = renderCommunity(
      createElement(MessageImageAttachment, {
        attachment: stickerAttachment,
        testId: "sticker-409",
      }),
    )

    const saveBtn = view.getByTestId(tid.attachmentSaveMeme)
    fireEvent.click(saveBtn)
    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(expect.stringMatching(/max 200/i)))
    expect(saveBtn.getAttribute("data-saved")).toBe("false")

    mocks.collectUserMeme.mockRejectedValueOnce(new ApiError("too large", 413))
    fireEvent.click(saveBtn)
    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(expect.stringMatching(/2 MB or smaller/i)))

    mocks.collectUserMeme.mockResolvedValueOnce({
      meme: {
        id: "meme_existing",
        attachmentId: "att_sticker_1",
        sourceHash: "hash_existing",
        tag: "cooking",
        contentType: "image/gif",
        size: 64_000,
        width: 320,
        height: 320,
        url: "https://cdn.alook.test/alook-cooking.gif",
        thumbnailUrl: "https://cdn.alook.test/alook-cooking-first.webp",
        displayMode: "sticker",
        lastUsedAt: null,
        createdAt: 1765792800000,
      },
      deduped: true,
    })
    fireEvent.click(saveBtn)
    await waitFor(() => expect(saveBtn.getAttribute("data-saved")).toBe("true"))
  })

  it("omits the hover Save pill on tiny regular image thumbnails so clicks to open the lightbox are never intercepted", () => {
    const tinyPhoto: Extract<Attachment, { kind: "image" }> = {
      id: "att_tiny_1",
      kind: "image",
      name: "inbox-lightbox-test.png",
      url: "https://cdn.alook.test/tiny.png",
      contentType: "image/png",
      width: 64,
      height: 64,
    }
    const largePhoto: Extract<Attachment, { kind: "image" }> = {
      ...tinyPhoto,
      id: "att_large_1",
      width: 320,
      height: 240,
    }

    const tinyView = renderCommunity(
      createElement(MessageImageAttachment, { attachment: tinyPhoto, testId: "tiny-photo" }),
    )
    expect(tinyView.queryByTestId(tid.attachmentSaveMeme)).toBeNull()
    tinyView.unmount()

    const largeView = renderCommunity(
      createElement(MessageImageAttachment, { attachment: largePhoto, testId: "large-photo" }),
    )
    expect(largeView.getByTestId(tid.attachmentSaveMeme)).toBeTruthy()
  })
})
