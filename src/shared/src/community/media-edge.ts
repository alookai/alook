import { Buffer } from "node:buffer"
import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import {
  GENERIC_CONTENT_TYPES, MEDIA_EXTENSION_CONTENT_TYPES, parseMediaEdgePath, type MediaEdgeKind,
} from "../constants/community"

const TOKEN_DOMAIN = "alook:media-edge:v1:"
const CACHE_NS_DOMAIN = "alook:media-edge-cache-ns:v1:"
const MIN_SECRET_LEN = 16
const MAX_PAYLOAD_B64_LEN = 512
const SIG_B64_LEN = 43
const ID_SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/
const MEDIA_EDGE_FILE_KEY_RE = /^attachments\/sha256\/[a-f0-9]{64}$/
const MEDIA_EDGE_THUMB_KEY_RE = /^attachment-thumbnails\/sha256\/[a-f0-9]{64}$/

export type MediaEdgeTier = "dm" | "private" | "public"
export type ParsedMediaByteRange = { offset: number; length: number; end: number }
const BUCKET_SEC: Readonly<Record<MediaEdgeTier, number>> = { dm: 15 * 60, private: 30 * 60, public: 3 * 60 * 60 }
export const SAFE_THUMBNAIL_MEDIA_EDGE_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp"])
const SAFE_INLINE_TYPES: ReadonlySet<string> = new Set([
  ...SAFE_THUMBNAIL_MEDIA_EDGE_TYPES, "image/gif", "video/mp4", "video/webm", "video/quicktime",
  "audio/mpeg", "audio/wav", "audio/mp4", "audio/ogg",
])

type PayloadWire = { k: string; ct: string; sz?: number; e: number }
export type SignMediaEdgeInput = {
  channelId: string; attachmentId: string; kind: MediaEdgeKind
  r2Key: string; contentType: string; size?: number | null; tier: MediaEdgeTier
}
export type VerifyMediaEdgeResult =
  | { ok: true; kind: MediaEdgeKind; r2Key: string; contentType: string; size: number | null; remainingSec: number }
  | { ok: false; status: 403; reason: "invalid" | "expired" }
const INVALID: VerifyMediaEdgeResult = { ok: false, status: 403, reason: "invalid" }

const isValidKey = (kind: MediaEdgeKind, r2Key: string): boolean =>
  (kind === "thumb" ? MEDIA_EDGE_THUMB_KEY_RE : MEDIA_EDGE_FILE_KEY_RE).test(r2Key)
export const normalizeMediaContentType = (contentType: string | null | undefined): string =>
  contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? ""

export function resolveEdgeInlineContentType(filename: string, contentType?: string | null): string | null {
  const normalized = normalizeMediaContentType(contentType)
  if (SAFE_INLINE_TYPES.has(normalized)) return normalized
  if (!GENERIC_CONTENT_TYPES.has(normalized)) return null
  const basename = filename.toLowerCase().split(/[\\/]/).pop() ?? ""
  const dot = basename.lastIndexOf(".")
  const mapped = dot > -1 ? MEDIA_EXTENSION_CONTENT_TYPES[basename.slice(dot + 1)] : undefined
  return mapped && SAFE_INLINE_TYPES.has(mapped) ? mapped : null
}

function hmacDigestB64(secret: string, channelId: string, attachmentId: string, kind: MediaEdgeKind, payloadB64: string): string {
  const key = createHash("sha256").update(`${TOKEN_DOMAIN}${secret.trim()}`).digest()
  return createHmac("sha256", key).update(`v1|${channelId}|${attachmentId}|${kind}|${payloadB64}`).digest("base64url")
}

export const mediaEdgeCacheNamespace = (secret: string): string =>
  createHash("sha256").update(`${CACHE_NS_DOMAIN}${secret.trim()}`).digest("hex").slice(0, 16)

export const computeMediaEdgeBucketExpiry = (tier: MediaEdgeTier, nowSec: number): number =>
  (Math.floor(nowSec / BUCKET_SEC[tier]) + 2) * BUCKET_SEC[tier]

export function signMediaEdgeUrl(
  input: SignMediaEdgeInput, secret: string | undefined, nowSec = Math.floor(Date.now() / 1000),
): string | null {
  if (!secret || secret.trim().length < MIN_SECRET_LEN) return null
  if (!ID_SEGMENT_RE.test(input.channelId) || !ID_SEGMENT_RE.test(input.attachmentId) || !isValidKey(input.kind, input.r2Key)) return null
  const ct = normalizeMediaContentType(input.contentType)
  if (!SAFE_INLINE_TYPES.has(ct) || (input.size != null && (!Number.isSafeInteger(input.size) || input.size < 0))) return null
  const payload: PayloadWire = {
    k: input.r2Key, ct, ...(input.size != null ? { sz: input.size } : {}), e: computeMediaEdgeBucketExpiry(input.tier, nowSec),
  }
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")
  const sigB64 = hmacDigestB64(secret, input.channelId, input.attachmentId, input.kind, payloadB64)
  return ["/media/v1", "c", input.channelId, "a", input.attachmentId, input.kind, `${payloadB64}.${sigB64}`].join("/")
}

