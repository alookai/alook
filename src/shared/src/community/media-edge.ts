import { Buffer } from "node:buffer"
import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import {
  GENERIC_CONTENT_TYPES,
  MEDIA_EDGE_PATH_PREFIX,
  MEDIA_EXTENSION_CONTENT_TYPES,
  parseMediaEdgePath,
  type MediaEdgeKind,
} from "../constants/community"

const TOKEN_DOMAIN = "alook:media-edge:v1:"
const PUSH_AVATAR_TOKEN_DOMAIN = "alook:push-avatar:v1:"
const CACHE_NS_DOMAIN = "alook:media-edge-cache-ns:v1:"
const MIN_SECRET_LEN = 16
const MAX_PAYLOAD_B64_LEN = 512
const SIG_B64_LEN = 43
const ID_SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/
const PUSH_AVATAR_USER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const CANONICAL_PUSH_AVATAR_RE =
  /^\/api\/community\/users\/([A-Za-z0-9_-]{1,128})\/avatar(?:\?v=([1-9]\d*))?$/
const MEDIA_EDGE_FILE_KEY_RE = /^attachments\/sha256\/[a-f0-9]{64}$/
const MEDIA_EDGE_THUMB_KEY_RE = /^attachment-thumbnails\/sha256\/[a-f0-9]{64}$/

export type MediaEdgeTier = "dm" | "private" | "public"

export interface ParsedMediaByteRange {
  offset: number
  length: number
  end: number
}

const BUCKET_SEC: Readonly<Record<MediaEdgeTier, number>> = {
  dm: 15 * 60,
  private: 30 * 60,
  public: 3 * 60 * 60,
}

export const PUSH_MEDIA_TTL_SEC = 10 * 60
export const PUSH_MEDIA_MAX_BYTES = 256 * 1024

export const SAFE_THUMBNAIL_MEDIA_EDGE_TYPES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
])

const SAFE_INLINE_TYPES: ReadonlySet<string> = new Set([
  ...SAFE_THUMBNAIL_MEDIA_EDGE_TYPES,
  "image/gif",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "audio/mpeg",
  "audio/wav",
  "audio/mp4",
  "audio/ogg",
])

interface PayloadWire {
  k: string
  ct: string
  sz?: number
  e: number
}

export interface SignMediaEdgeInput {
  channelId: string
  attachmentId: string
  kind: MediaEdgeKind
  r2Key: string
  contentType: string
  size?: number | null
  tier: MediaEdgeTier
}

export type VerifyMediaEdgeResult =
  | {
      ok: true
      kind: MediaEdgeKind
      r2Key: string
      contentType: string
      size: number | null
      remainingSec: number
    }
  | { ok: false; status: 403; reason: "invalid" | "expired" }

const INVALID: VerifyMediaEdgeResult = { ok: false, status: 403, reason: "invalid" }

function isValidKey(kind: MediaEdgeKind, r2Key: string): boolean {
  return (kind === "thumb" ? MEDIA_EDGE_THUMB_KEY_RE : MEDIA_EDGE_FILE_KEY_RE).test(r2Key)
}

function isAllowedEdgeContentType(kind: MediaEdgeKind, contentType: string): boolean {
  return (kind === "thumb" ? SAFE_THUMBNAIL_MEDIA_EDGE_TYPES : SAFE_INLINE_TYPES).has(contentType)
}

export function normalizeMediaContentType(contentType: string | null | undefined): string {
  return contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
}

export function resolveMediaContentType(filename: string, contentType?: string | null): string | null {
  const normalizedType = normalizeMediaContentType(contentType)
  if (normalizedType.startsWith("audio/") || normalizedType.startsWith("video/")) {
    return normalizedType
  }
  if (!GENERIC_CONTENT_TYPES.has(normalizedType)) return null
  const basename = filename.toLowerCase().split(/[\\/]/).pop() ?? ""
  const dot = basename.lastIndexOf(".")
  return dot > -1 ? (MEDIA_EXTENSION_CONTENT_TYPES[basename.slice(dot + 1)] ?? null) : null
}

