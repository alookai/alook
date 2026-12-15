import {
  ALLOWED_MEME_MIME_TYPES,
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
  MAX_MEME_SIZE_BYTES,
  MAX_MEME_TAG_LENGTH,
  MAX_USER_MEMES,
  type CommunityMemeCreateResponse,
  type CommunityMemeDeleteResponse,
  type CommunityMemeResource,
  type CommunityMemesListResponse,
} from "@alook/shared"

export {
  MAX_MEME_SIZE_BYTES,
  MAX_MEME_TAG_LENGTH,
  MAX_USER_MEMES,
  type CommunityMemeResource,
}

export const MAX_MEME_THUMBNAIL_BYTES = MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES

// Frontend-only media, display, and CacheStorage constants.
export const MEME_MAX_DIMENSION = 512
export const MEME_STICKER_MAX_DISPLAY_PX = 160
export const MEME_CACHE_NAME = "alook-memes-v1"
export const MEME_CACHE_MAX_ENTRIES = 120
export const MEME_ALLOWED_MIME_TYPES = new Set<string>(ALLOWED_MEME_MIME_TYPES)

export type MemesListResponse = CommunityMemesListResponse
export type MemeMutationResponse = CommunityMemeCreateResponse
export type DeleteMemeResponse = CommunityMemeDeleteResponse

export type UploadMemeInput = {
  file: File
  thumbnailBlob?: Blob
  width?: number
  height?: number
  tag?: string
}

export function normalizeMemeTag(raw: string | null | undefined): string {
  return raw ? raw.trim().replace(/\s+/g, " ").slice(0, MAX_MEME_TAG_LENGTH) : ""
}

export function isAnimatedMeme(
  item: { contentType?: string | null; url?: string | null; thumbnailUrl?: string | null },
): boolean {
  const mime = item.contentType?.toLowerCase() ?? ""
  return mime === "image/gif" || (mime === "image/webp" && Boolean(item.thumbnailUrl && item.thumbnailUrl !== item.url))
}

export function memeFileName(meme: Pick<CommunityMemeResource, "tag" | "contentType">): string {
  const ext = meme.contentType === "image/gif"
    ? "gif"
    : meme.contentType === "image/png"
      ? "png"
      : meme.contentType === "image/jpeg"
        ? "jpg"
        : "webp"
  const stem = meme.tag ? meme.tag.replace(/[^a-z0-9_-]+/gi, "-") : "sticker"
  return `${stem}.${ext}`
}