export function verifyMediaEdgePathname(
  pathname: string, secret: string | undefined, nowSec = Math.floor(Date.now() / 1000),
): VerifyMediaEdgeResult {
  if (!secret || secret.trim().length < MIN_SECRET_LEN || !pathname.startsWith("/")) return INVALID
  const parts = parseMediaEdgePath(pathname)
  if (!parts || parts.payloadB64.length > MAX_PAYLOAD_B64_LEN || parts.sigB64.length !== SIG_B64_LEN) return INVALID
  const expectedSigB64 = hmacDigestB64(secret, parts.channelId, parts.attachmentId, parts.kind, parts.payloadB64)
  if (!timingSafeEqual(Buffer.from(parts.sigB64, "ascii"), Buffer.from(expectedSigB64, "ascii"))) return INVALID
  let p: Partial<PayloadWire>
  try {
    p = JSON.parse(Buffer.from(parts.payloadB64, "base64url").toString("utf8")) as Partial<PayloadWire>
  } catch {
    return INVALID
  }
  const validSize = p.sz === undefined || (Number.isSafeInteger(p.sz) && p.sz >= 0)
  if (
    typeof p.k !== "string" || !isValidKey(parts.kind, p.k) || typeof p.ct !== "string" || !SAFE_INLINE_TYPES.has(p.ct)
    || typeof p.e !== "number" || !Number.isSafeInteger(p.e) || p.e <= 0 || !validSize
  ) return INVALID
  if (nowSec >= p.e) return { ok: false, status: 403, reason: "expired" }
  return { ok: true, kind: parts.kind, r2Key: p.k, contentType: p.ct, size: p.sz ?? null, remainingSec: Math.max(1, p.e - nowSec) }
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
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size || !Number.isSafeInteger(reqEnd) || reqEnd < offset) return null
  const end = Math.min(reqEnd, size - 1)
  return { offset, length: end - offset + 1, end }
}

export type FetchR2MediaOpts = {
  isHead?: boolean; knownSize?: number | null; rangeHeader?: string | null
  ifNoneMatch?: string | null; ifRange?: string | null; preferHead?: boolean
}
export type FetchR2MediaResult =
  | { kind: "missing" }
  | { kind: "range-invalid"; totalSize: number }
  | { kind: "not-modified"; etag: string | null }
  | { kind: "ok"; obj: R2Object | R2ObjectBody; etag: string | null; activeRange: ParsedMediaByteRange | null; totalSize: number }

export async function fetchR2MediaObject(
  bucket: Pick<R2Bucket, "get" | "head">, r2Key: string, opts: FetchR2MediaOpts = {},
): Promise<FetchR2MediaResult> {
  let knownSize = opts.knownSize ?? null
  let headObj: R2Object | null = null
  if (opts.rangeHeader && (knownSize === null || !Number.isSafeInteger(knownSize) || knownSize <= 0)) {
    headObj = await bucket.head(r2Key)
    if (!headObj) return { kind: "missing" }
    knownSize = headObj.size
  }
  const ifRange = opts.rangeHeader ? opts.ifRange ?? null : null
  const effectiveRange = ifRange?.trim().startsWith("W/") ? null : (opts.rangeHeader ?? null)
  const parsedRange = effectiveRange && knownSize !== null ? parseMediaByteRange(effectiveRange, knownSize) : null
  if (effectiveRange && !parsedRange) return { kind: "range-invalid", totalSize: knownSize ?? 0 }

  let obj: R2Object | R2ObjectBody | null
  let conditionalApplied = false
  if (opts.isHead && opts.preferHead) obj = headObj ?? await bucket.head(r2Key)
  else if (parsedRange) obj = await bucket.get(r2Key, { range: { offset: parsedRange.offset, length: parsedRange.length } })
  else if (opts.ifNoneMatch) {
    try {
      obj = await bucket.get(r2Key, { onlyIf: new Headers({ "if-none-match": opts.ifNoneMatch }) })
      conditionalApplied = true
    } catch (error) {
      if (!(error instanceof TypeError || /invalid etag|etag/i.test(error instanceof Error ? error.message : String(error)))) throw error
      obj = await bucket.get(r2Key)
    }
  } else obj = await bucket.get(r2Key)
  if (!obj) return { kind: "missing" }

  let etag = obj.httpEtag ?? null
  const body = "body" in obj ? obj.body : null
  if (opts.ifNoneMatch && ((conditionalApplied && !body) || matchesHttpIfNoneMatch(opts.ifNoneMatch, etag))) {
    await body?.cancel().catch(() => undefined)
    return { kind: "not-modified", etag }
  }
  if (!opts.isHead && !body) return { kind: "missing" }

  let activeRange = parsedRange
  if (parsedRange && ifRange && !matchesHttpIfRangeEtag(ifRange, etag)) {
    activeRange = null
    if (!(opts.isHead && opts.preferHead)) {
      await body?.cancel().catch(() => undefined)
      obj = await bucket.get(r2Key)
      if (!obj) return { kind: "missing" }
      etag = obj.httpEtag ?? null
    }
  }
  if (opts.isHead && "body" in obj) await obj.body?.cancel().catch(() => undefined)
  return { kind: "ok", obj, etag, activeRange, totalSize: knownSize && knownSize > 0 ? knownSize : obj.size }
}