function hmacDigestB64(
  secret: string,
  channelId: string,
  attachmentId: string,
  kind: MediaEdgeKind,
  payloadB64: string,
): string {
  const key = createHash("sha256").update(`${TOKEN_DOMAIN}${secret.trim()}`).digest()
  return createHmac("sha256", key)
    .update(`v1|${channelId}|${attachmentId}|${kind}|${payloadB64}`)
    .digest("base64url")
}

export function mediaEdgeCacheNamespace(secret: string): string {
  return createHash("sha256").update(`${CACHE_NS_DOMAIN}${secret.trim()}`).digest("hex").slice(0, 16)
}

export function computeMediaEdgeBucketExpiry(tier: MediaEdgeTier, nowSec: number): number {
  const bucketSec = BUCKET_SEC[tier]
  return (Math.floor(nowSec / bucketSec) + 2) * bucketSec
}

export function signMediaEdgeUrl(
  input: SignMediaEdgeInput,
  secret: string | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): string | null {
  if (!secret || secret.trim().length < MIN_SECRET_LEN) return null
  if (!ID_SEGMENT_RE.test(input.channelId) || !ID_SEGMENT_RE.test(input.attachmentId)) return null
  if (!isValidKey(input.kind, input.r2Key)) return null
  const ct = normalizeMediaContentType(input.contentType)
  if (!isAllowedEdgeContentType(input.kind, ct)) return null
  if (input.size != null && (!Number.isSafeInteger(input.size) || input.size < 0)) return null
  const payload: PayloadWire = {
    k: input.r2Key,
    ct,
    ...(input.size != null ? { sz: input.size } : {}),
    e: computeMediaEdgeBucketExpiry(input.tier, nowSec),
  }
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")
  const sigB64 = hmacDigestB64(secret, input.channelId, input.attachmentId, input.kind, payloadB64)
  return `${MEDIA_EDGE_PATH_PREFIX}${["c", input.channelId, "a", input.attachmentId, input.kind, `${payloadB64}.${sigB64}`].join("/")}`
}

export interface SignPushMediaEdgeInput {
  channelId: string
  attachmentId: string
  kind: MediaEdgeKind
  r2Key: string
  contentType: string
  size?: number | null
}

export function signPushMediaEdgeUrl(
  input: SignPushMediaEdgeInput,
  secret: string | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): string | null {
  if (!secret || secret.trim().length < MIN_SECRET_LEN) return null
  if (!ID_SEGMENT_RE.test(input.channelId) || !ID_SEGMENT_RE.test(input.attachmentId)) return null
  if (!isValidKey(input.kind, input.r2Key)) return null
  const ct = normalizeMediaContentType(input.contentType)
  if (!SAFE_THUMBNAIL_MEDIA_EDGE_TYPES.has(ct)) return null
  if (
    input.size != null
    && (!Number.isSafeInteger(input.size) || input.size < 0 || input.size > PUSH_MEDIA_MAX_BYTES)
  ) {
    return null
  }
  const payload: PayloadWire = {
    k: input.r2Key,
    ct,
    ...(input.size != null ? { sz: input.size } : {}),
    e: nowSec + PUSH_MEDIA_TTL_SEC,
  }
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")
  const sigB64 = hmacDigestB64(secret, input.channelId, input.attachmentId, input.kind, payloadB64)
  const segments = [
    "c",
    input.channelId,
    "a",
    input.attachmentId,
    input.kind,
    `${payloadB64}.${sigB64}`,
  ]
  return `${MEDIA_EDGE_PATH_PREFIX}${segments.join("/")}`
}

function pushAvatarHmacDigestB64(
  secret: string,
  userId: string,
  version: string,
  exp: number,
): string {
  return createHmac("sha256", secret.trim())
    .update(`${PUSH_AVATAR_TOKEN_DOMAIN}${userId}:${version}:${exp}`)
    .digest("base64url")
}

/**
 * Signs a canonical `/api/community/users/<id>/avatar(?v=<version>)?` path with
 * a short-lived 10-minute HMAC for unauthenticated mobile push extensions.
 * Strictly rejects `/api/community/bots/...` and external URLs (Hide My Bots safe).
 */
