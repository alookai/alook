import { Buffer } from "node:buffer"
import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import {
  isSafeInlineEdgeContentType, isValidMediaEdgeKey, MEDIA_EDGE_TIERS,
  normalizeMediaContentType, parseMediaEdgePath, type MediaEdgeKind, type MediaEdgeTier,
} from "./media-edge-url"

const TOKEN_DOMAIN = "alook:media-edge:v1:"
const CACHE_NS_DOMAIN = "alook:media-edge-cache-ns:v1:"
const MIN_SECRET_LEN = 16
const MAX_PAYLOAD_B64_LEN = 512
const SIG_BYTES = 32
const SIG_B64_LEN = 43
const ID_SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/
const MAX_TTL_SEC = MEDIA_EDGE_TIERS.public.maxTtlSec
type PayloadWire = { k: string, ct: string, sz?: number, e: number, t: number }
export type SignMediaEdgeInput = {
  channelId: string, attachmentId: string, kind: MediaEdgeKind
  r2Key: string, contentType: string, size?: number | null, tier: MediaEdgeTier
}
export type VerifyMediaEdgeResult =
  | {
      ok: true, channelId: string, attachmentId: string, kind: MediaEdgeKind, r2Key: string
      contentType: string, size: number | null, expiresAtSec: number, ttlSec: number, remainingSec: number
    }
  | { ok: false, status: 403, reason: "invalid" | "expired" }
const INVALID: VerifyMediaEdgeResult = { ok: false, status: 403, reason: "invalid" }

function hmacDigest(secret: string, channelId: string, attachmentId: string, kind: MediaEdgeKind, payloadB64: string): Buffer {
  const key = createHash("sha256").update(`${TOKEN_DOMAIN}${secret.trim()}`).digest()
  return createHmac("sha256", key).update(`v1|${channelId}|${attachmentId}|${kind}|${payloadB64}`).digest()
}

export function mediaEdgeCacheNamespace(secret: string): string {
  return createHash("sha256").update(`${CACHE_NS_DOMAIN}${secret.trim()}`).digest("hex").slice(0, 16)
}

export function computeMediaEdgeBucketExpiry(tier: MediaEdgeTier, nowSec: number): number {
  const { bucketSec } = MEDIA_EDGE_TIERS[tier]
  return (Math.floor(nowSec / bucketSec) + 2) * bucketSec
}

export function signMediaEdgeUrl(
  input: SignMediaEdgeInput, secret: string | undefined, nowSec = Math.floor(Date.now() / 1000),
): string | null {
  if (!secret || secret.trim().length < MIN_SECRET_LEN) return null
  if (!ID_SEGMENT_RE.test(input.channelId) || !ID_SEGMENT_RE.test(input.attachmentId)) return null
  if (!isValidMediaEdgeKey(input.kind, input.r2Key)) return null
  const ct = normalizeMediaContentType(input.contentType)
  if (!isSafeInlineEdgeContentType(ct)) return null
  if (input.size != null && (!Number.isSafeInteger(input.size) || input.size < 0)) return null
  const payload: PayloadWire = {
    k: input.r2Key, ct, ...(input.size != null ? { sz: input.size } : {}),
    e: computeMediaEdgeBucketExpiry(input.tier, nowSec), t: MEDIA_EDGE_TIERS[input.tier].maxTtlSec,
  }
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")
  const sigB64 = hmacDigest(secret, input.channelId, input.attachmentId, input.kind, payloadB64).toString("base64url")
  return ["/media/v1", "c", input.channelId, "a", input.attachmentId, input.kind, `${payloadB64}.${sigB64}`].join("/")
}

export function verifyMediaEdgePathname(
  pathname: string, secret: string | undefined, nowSec = Math.floor(Date.now() / 1000),
): VerifyMediaEdgeResult {
  if (!secret || secret.trim().length < MIN_SECRET_LEN) return INVALID
  const parts = parseMediaEdgePath(pathname)
  if (!parts || parts.payloadB64.length > MAX_PAYLOAD_B64_LEN || parts.sigB64.length !== SIG_B64_LEN) return INVALID
  let providedSig: Buffer
  try {
    providedSig = Buffer.from(parts.sigB64, "base64url")
  } catch {
    return INVALID
  }
  const expectedSig = hmacDigest(secret, parts.channelId, parts.attachmentId, parts.kind, parts.payloadB64)
  if (providedSig.byteLength !== SIG_BYTES || !timingSafeEqual(providedSig, expectedSig)) return INVALID
  let p: Partial<PayloadWire>
  try {
    p = JSON.parse(Buffer.from(parts.payloadB64, "base64url").toString("utf8")) as Partial<PayloadWire>
  } catch {
    return INVALID
  }
  const validSize = p.sz === undefined || (Number.isSafeInteger(p.sz) && p.sz >= 0)
  if (
    typeof p.k !== "string" || !isValidMediaEdgeKey(parts.kind, p.k)
    || typeof p.ct !== "string" || !isSafeInlineEdgeContentType(p.ct)
    || typeof p.e !== "number" || !Number.isSafeInteger(p.e) || p.e <= 0
    || typeof p.t !== "number" || !Number.isSafeInteger(p.t) || p.t <= 0 || p.t > MAX_TTL_SEC || !validSize
  ) {
    return INVALID
  }
  if (nowSec >= p.e) return { ok: false, status: 403, reason: "expired" }
  return {
    ok: true, channelId: parts.channelId, attachmentId: parts.attachmentId, kind: parts.kind,
    r2Key: p.k, contentType: p.ct, size: p.sz ?? null,
    expiresAtSec: p.e, ttlSec: p.t, remainingSec: Math.max(1, p.e - nowSec),
  }
}
