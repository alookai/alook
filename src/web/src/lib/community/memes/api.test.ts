import { beforeEach, describe, expect, it, vi } from "vitest"
import { ApiError } from "@/lib/errors"
import {
  collectUserMeme,
  deleteUserMeme,
  fetchUserMemes,
  memeLimitOrSizeErrorMessage,
  updateUserMemeTag,
  uploadUserMeme,
} from "./api"
import { MAX_MEME_TAG_LENGTH, MAX_MEME_THUMBNAIL_BYTES } from "./types"

const apiFetchMock = vi.hoisted(() => vi.fn())

vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

beforeEach(() => {
  apiFetchMock.mockReset().mockResolvedValue({})
})

describe("memes API client (PR #2129 contract)", () => {
  it("lists memes from GET /api/community/memes", async () => {
    await fetchUserMemes()
    expect(apiFetchMock).toHaveBeenCalledWith("/api/community/memes", { method: "GET" })
  })

  it("collects existing attachments via JSON POST /api/community/memes", async () => {
    await collectUserMeme({ sourceAttachmentId: "att_123", tag: "  cooking  " })
    expect(apiFetchMock).toHaveBeenCalledWith("/api/community/memes", {
      method: "POST",
      body: JSON.stringify({ sourceAttachmentId: "att_123", tag: "cooking" }),
    })
  })

  it("uploads stickers via multipart POST /api/community/memes and drops >256 KiB thumbnails", async () => {
    const file = new File(["webp"], "sticker.webp", { type: "image/webp" })
    const validThumb = new Blob([new Uint8Array(128)], { type: "image/webp" })
    await uploadUserMeme({ file, thumbnailBlob: validThumb, width: 320, height: 320, tag: "lgtm" })
    const [path, opts] = apiFetchMock.mock.calls[0] as [string, { method: string; body: FormData }]
    expect(path).toBe("/api/community/memes")
    expect(opts.method).toBe("POST")
    expect(opts.body.get("file")).toBe(file)
    expect(opts.body.get("thumbnail")).toBeInstanceOf(File)
    expect(opts.body.get("width")).toBe("320")
    expect(opts.body.get("height")).toBe("320")
    expect(opts.body.get("tag")).toBe("lgtm")

    apiFetchMock.mockClear()
    const oversizedThumb = new Blob([new Uint8Array(MAX_MEME_THUMBNAIL_BYTES + 1)], { type: "image/webp" })
    await uploadUserMeme({ file, thumbnailBlob: oversizedThumb })
    const [, opts2] = apiFetchMock.mock.calls[0] as [string, { body: FormData }]
    expect(opts2.body.get("thumbnail")).toBeNull()
  })

  it("updates tag via PATCH /api/community/memes/:id clamped to 64 chars and deletes via DELETE", async () => {
    const longTag = "a".repeat(MAX_MEME_TAG_LENGTH + 20)
    await updateUserMemeTag({ id: "meme_1", tag: longTag })
    expect(apiFetchMock).toHaveBeenCalledWith("/api/community/memes/meme_1", {
      method: "PATCH",
      body: JSON.stringify({ tag: "a".repeat(MAX_MEME_TAG_LENGTH) }),
    })

    await deleteUserMeme("meme_1")
    expect(apiFetchMock).toHaveBeenCalledWith("/api/community/memes/meme_1", {
      method: "DELETE",
    })
  })

  it("maps 409 max-limit and 413 payload-too-large to user-friendly messages", () => {
    expect(memeLimitOrSizeErrorMessage(new ApiError("meme limit reached (max 200)", 409))).toMatch(/max 200/i)
    expect(memeLimitOrSizeErrorMessage(new ApiError("file too large", 413))).toMatch(/2 MB or smaller/i)
    expect(memeLimitOrSizeErrorMessage(new ApiError("internal", 500))).toBeNull()
  })
})