export function signPushAvatarUrl(
  avatarPath: string | null | undefined,
  secret: string | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): string | null {
  if (!avatarPath || !secret || secret.trim().length < MIN_SECRET_LEN) return null
  const match = CANONICAL_PUSH_AVATAR_RE.exec(avatarPath)
  if (!match) return null
  const userId = match[1]!
  const version = match[2] ?? ""
  const exp = nowSec + PUSH_MEDIA_TTL_SEC
  const sig = pushAvatarHmacDigestB64(secret, userId, version, exp)
  const query = version ? `v=${version}&exp=${exp}&sig=${sig}` : `exp=${exp}&sig=${sig}`
  return `/api/community/users/${userId}/avatar?${query}`
}

export function verifyPushAvatarSignature(
  input: {
    userId: string
    version?: string | null
    exp: string | null
    sig: string | null
  },
  secret: string | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): { ok: true; remainingSec: number } | { ok: false; reason: "invalid" | "expired" } {
  if (!secret || secret.trim().length < MIN_SECRET_LEN) return { ok: false, reason: "invalid" }
  if (!PUSH_AVATAR_USER_ID_RE.test(input.userId)) return { ok: false, reason: "invalid" }
  const version = input.version?.trim() ?? ""
  if (version && !/^[1-9]\d*$/.test(version)) return { ok: false, reason: "invalid" }
  if (!input.exp || !/^[1-9]\d*$/.test(input.exp)) return { ok: false, reason: "invalid" }
  if (!input.sig || input.sig.length !== SIG_B64_LEN) return { ok: false, reason: "invalid" }
  const exp = Number(input.exp)
  if (!Number.isSafeInteger(exp)) return { ok: false, reason: "invalid" }
  const expectedSig = pushAvatarHmacDigestB64(secret, input.userId, version, exp)
  if (!timingSafeEqual(Buffer.from(input.sig, "ascii"), Buffer.from(expectedSig, "ascii"))) {
    return { ok: false, reason: "invalid" }
  }
  const remainingSec = exp - nowSec
  if (remainingSec <= 0) return { ok: false, reason: "expired" }
  return { ok: true, remainingSec }
}

export function verifyMediaEdgePathname(
  pathname: string,
  secret: string | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): VerifyMediaEdgeResult {
  if (!secret || secret.trim().length < MIN_SECRET_LEN) return INVALID
  const parts = parseMediaEdgePath(pathname)
  if (!parts || parts.payloadB64.length > MAX_PAYLOAD_B64_LEN || parts.sigB64.length !== SIG_B64_LEN) {
    return INVALID
  }
  const expectedSigB64 = hmacDigestB64(secret, parts.channelId, parts.attachmentId, parts.kind, parts.payloadB64)
  if (!timingSafeEqual(Buffer.from(parts.sigB64, "ascii"), Buffer.from(expectedSigB64, "ascii"))) {
    return INVALID
  }

  let p: Partial<PayloadWire>
  try {
    p = JSON.parse(Buffer.from(parts.payloadB64, "base64url").toString("utf8")) as Partial<PayloadWire>
  } catch {
    return INVALID
  }
  const validSize = p.sz === undefined || (Number.isSafeInteger(p.sz) && p.sz >= 0)
  if (
    typeof p.k !== "string"
    || !isValidKey(parts.kind, p.k)
    || typeof p.ct !== "string"
    || !isAllowedEdgeContentType(parts.kind, p.ct)
    || typeof p.e !== "number"
    || !Number.isSafeInteger(p.e)
    || p.e <= 0
    || !validSize
  ) {
    return INVALID
  }
  if (nowSec >= p.e) return { ok: false, status: 403, reason: "expired" }
  return {
    ok: true,
    kind: parts.kind,
    r2Key: p.k,
    contentType: p.ct,
    size: p.sz ?? null,
    remainingSec: Math.max(1, p.e - nowSec),
  }
}

function stripWeakEtag(tag: string): string {
  return tag.trim().replace(/^W\/\s*/, "")
}

