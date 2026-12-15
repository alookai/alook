import { apiFetch, type ApiRequestOptions } from "@/lib/api/client"
import { ApiError } from "@/lib/errors"
import {
  MAX_MEME_THUMBNAIL_BYTES,
  MAX_USER_MEMES,
  normalizeMemeTag,
  type CommunityMemeResource,
  type DeleteMemeResponse,
  type MemeMutationResponse,
  type MemesListResponse,
  type UploadMemeInput,
} from "./types"

const MEMES_BASE_PATH = "/api/community/memes"

export function fetchUserMemes(options?: ApiRequestOptions): Promise<MemesListResponse> {
  return apiFetch<MemesListResponse>(MEMES_BASE_PATH, { ...options, method: "GET" })
}

export function collectUserMeme(
  input: { sourceAttachmentId: string; tag?: string },
  options?: ApiRequestOptions,
): Promise<MemeMutationResponse> {
  const tag = normalizeMemeTag(input.tag)
  return apiFetch<MemeMutationResponse>(MEMES_BASE_PATH, {
    ...options,
    method: "POST",
    body: JSON.stringify({ sourceAttachmentId: input.sourceAttachmentId, ...(tag ? { tag } : {}) }),
  })
}

export function uploadUserMeme(
  input: UploadMemeInput,
  options?: ApiRequestOptions,
): Promise<MemeMutationResponse> {
  const formData = new FormData()
  formData.append("file", input.file)
  if (input.thumbnailBlob && input.thumbnailBlob.size <= MAX_MEME_THUMBNAIL_BYTES) {
    const ext = input.thumbnailBlob.type === "image/png" ? "png" : "webp"
    formData.append("thumbnail", input.thumbnailBlob, `thumbnail.${ext}`)
  }
  if (input.width && input.width > 0) formData.append("width", String(Math.round(input.width)))
  if (input.height && input.height > 0) formData.append("height", String(Math.round(input.height)))
  const tag = normalizeMemeTag(input.tag)
  if (tag) formData.append("tag", tag)
  return apiFetch<MemeMutationResponse>(MEMES_BASE_PATH, {
    ...options,
    method: "POST",
    body: formData,
  })
}

export function updateUserMemeTag(
  input: { id: string; tag: string },
  options?: ApiRequestOptions,
): Promise<{ meme: CommunityMemeResource }> {
  return apiFetch<{ meme: CommunityMemeResource }>(`${MEMES_BASE_PATH}/${encodeURIComponent(input.id)}`, {
    ...options,
    method: "PATCH",
    body: JSON.stringify({ tag: normalizeMemeTag(input.tag) }),
  })
}

export function deleteUserMeme(id: string, options?: ApiRequestOptions): Promise<DeleteMemeResponse> {
  return apiFetch<DeleteMemeResponse>(`${MEMES_BASE_PATH}/${encodeURIComponent(id)}`, {
    ...options,
    method: "DELETE",
  })
}

export function memeLimitOrSizeErrorMessage(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null
  if (error.status === 409) {
    return `Meme limit reached (max ${MAX_USER_MEMES}). Remove an older sticker first.`
  }
  if (error.status === 413) {
    return "Stickers must be 2 MB or smaller."
  }
  return null
}
