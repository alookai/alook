import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { toast } from "sonner"
import { ApiError } from "@/lib/errors"
import type { Attachment } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { MemesPopoverContent } from "../composer/memes-popover-content"
import { stickerImageFrameStyle } from "./attachment-layout"
import { ImageLightbox } from "./image-lightbox"
import { MessageImageAttachment } from "./message-image-attachment"
import { groupVisibleAttachments } from "./message-image-stack-layout"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  hoverCapable: true,
  reducedMotion: false,
}))

vi.mock("@/lib/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/client")>()
  return { ...actual, apiFetch: (...args: unknown[]) => mocks.apiFetch(...args) }
})

vi.mock("@/hooks/use-hover-capable", () => ({ useHoverCapable: () => mocks.hoverCapable }))
vi.mock("@/hooks/use-reduced-motion", () => ({ useReducedMotion: () => mocks.reducedMotion }))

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

const collectedMeme = {
  id: "meme_saved_1",
  attachmentId: "att_copy_1",
  sourceHash: "hash_copy_1",
  contentType: "image/gif",
  size: 64_000,
  width: 320,
  height: 320,
  url: "https://cdn.alook.test/alook-cooking.gif",
  thumbnailUrl: "https://cdn.alook.test/alook-cooking-first.webp",
  displayMode: "sticker" as const,
  lastUsedAt: null,
  createdAt: 1765792800000,
}

beforeEach(() => {
  mocks.hoverCapable = true
  mocks.reducedMotion = false
  mocks.apiFetch.mockReset().mockImplementation(async (path: string, opts?: { method?: string }) => {
    const method = opts?.method ?? "GET"
    if (path === "/api/community/memes" && method === "GET") return { memes: [collectedMeme] }
    if (path.startsWith("/api/community/memes/") && method === "DELETE") return { deleted: true, id: path.split("/").pop()! }
    return { meme: collectedMeme, deduped: false }
  })
})