export function matchesHttpIfNoneMatch(
  ifNoneMatch: string | null | undefined,
  etag: string | null | undefined,
): boolean {
  const header = ifNoneMatch?.trim() ?? ""
  if (!header) return false
  if (header === "*") return Boolean(etag?.trim())
  const target = etag ? stripWeakEtag(etag) : ""
  return Boolean(target) && header.split(",").some((candidate) => stripWeakEtag(candidate) === target)
}

export function matchesHttpIfRangeEtag(
  ifRange: string | null | undefined,
  etag: string | null | undefined,
): boolean {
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

export interface FetchR2MediaOpts {
  isHead?: boolean
  knownSize?: number | null
  rangeHeader?: string | null
  ifNoneMatch?: string | null
  ifRange?: string | null
  preferHead?: boolean
}

export type FetchR2MediaResult =
  | { kind: "missing" }
  | { kind: "range-invalid"; totalSize: number }
  | { kind: "not-modified"; etag: string | null; contentType: string | null }
  | {
      kind: "ok"
      obj: R2Object | R2ObjectBody
      etag: string | null
      activeRange: ParsedMediaByteRange | null
      totalSize: number
    }

function isInvalidEtagError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return error instanceof TypeError || /invalid etag|etag/i.test(message)
}

export async function fetchR2MediaObject(
  bucket: Pick<R2Bucket, "get"> & Partial<Pick<R2Bucket, "head">>,
  r2Key: string,
  opts: FetchR2MediaOpts = {},
): Promise<FetchR2MediaResult> {
  const ifRange = opts.rangeHeader ? (opts.ifRange ?? null) : null
  const effectiveRange = ifRange?.trim().startsWith("W/") ? null : (opts.rangeHeader ?? null)

  let knownSize = opts.knownSize ?? null
  let headObj: R2Object | null = null
  if (effectiveRange && (knownSize === null || !Number.isSafeInteger(knownSize) || knownSize <= 0)) {
    headObj = (await bucket.head?.(r2Key)) ?? null
    if (!headObj) return { kind: "missing" }
    knownSize = headObj.size
  }

  const parsedRange = effectiveRange && knownSize !== null ? parseMediaByteRange(effectiveRange, knownSize) : null
  if (effectiveRange && !parsedRange) return { kind: "range-invalid", totalSize: knownSize ?? 0 }

  let obj: R2Object | R2ObjectBody | null
  let conditionalApplied = false
  if (opts.isHead && opts.preferHead) {
    obj = headObj ?? (await bucket.head?.(r2Key)) ?? null
  } else if (parsedRange) {
    obj = await bucket.get(r2Key, { range: { offset: parsedRange.offset, length: parsedRange.length } })
  } else if (opts.ifNoneMatch) {
    try {
      obj = await bucket.get(r2Key, { onlyIf: new Headers({ "if-none-match": opts.ifNoneMatch }) })
      conditionalApplied = true
    } catch (error) {
      if (!isInvalidEtagError(error)) throw error
      obj = await bucket.get(r2Key)
    }
  } else {
    obj = await bucket.get(r2Key)
  }
  if (!obj) return { kind: "missing" }

  let etag = obj.httpEtag ?? null
  const body = "body" in obj ? obj.body : null
  if (opts.ifNoneMatch && ((conditionalApplied && !body) || matchesHttpIfNoneMatch(opts.ifNoneMatch, etag))) {
    await body?.cancel?.().catch(() => undefined)
    return { kind: "not-modified", etag, contentType: obj.httpMetadata?.contentType ?? null }
  }
  if (!opts.isHead && !body) return { kind: "missing" }

  let activeRange = parsedRange
  if (parsedRange && ifRange && !matchesHttpIfRangeEtag(ifRange, etag)) {
    activeRange = null
    if (!opts.isHead) {
      await body?.cancel?.().catch(() => undefined)
      obj = await bucket.get(r2Key)
      if (!obj) return { kind: "missing" }
      etag = obj.httpEtag ?? null
    }
  }
  if (opts.isHead && "body" in obj) {
    await obj.body?.cancel?.().catch(() => undefined)
  }
  return { kind: "ok", obj, etag, activeRange, totalSize: knownSize && knownSize > 0 ? knownSize : obj.size }
}
