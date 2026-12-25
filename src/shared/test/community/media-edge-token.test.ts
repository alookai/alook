import { describe, expect, it } from "vitest"
import { computeMediaEdgeBucketExpiry, signMediaEdgeUrl, verifyMediaEdgePathname } from "../../src/community/media-edge-token"
import {
  canonicalMediaAttachmentUrl, isSafeInlineEdgeContentType, matchesHttpIfNoneMatch,
  matchesHttpIfRangeEtag, mediaEdgeFallbackUrl, parseMediaByteRange, resolveEdgeInlineContentType,
} from "../../src/community/media-edge-url"

const SECRET = "test-media-signing-secret-32-bytes-01"
const SHA = "a".repeat(64)
const FILE_KEY = `attachments/sha256/${SHA}`
const THUMB_KEY = `attachment-thumbnails/sha256/${SHA}`

describe("media-edge-token & media-edge-url", () => {
  it("computes deterministic bucket expiries and normalizes secret whitespace", () => {
    const cases: Array<["dm" | "private" | "public", number, number]> = [
      ["dm", 900, 2700], ["dm", 1799, 2700], ["dm", 1800, 3600],
      ["private", 1800, 5400], ["public", 10800, 32400],
    ]
    for (const [tier, now, exp] of cases) expect(computeMediaEdgeBucketExpiry(tier, now)).toBe(exp)

    const a = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "file",
      r2Key: FILE_KEY, contentType: "video/mp4", size: 4096, tier: "dm",
    }, `  ${SECRET}\n`, 905)
    const b = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "file",
      r2Key: FILE_KEY, contentType: "video/mp4", size: 4096, tier: "dm",
    }, SECRET, 1795)
    expect(a).toBeTruthy()
    expect(a).toBe(b)
    expect(verifyMediaEdgePathname(a!, ` ${SECRET} `, 1500)).toMatchObject({ ok: true, r2Key: FILE_KEY })
  })

  it("verifies valid tokens and rejects tampered, expired, wrong-secret, bad-length-sig, or malformed paths", () => {
    const url = signMediaEdgeUrl({
      channelId: "ch_1", attachmentId: "att_1", kind: "file",
      r2Key: FILE_KEY, contentType: "video/mp4", size: 12345, tier: "private",
    }, SECRET, 2000)!

    expect(verifyMediaEdgePathname(url, SECRET, 2500)).toEqual({
      ok: true, channelId: "ch_1", attachmentId: "att_1", kind: "file", r2Key: FILE_KEY,
      contentType: "video/mp4", size: 12345, expiresAtSec: 5400, ttlSec: 3600, remainingSec: 2900,
    })
    expect(verifyMediaEdgePathname(url, SECRET, 5400)).toEqual({ ok: false, status: 403, reason: "expired" })
    const bads = [
      [url, "other-secret-that-is-long-enough"],
      [url.replace("/ch_1/", "/ch_2/"), SECRET],
      [url.replace("/file/", "/thumb/"), SECRET],
      [`${url.slice(0, -1)}${url.endsWith("a") ? "b" : "a"}`, SECRET],
      [`${url}A`, SECRET],
      ["/media/v1/not-valid", SECRET],
    ] as const
    for (const [path, sec] of bads) {
      expect(verifyMediaEdgePathname(path, sec, 2500)).toEqual({ ok: false, status: 403, reason: "invalid" })
    }
  })

  it("binds file/thumb R2 key prefixes bidirectionally and enforces safe inline MIMEs", () => {
    const badKeys: Array<["file" | "thumb", string]> = [
      ["file", THUMB_KEY], ["thumb", FILE_KEY],
      ["file", `docs/sha256/${SHA}`], ["file", `page-covers/sha256/${SHA}`],
      ["file", `ephemeral-transfer/sha256/${SHA}`], ["file", "attachments/ch-1/file.mp4"],
      ["file", `attachments/sha256/${"a".repeat(63)}`],
    ]
    for (const [kind, r2Key] of badKeys) {
      expect(signMediaEdgeUrl({
        channelId: "ch-1", attachmentId: "att-1", kind, r2Key,
        contentType: kind === "thumb" ? "image/jpeg" : "video/mp4", tier: "public",
      }, SECRET, 1000)).toBeNull()
    }
    for (const mime of ["text/html", "image/svg+xml", "application/octet-stream", "application/javascript"]) {
      expect(isSafeInlineEdgeContentType(mime)).toBe(false)
      expect(signMediaEdgeUrl({
        channelId: "ch-1", attachmentId: "att-1", kind: "file", r2Key: FILE_KEY, contentType: mime, tier: "public",
      }, SECRET, 1000)).toBeNull()
    }
    expect(signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "thumb", r2Key: THUMB_KEY, contentType: "image/jpeg", tier: "public",
    }, "short", 1000)).toBeNull()
    expect(resolveEdgeInlineContentType("clip.mp4", "application/octet-stream")).toBe("video/mp4")
    expect(resolveEdgeInlineContentType("clip.m4v", "application/octet-stream")).toBe("video/mp4")
    expect(resolveEdgeInlineContentType("clip.mov", "")).toBe("video/quicktime")
    expect(resolveEdgeInlineContentType("evil.html", "text/html")).toBeNull()
  })

  it("derives canonical fallback/cache URLs and evaluates RFC 9110 helpers", () => {
    const fileUrl = signMediaEdgeUrl({
      channelId: "ch-9", attachmentId: "att-9", kind: "file", r2Key: FILE_KEY, contentType: "video/mp4", size: 500, tier: "public",
    }, SECRET, 1000)!
    const thumbUrl = signMediaEdgeUrl({
      channelId: "ch-9", attachmentId: "att-9", kind: "thumb", r2Key: THUMB_KEY, contentType: "image/jpeg", tier: "public",
    }, SECRET, 1000)!
    expect(mediaEdgeFallbackUrl(fileUrl)).toBe("/api/community/channels/ch-9/attachments/att-9")
    expect(mediaEdgeFallbackUrl(thumbUrl)).toBe("/api/community/channels/ch-9/attachments/att-9/thumbnail")
    expect(mediaEdgeFallbackUrl("/api/community/channels/ch-9/attachments/att-9")).toBeNull()
    expect(canonicalMediaAttachmentUrl(fileUrl)).toBe("/api/community/channels/ch-9/attachments/att-9")
    expect(canonicalMediaAttachmentUrl(thumbUrl)).toBe("/api/community/channels/ch-9/attachments/att-9")
    expect(matchesHttpIfNoneMatch('W/"abc"', '"abc"')).toBe(true)
    expect(matchesHttpIfNoneMatch("*", '"abc"')).toBe(true)
    expect(matchesHttpIfNoneMatch('"xyz"', '"abc"')).toBe(false)
    expect(matchesHttpIfRangeEtag('"abc"', '"abc"')).toBe(true)
    expect(matchesHttpIfRangeEtag('W/"abc"', '"abc"')).toBe(false)
    expect(parseMediaByteRange("bytes=0-9", 100)).toEqual({ offset: 0, length: 10, end: 9 })
    expect(parseMediaByteRange("bytes=90-", 100)).toEqual({ offset: 90, length: 10, end: 99 })
    expect(parseMediaByteRange("bytes=-10", 100)).toEqual({ offset: 90, length: 10, end: 99 })
    expect(parseMediaByteRange("bytes=100-120", 100)).toBeNull()
  })
})
