import { GENERIC_CONTENT_TYPES, MEDIA_EXTENSION_CONTENT_TYPES } from "../constants/community"

export const MEDIA_EDGE_PATH_PREFIX = "/media/v1/"
const MEDIA_EDGE_FILE_KEY_RE = /^attachments\/sha256\/[a-f0-9]{64}$/
const MEDIA_EDGE_THUMB_KEY_RE = /^attachment-thumbnails\/sha256\/[a-f0-9]{64}$/
const MEDIA_EDGE_PATH_RE =
  /^\/media\/v1\/c\/([A-Za-z0-9_-]{1,64})\/a\/([A-Za-z0-9_-]{1,64})\/(file|thumb)\/([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/

export type MediaEdgeTier = "dm" | "private" | "public"
export type MediaEdgeKind = "file" | "thumb"
export const MEDIA_EDGE_TIERS: Readonly<Record<MediaEdgeTier, { readonly bucketSec: number, readonly maxTtlSec: number }>> = {
  dm: { bucketSec: 15 * 60, maxTtlSec: 30 * 60 },
  private: { bucketSec: 30 * 60, maxTtlSec: 60 * 60 },
  public: { bucketSec: 3 * 60 * 60, maxTtlSec: 6 * 60 * 60 },
}
export const SAFE_THUMBNAIL_MEDIA_EDGE_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp"])
export const SAFE_INLINE_MEDIA_EDGE_TYPES: ReadonlySet<string> = new Set([
  ...SAFE_THUMBNAIL_MEDIA_EDGE_TYPES, "image/gif",
  "video/mp4", "video/webm", "video/quicktime",
  "audio/mpeg", "audio/wav", "audio/mp4", "audio/ogg",
])

export type ParsedMediaByteRange = { offset: number, length: number, end: number }
export type ParsedMediaEdgePath = {
  channelId: string, attachmentId: string, kind: MediaEdgeKind, payloadB64: string, sigB64: string
}

export const isValidMediaEdgeKey = (kind: MediaEdgeKind, r2Key: string): boolean =>
  (kind === "thumb" ? MEDIA_EDGE_THUMB_KEY_RE : MEDIA_EDGE_FILE_KEY_RE).test(r2Key)
export const normalizeMediaContentType = (contentType: string | null | undefined): string =>
  contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
export const isSafeInlineEdgeContentType = (contentType: string | null | undefined): boolean =>
  SAFE_INLINE_MEDIA_EDGE_TYPES.has(normalizeMediaContentType(contentType))

export function resolveEdgeInlineContentType(filename: string, contentType?: string | null): string | null {
  const normalized = normalizeMediaContentType(contentType)
  if (SAFE_INLINE_MEDIA_EDGE_TYPES.has(normalized)) return normalized
  if (!GENERIC_CONTENT_TYPES.has(normalized)) return null
  const basename = filename.toLowerCase().split(/[\\/]/).pop() ?? ""
  const dot = basename.lastIndexOf(".")
  const mapped = dot > -1 ? MEDIA_EXTENSION_CONTENT_TYPES[basename.slice(dot + 1)] : undefined
  return mapped && SAFE_INLINE_MEDIA_EDGE_TYPES.has(mapped) ? mapped : null
}

export function parseMediaEdgePath(pathname: string): ParsedMediaEdgePath | null {
  const m = MEDIA_EDGE_PATH_RE.exec(pathname)
  return m
    ? { channelId: m[1]!, attachmentId: m[2]!, kind: m[3] as MediaEdgeKind, payloadB64: m[4]!, sigB64: m[5]! }
    : null
}

function parseMediaEdgeParts(url: string | null | undefined): ParsedMediaEdgePath | null {
  if (!url || !url.includes(MEDIA_EDGE_PATH_PREFIX)) return null
  try {
    return parseMediaEdgePath(new URL(url, "https://alook.invalid").pathname)
  } catch {
    return null
  }
}

const apiAttachmentUrl = (p: ParsedMediaEdgePath): string => `/api/community/channels/${p.channelId}/attachments/${p.attachmentId}`

export function mediaEdgeFallbackUrl(url: string | null | undefined): string | null {
  const p = parseMediaEdgeParts(url)
  return p ? (p.kind === "thumb" ? `${apiAttachmentUrl(p)}/thumbnail` : apiAttachmentUrl(p)) : null
}

export function canonicalMediaAttachmentUrl(url: string): string {
  const p = parseMediaEdgeParts(url)
  return p ? apiAttachmentUrl(p) : url
}

const stripWeakEtag = (tag: string): string => tag.trim().replace(/^W\/\s*/, "")

export function matchesHttpIfNoneMatch(ifNoneMatch: string | null | undefined, etag: string | null | undefined): boolean {
  const header = ifNoneMatch?.trim() ?? ""
  if (!header) return false
  if (header === "*") return Boolean(etag?.trim())
  const target = etag ? stripWeakEtag(etag) : ""
  return Boolean(target) && header.split(",").some((candidate) => stripWeakEtag(candidate) === target)
}

export function matchesHttpIfRangeEtag(ifRange: string | null | undefined, etag: string | null | undefined): boolean {
  if (!ifRange) return true
  const cond = ifRange.trim()
  const tag = etag?.trim() ?? ""
  return Boolean(cond && tag && !cond.startsWith("W/") && !tag.startsWith("W/") && cond === tag)
}

export function parseMediaByteRange(value: string, size: number): ParsedMediaByteRange | null {
  if (!Number.isSafeInteger(size) || size <= 0) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(value)
  if (!m || (!m[1] && !m[2])) return null
  if (!m[1]) {
    const suffix = Number(m[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    const length = Math.min(suffix, size)
    return { offset: size - length, length, end: size - 1 }
  }
  const offset = Number(m[1])
  const reqEnd = m[2] ? Number(m[2]) : size - 1
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size || !Number.isSafeInteger(reqEnd) || reqEnd < offset) {
    return null
  }
  const end = Math.min(reqEnd, size - 1)
  return { offset, length: end - offset + 1, end }
}
