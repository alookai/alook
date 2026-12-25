import { describe, expect, it } from "vitest"
import {
  computeMediaEdgeBucketExpiry,
  signMediaEdgeUrl,
  verifyMediaEdgePathname,
} from "../../src/community/media-edge-token"
import {
  canonicalMediaAttachmentUrl,
  isSafeInlineEdgeContentType,
  matchesHttpIfNoneMatch,
  matchesHttpIfRangeEtag,
  mediaEdgeFallbackUrl,
  parseMediaByteRange,
  resolveEdgeInlineContentType,
} from "../../src/community/media-edge-url"

const SECRET = "test-media-signing-secret-32-bytes-01"
const SHA = "a".repeat(64)
const FILE_KEY = `attachments/sha256/${SHA}`
const THUMB_KEY = `attachment-thumbnails/sha256/${SHA}`

describe("media-edge-token & media-edge-url", () => {
  it("computes deterministic coarse bucket expiries across dm, private, and public tiers", () => {
    // DM: 15m bucket (900s), validity 15m..30m
    expect(computeMediaEdgeBucketExpiry("dm", 900)).toBe(2700)
    expect(computeMediaEdgeBucketExpiry("dm", 1799)).toBe(2700)
    expect(computeMediaEdgeBucketExpiry("dm", 1800)).toBe(3600)

    // Private channel: 30m bucket (1800s), validity 30m..60m
    expect(computeMediaEdgeBucketExpiry("private", 1800)).toBe(5400)
    expect(computeMediaEdgeBucketExpiry("private", 3599)).toBe(5400)

    // Public channel: 3h bucket (10800s), validity 3h..6h
    expect(computeMediaEdgeBucketExpiry("public", 10800)).toBe(32400)
    expect(computeMediaEdgeBucketExpiry("public", 21599)).toBe(32400)

    const a = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "file",
      r2Key: FILE_KEY, contentType: "video/mp4", size: 4096, tier: "dm",
    }, SECRET, 905)
    const b = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "file",
      r2Key: FILE_KEY, contentType: "video/mp4", size: 4096, tier: "dm",
    }, SECRET, 1795)
    expect(a).not.toBeNull()
    expect(a).toBe(b)
  })

  it("verifies valid signed URLs and rejects tampered, expired, wrong-secret, or malformed paths", () => {
    const url = signMediaEdgeUrl({
      channelId: "ch_1", attachmentId: "att_1", kind: "file",
      r2Key: FILE_KEY, contentType: "video/mp4", size: 12345, tier: "private",
    }, SECRET, 2000)!

    const ok = verifyMediaEdgePathname(url, SECRET, 2500)
    expect(ok).toEqual({
      ok: true,
      channelId: "ch_1",
      attachmentId: "att_1",
      kind: "file",
      r2Key: FILE_KEY,
      contentType: "video/mp4",
      size: 12345,
      expiresAtSec: 5400,
      ttlSec: 3600,
      remainingSec: 2900,
    })

    // Expired at boundary
    expect(verifyMediaEdgePathname(url, SECRET, 5400)).toEqual({ ok: false, status: 403, reason: "expired" })
    // Wrong secret
    expect(verifyMediaEdgePathname(url, "other-secret-that-is-long-enough", 2500)).toEqual({
      ok: false, status: 403, reason: "invalid",
    })
    // Tampered channel/attachment/kind/signature
    expect(verifyMediaEdgePathname(url.replace("/ch_1/", "/ch_2/"), SECRET, 2500)).toEqual({
      ok: false, status: 403, reason: "invalid",
    })
    expect(verifyMediaEdgePathname(url.replace("/file/", "/thumb/"), SECRET, 2500)).toEqual({
      ok: false, status: 403, reason: "invalid",
    })
    const lastChar = url.endsWith("a") ? "b" : "a"
    expect(verifyMediaEdgePathname(`${url.slice(0, -1)}${lastChar}`, SECRET, 2500)).toEqual({
      ok: false, status: 403, reason: "invalid",
    })
    expect(verifyMediaEdgePathname("/media/v1/not-valid", SECRET, 2500)).toEqual({
      ok: false, status: 403, reason: "invalid",
    })
  })

  it("enforces strict sha256 R2 key prefix and safe inline MIME allowlist", () => {
    for (const badKey of [
      `docs/sha256/${SHA}`,
      `page-covers/sha256/${SHA}`,
      `ephemeral-transfer/sha256/${SHA}`,
      `pages/sha256/${SHA}`,
      "attachments/channel-1/file.mp4",
      `attachments/sha256/${"A".repeat(64)}`,
      `attachments/sha256/${"a".repeat(63)}`,
    ]) {
      expect(signMediaEdgeUrl({
        channelId: "ch-1", attachmentId: "att-1", kind: "file",
        r2Key: badKey, contentType: "video/mp4", tier: "public",
      }, SECRET, 1000)).toBeNull()
    }

    for (const badMime of ["text/html", "image/svg+xml", "application/octet-stream", "application/javascript"]) {
      expect(isSafeInlineEdgeContentType(badMime)).toBe(false)
      expect(signMediaEdgeUrl({
        channelId: "ch-1", attachmentId: "att-1", kind: "file",
        r2Key: FILE_KEY, contentType: badMime, tier: "public",
      }, SECRET, 1000)).toBeNull()
    }

    expect(signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "thumb",
      r2Key: THUMB_KEY, contentType: "image/jpeg", tier: "public",
    }, "short", 1000)).toBeNull()

    expect(resolveEdgeInlineContentType("clip.mp4", "application/octet-stream")).toBe("video/mp4")
    expect(resolveEdgeInlineContentType("clip.m4v", "application/octet-stream")).toBe("video/mp4")
    expect(resolveEdgeInlineContentType("clip.mov", "")).toBe("video/quicktime")
    expect(resolveEdgeInlineContentType("evil.html", "text/html")).toBeNull()
    expect(resolveEdgeInlineContentType("vector.svg", "image/svg+xml")).toBeNull()
  })

  it("derives canonical fallback and cache URLs plus RFC 9110 conditional/range helpers", () => {
    const fileUrl = signMediaEdgeUrl({
      channelId: "ch-9", attachmentId: "att-9", kind: "file",
      r2Key: FILE_KEY, contentType: "video/mp4", size: 500, tier: "public",
    }, SECRET, 1000)!
    const thumbUrl = signMediaEdgeUrl({
      channelId: "ch-9", attachmentId: "att-9", kind: "thumb",
      r2Key: THUMB_KEY, contentType: "image/jpeg", tier: "public",
    }, SECRET, 1000)!

    expect(mediaEdgeFallbackUrl(fileUrl)).toBe("/api/community/channels/ch-9/attachments/att-9")
    expect(mediaEdgeFallbackUrl(thumbUrl)).toBe("/api/community/channels/ch-9/attachments/att-9/thumbnail")
    expect(mediaEdgeFallbackUrl("/api/community/channels/ch-9/attachments/att-9")).toBeNull()
    expect(canonicalMediaAttachmentUrl(fileUrl)).toBe("/api/community/channels/ch-9/attachments/att-9")
    expect(canonicalMediaAttachmentUrl(thumbUrl)).toBe("/api/community/channels/ch-9/attachments/att-9")
    expect(canonicalMediaAttachmentUrl("/api/other")).toBe("/api/other")

    expect(matchesHttpIfNoneMatch('"abc"', '"abc"')).toBe(true)
    expect(matchesHttpIfNoneMatch('W/"abc"', '"abc"')).toBe(true)
    expect(matchesHttpIfNoneMatch("*", '"abc"')).toBe(true)
    expect(matchesHttpIfNoneMatch('"xyz"', '"abc"')).toBe(false)

    expect(matchesHttpIfRangeEtag('"abc"', '"abc"')).toBe(true)
    expect(matchesHttpIfRangeEtag('W/"abc"', '"abc"')).toBe(false)
    expect(matchesHttpIfRangeEtag('"xyz"', '"abc"')).toBe(false)
    expect(matchesHttpIfRangeEtag(null, '"abc"')).toBe(true)

    expect(parseMediaByteRange("bytes=0-9", 100)).toEqual({ offset: 0, length: 10, end: 9 })
    expect(parseMediaByteRange("bytes=90-", 100)).toEqual({ offset: 90, length: 10, end: 99 })
    expect(parseMediaByteRange("bytes=-10", 100)).toEqual({ offset: 90, length: 10, end: 99 })
    expect(parseMediaByteRange("bytes=100-120", 100)).toBeNull()
    expect(parseMediaByteRange("bytes=50-10", 100)).toBeNull()
  })
})