afterEach(() => {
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

  it("renders a single sticker frameless on transparent background with max edge <= 160px, saves on click, and resets saved state on delete", async () => {
    const view = renderCommunity(
      createElement("div", null,
        createElement(MessageImageAttachment, { attachment: stickerAttachment, testId: "sticker-img" }),
        createElement(MemesPopoverContent, { onSelectMeme: vi.fn(), onClose: vi.fn() }),
      ),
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
    expect(saveBtn).toHaveClass("bg-background", "hover:bg-muted")
    expect(saveBtn).not.toHaveClass("bg-background/95")
    expect(saveBtn).not.toHaveClass("hover:bg-accent")

    fireEvent.click(saveBtn)
    await waitFor(() =>
      expect(mocks.apiFetch).toHaveBeenCalledWith("/api/community/memes", {
        method: "POST",
        body: JSON.stringify({ sourceAttachmentId: "att_sticker_1" }),
      }),
    )
    await waitFor(() => expect(saveBtn.getAttribute("data-saved")).toBe("true"))
    expect(saveBtn).toHaveTextContent("Saved")

    // Deleting the collected meme clears its session-collected state so the attachment can be saved again (#371#56).
    await waitFor(() => expect(screen.getByRole("button", { name: "Remove meme" })).toBeTruthy())
    fireEvent.click(screen.getByRole("button", { name: "Remove meme" }))
    await waitFor(() => expect(saveBtn.getAttribute("data-saved")).toBe("false"))
  })

  it("auto-plays animated stickers and regular image/gif attachments and never opens lightbox on sticker click", () => {
    const onOpen = vi.fn()
    const regularGif: Extract<Attachment, { kind: "image" }> = {
      id: "att_gif_2",
      kind: "image",
      name: "party.gif",
      url: "https://cdn.alook.test/party.gif",
      thumbnailUrl: "https://cdn.alook.test/party-thumb.webp",
      contentType: "image/gif",
      width: 320,
      height: 240,
    }
    const view = renderCommunity(
      createElement("div", null,
        createElement(MessageImageAttachment, { attachment: stickerAttachment, onOpen, testId: "sticker-auto" }),
        createElement(MessageImageAttachment, { attachment: regularGif, onOpen, testId: "gif-auto" }),
      ),
    )

    expect(view.getByTestId("sticker-auto").getAttribute("src")).toBe("https://cdn.alook.test/alook-cooking.gif")
    expect(view.container.querySelector('[data-slot="sticker-paused-badge"]')).toBeNull()
    expect(view.getByTestId("sticker-auto").closest("button")).toBeNull()
    fireEvent.click(view.getByTestId("sticker-auto"))
    expect(onOpen).not.toHaveBeenCalled()

    expect(view.getByTestId("gif-auto").getAttribute("src")).toBe("https://cdn.alook.test/party.gif")
  })

  it("renders static JPEG stickers via thumbnailUrl while keeping PNG (alpha-safe), GIF, and animated WebP stickers on full url", () => {
    const staticPngSticker: Extract<Attachment, { kind: "image" }> = {
      id: "att_static_png",
      kind: "image",
      name: "bruce-raw-face-v6.png",
      url: "https://cdn.alook.test/bruce-raw-face-v6.png",
      thumbnailUrl: "https://cdn.alook.test/bruce-raw-face-v6-thumb.jpg",
      contentType: "image/png",
      width: 1024,
      height: 1024,
      displayMode: "sticker",
    }
    const staticJpegSticker: Extract<Attachment, { kind: "image" }> = {
      id: "att_static_jpg",
      kind: "image",
      name: "photo-sticker.jpg",
      url: "https://cdn.alook.test/photo-sticker.jpg",
      thumbnailUrl: "https://cdn.alook.test/photo-sticker-thumb.jpg",
      contentType: "image/jpeg",
      width: 800,
      height: 800,
      displayMode: "sticker",
    }
    const staticJpegNoThumb: Extract<Attachment, { kind: "image" }> = {
      id: "att_static_jpg_small",
      kind: "image",
      name: "small.jpg",
      url: "https://cdn.alook.test/small.jpg",
      contentType: "image/jpeg",
      width: 128,
      height: 128,
      displayMode: "sticker",
    }
    const animatedWebpSticker: Extract<Attachment, { kind: "image" }> = {
      id: "att_anim_webp",
      kind: "image",
      name: "dance.webp",
      url: "https://cdn.alook.test/dance.webp",
      thumbnailUrl: "https://cdn.alook.test/dance-frame0.webp",
      contentType: "image/webp",
      width: 320,
      height: 320,
      displayMode: "sticker",
    }

    const view = renderCommunity(
      createElement("div", null,
        createElement(MessageImageAttachment, { attachment: staticPngSticker, testId: "static-png-sticker" }),
        createElement(MessageImageAttachment, { attachment: staticJpegSticker, testId: "static-jpg-sticker" }),
        createElement(MessageImageAttachment, { attachment: staticJpegNoThumb, testId: "static-jpg-no-thumb" }),
        createElement(MessageImageAttachment, { attachment: animatedWebpSticker, testId: "anim-webp-sticker" }),
        createElement(MessageImageAttachment, { attachment: stickerAttachment, testId: "anim-gif-sticker" }),
      ),
    )

    expect(view.getByTestId("static-jpg-sticker").getAttribute("src")).toBe("https://cdn.alook.test/photo-sticker-thumb.jpg")
    expect(view.getByTestId("static-jpg-no-thumb").getAttribute("src")).toBe("https://cdn.alook.test/small.jpg")
    expect(view.getByTestId("static-png-sticker").getAttribute("src")).toBe("https://cdn.alook.test/bruce-raw-face-v6.png")
    expect(view.getByTestId("anim-webp-sticker").getAttribute("src")).toBe("https://cdn.alook.test/dance.webp")
    expect(view.getByTestId("anim-gif-sticker").getAttribute("src")).toBe("https://cdn.alook.test/alook-cooking.gif")
  })

  it("shows only Save to Memes in sticker context menu (no Open or Download)", async () => {
    const view = renderCommunity(
      createElement(MessageImageAttachment, { attachment: stickerAttachment, onOpen: vi.fn(), testId: "sticker-menu" }),
    )

    fireEvent.contextMenu(view.getByTestId("sticker-menu"), { button: 2 })
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Save to Memes" })).toBeTruthy())
    expect(screen.queryByRole("menuitem", { name: "Open" })).toBeNull()
    expect(screen.queryByRole("menuitem", { name: "Download" })).toBeNull()
  })

  it("hides the hover Save pill on touch-only mobile devices, blocks iOS image drag on stickers, and opens Save to Memes on touch long-press", async () => {
    mocks.hoverCapable = false
    const view = renderCommunity(
      createElement(MessageImageAttachment, { attachment: stickerAttachment, testId: "sticker-mobile" }),
    )
    expect(view.queryByTestId(tid.attachmentSaveMeme)).toBeNull()

    const img = view.getByTestId("sticker-mobile")
    expect(img.getAttribute("draggable")).toBe("false")
    expect(img.className).toContain("pointer-events-none")
    expect(img.className).toContain("select-none")
    expect(img.className).toContain("[-webkit-user-drag:none]")
    expect(img.className).toContain("[-webkit-touch-callout:none]")

    const frame = view.container.querySelector<HTMLElement>("[data-remote-image-frame]")!
    fireEvent.pointerDown(frame, { pointerType: "touch" })
    fireEvent.touchStart(frame, { touches: [{ clientX: 40, clientY: 40 }] })
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Save to Memes" })).toBeTruthy(), { timeout: 1500 })
    fireEvent.touchEnd(frame, { touches: [] })
  })

  it("exposes 1-click Save to Memes in ImageLightbox toolbar for mobile and desktop", async () => {
    const view = renderCommunity(
      createElement(ImageLightbox, {
        image: { attachmentId: "att_photo_42", originalUrl: "https://cdn.alook.test/photo.webp", name: "photo.webp", width: 400, height: 400 },
        onClose: vi.fn(),
      }),
    )

    const lightboxSave = view.getByTestId(tid.lightboxSaveMeme)
    expect(lightboxSave.getAttribute("data-saved")).toBe("false")
    fireEvent.click(lightboxSave)

    await waitFor(() =>
      expect(mocks.apiFetch).toHaveBeenCalledWith("/api/community/memes", {
        method: "POST",
        body: JSON.stringify({ sourceAttachmentId: "att_photo_42" }),
      }),
    )
    await waitFor(() => expect(lightboxSave.getAttribute("data-saved")).toBe("true"))
  })

  it("handles deduped: true gracefully and shows clear errors on 409 limit / 413 size", async () => {
    const toastSpy = vi.spyOn(toast, "error").mockImplementation(() => "")
    mocks.apiFetch.mockRejectedValueOnce(new ApiError("meme limit reached (max 200)", 409))
    const view = renderCommunity(
      createElement(MessageImageAttachment, { attachment: stickerAttachment, testId: "sticker-409" }),
    )

    const saveBtn = view.getByTestId(tid.attachmentSaveMeme)
    fireEvent.click(saveBtn)
    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(expect.stringMatching(/max 200/i)))
    expect(saveBtn.getAttribute("data-saved")).toBe("false")

    mocks.apiFetch.mockRejectedValueOnce(new ApiError("too large", 413))
    fireEvent.click(saveBtn)
    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(expect.stringMatching(/2 MB or smaller/i)))

    mocks.apiFetch.mockResolvedValueOnce({ meme: { ...collectedMeme, id: "meme_existing", attachmentId: "att_sticker_1" }, deduped: true })
    fireEvent.click(saveBtn)
    await waitFor(() => expect(saveBtn.getAttribute("data-saved")).toBe("true"))
  })

  it("omits the hover Save pill on regular images of any size while keeping Save to Memes in the context menu", async () => {
    const regularPhoto: Extract<Attachment, { kind: "image" }> = {
      id: "att_large_1", kind: "image", name: "screenshot.png",
      url: "https://cdn.alook.test/large.png", contentType: "image/png", width: 320, height: 240,
    }
    const view = renderCommunity(createElement(MessageImageAttachment, { attachment: regularPhoto, onOpen: vi.fn(), testId: "large-photo" }))
    expect(view.queryByTestId(tid.attachmentSaveMeme)).toBeNull()
    fireEvent.contextMenu(view.getByTestId("large-photo"), { button: 2 })
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Save to Memes" })).toBeTruthy())
    expect(screen.getByRole("menuitem", { name: "Open" })).toBeTruthy()
  })

  it("does not seed a truncated memes list cache when saving before the Memes popover has ever fetched", async () => {
    const olderMeme = { ...collectedMeme, id: "meme_older", attachmentId: "att_older", sourceHash: "hash_older" }
    mocks.apiFetch.mockImplementation(async (path: string, opts?: { method?: string }) => {
      if (path === "/api/community/memes" && (opts?.method ?? "GET") === "GET") return { memes: [collectedMeme, olderMeme] }
      return { meme: collectedMeme, deduped: false }
    })

    const view = renderCommunity(createElement(MessageImageAttachment, { attachment: stickerAttachment, testId: "cold-save-sticker" }))
    const saveBtn = view.getByTestId(tid.attachmentSaveMeme)
    fireEvent.click(saveBtn)
    await waitFor(() => expect(saveBtn.getAttribute("data-saved")).toBe("true"))

    view.rerender(
      createElement("div", null,
        createElement(MessageImageAttachment, { attachment: stickerAttachment, testId: "cold-save-sticker" }),
        createElement(MemesPopoverContent, { onSelectMeme: vi.fn(), onClose: vi.fn() }),
      ),
    )
    await waitFor(() => expect(view.getByTestId(tid.memeTile("meme_older"))).toBeVisible())
    expect(mocks.apiFetch).toHaveBeenCalledWith(
  "/api/community/memes",
  expect.objectContaining({ signal: expect.any(AbortSignal) }),
)
  })

  it("never offers Save pill, Save context menu, or Lightbox Save button for sent built-in Alook memes", async () => {
    const builtinAttachment: Extract<Attachment, { kind: "image" }> = {
      id: "att_builtin_sent_1",
      kind: "image",
      name: "alook-cooking.webp",
      url: "/api/community/memes/builtin/alook-cooking?v=2",
      contentType: "image/webp",
      width: 320,
      height: 320,
      displayMode: "sticker",
    }

    const view = renderCommunity(
      createElement("div", null,
        createElement(MessageImageAttachment, { attachment: builtinAttachment, testId: "builtin-sticker-img" }),
        createElement(ImageLightbox, {
          image: {
            attachmentId: builtinAttachment.id,
            originalUrl: builtinAttachment.url,
            name: builtinAttachment.name,
            width: 320,
            height: 320,
          },
          onClose: vi.fn(),
        }),
      ),
    )

    expect(view.queryByTestId(tid.attachmentSaveMeme)).toBeNull()
    expect(view.queryByTestId(tid.lightboxSaveMeme)).toBeNull()

    fireEvent.contextMenu(view.getByTestId("builtin-sticker-img"), { button: 2 })
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Download" })).toBeTruthy())
    expect(screen.queryByRole("menuitem", { name: /Save.*Memes/i })).toBeNull()
    expect(screen.queryByRole("menuitem", { name: "Open" })).toBeNull()

    // Legacy non-canonical URL whose bytes match a built-in meme on server still settles cleanly without throwing
    mocks.apiFetch.mockResolvedValueOnce({ meme: null, deduped: true, builtin: true, builtinSlug: "alook-cooking" })
    const legacyBuiltinView = renderCommunity(
      createElement(MessageImageAttachment, { attachment: stickerAttachment, testId: "legacy-builtin-sticker" }),
    )
    const legacySave = legacyBuiltinView.getByTestId(tid.attachmentSaveMeme)
    fireEvent.click(legacySave)
    await waitFor(() => expect(legacySave.getAttribute("data-saved")).toBe("true"))
  })
})
