import { describe, expect, it, vi } from "vitest"
import { canonicalMediaAttachmentUrl, mediaEdgeFallbackUrl } from "../../src/constants/community"
import {
  PUSH_MEDIA_MAX_BYTES,
  PUSH_MEDIA_TTL_SEC,
  computeMediaEdgeBucketExpiry,
  fetchR2MediaObject,
  matchesHttpIfNoneMatch,
  matchesHttpIfRangeEtag,
  parseMediaByteRange,
  signMediaEdgeUrl,
  signPushAvatarUrl,
  signPushMediaEdgeUrl,
  verifyMediaEdgePathname,
  verifyPushAvatarSignature,
} from "../../src/community/media-edge"

const SECRET = "test-media-signing-secret-32-bytes-01"
const SHA = "a".repeat(64)
const FILE_KEY = `attachments/sha256/${SHA}`
const THUMB_KEY = `attachment-thumbnails/sha256/${SHA}`
const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

function createR2Mock() {
  const cancel = vi.fn(async () => undefined)
  const get = vi.fn(async (_k: string, o?: { onlyIf?: Headers; range?: unknown }) => {
    if (o?.onlyIf?.get("if-none-match") === '"e1"') {
      return { size: 20, httpEtag: '"e1"', httpMetadata: { contentType: "image/webp" } } as unknown as R2Object
    }
    if (o?.onlyIf?.get("if-none-match") === "bad") {
      throw new TypeError("invalid etag")
    }
    return { size: 20, httpEtag: '"e1"', body: { cancel } } as unknown as R2ObjectBody
  })
  const head = vi.fn(async () => ({ size: 20, httpEtag: '"e1"' }) as unknown as R2Object)
  return { bucket: { get, head } as unknown as Pick<R2Bucket, "get" | "head">, get, head, cancel }
}

const signSample = (kind: "file" | "thumb", r2Key: string, contentType: string) =>
  signMediaEdgeUrl(
    { channelId: "c9", attachmentId: "a9", kind, r2Key, contentType, tier: "public" },
    SECRET,
    1000,
  )

describe("media-edge shared token, URL, RFC 9110, and R2 fetch", () => {
  it("computes deterministic bucket expiries and trims secret whitespace", () => {
    const cases = [
      ["dm", 900, 2700],
      ["dm", 1799, 2700],
      ["dm", 1800, 3600],
      ["private", 1800, 5400],
      ["public", 10800, 32400],
    ] as const
    for (const [tier, now, exp] of cases) {
      expect(computeMediaEdgeBucketExpiry(tier, now)).toBe(exp)
    }

    const base = {
      channelId: "ch_1",
      attachmentId: "att_1",
      kind: "file" as const,
      r2Key: FILE_KEY,
      contentType: "video/mp4",
      size: 12345,
      tier: "private" as const,
    }
    const urlA = signMediaEdgeUrl(base, ` ${SECRET}\n`, 2000)!
    expect(urlA).toBe(signMediaEdgeUrl(base, SECRET, 3599))
    expect(verifyMediaEdgePathname(urlA, ` ${SECRET} `, 2500)).toEqual({
      ok: true,
      kind: "file",
      r2Key: FILE_KEY,
      contentType: "video/mp4",
      size: 12345,
      remainingSec: 2900,
    })
    expect(verifyMediaEdgePathname(urlA, SECRET, 5400)).toEqual({
      ok: false,
      status: 403,
      reason: "expired",
    })
  })

  it("rejects tampered tokens and all 3 non-canonical trailing-bit signature siblings", () => {
    const url = signMediaEdgeUrl(
      { channelId: "ch_1", attachmentId: "att_1", kind: "file", r2Key: FILE_KEY, contentType: "video/mp4", size: 12345, tier: "private" },
      SECRET,
      2000,
    )!
    const lastIdx = B64URL.indexOf(url.slice(-1))
    const siblingPaths = [0, 1, 2, 3]
      .filter((bits) => bits !== (lastIdx & 3))
      .map((bits) => `${url.slice(0, -1)}${B64URL[(lastIdx & ~3) | bits]}`)

    const invalidCases: Array<[string, string]> = [
      ...siblingPaths.map((p): [string, string] => [p, SECRET]),
      [url, "other-secret-that-is-long-enough"],
      [url.replace("/ch_1/", "/ch_2/"), SECRET],
      [url.replace("/file/", "/thumb/"), SECRET],
      [`${url}A`, SECRET],
      ["/media/v1/not-valid", SECRET],
    ]
    for (const [path, sec] of invalidCases) {
      expect(verifyMediaEdgePathname(path, sec, 2500)).toEqual({ ok: false, status: 403, reason: "invalid" })
    }
  })

  it("enforces bidirectional key prefixes and kind-scoped safe MIMEs", () => {
    const rejectedCases = [
      ["file", THUMB_KEY, "video/mp4"],
      ["thumb", FILE_KEY, "image/jpeg"],
      ["thumb", THUMB_KEY, "image/gif"],
      ["thumb", THUMB_KEY, "video/mp4"],
      ["file", `docs/sha256/${SHA}`, "video/mp4"],
      ["file", "attachments/ch-1/old.mp4", "video/mp4"],
      ["file", FILE_KEY, "text/html"],
      ["file", FILE_KEY, "image/svg+xml"],
      ["file", FILE_KEY, "application/octet-stream"],
    ] as const
    for (const [kind, r2Key, ct] of rejectedCases) {
      expect(signSample(kind, r2Key, ct)).toBeNull()
    }
  })

  it("canonicalizes relative /media/v1/* URLs only and evaluates RFC 9110 helpers", () => {
    const fileUrl = signSample("file", FILE_KEY, "video/mp4")!
    const thumbUrl = signSample("thumb", THUMB_KEY, "image/jpeg")!
    const crossOriginUrl = "https://evil.example/media/v1/c/c1/a/att1/file/cat.png"
    expect(mediaEdgeFallbackUrl(fileUrl)).toBe("/api/community/channels/c9/attachments/a9")
    expect(mediaEdgeFallbackUrl(thumbUrl)).toBe("/api/community/channels/c9/attachments/a9/thumbnail")
    expect(mediaEdgeFallbackUrl("/api/community/channels/c9/attachments/a9")).toBeNull()
    expect(mediaEdgeFallbackUrl(crossOriginUrl)).toBeNull()
    expect(canonicalMediaAttachmentUrl(fileUrl)).toBe("/api/community/channels/c9/attachments/a9")
    expect(canonicalMediaAttachmentUrl(thumbUrl)).toBe("/api/community/channels/c9/attachments/a9")
    expect(canonicalMediaAttachmentUrl(crossOriginUrl)).toBe(crossOriginUrl)

    expect(matchesHttpIfNoneMatch('W/"a"', '"a"')).toBe(true)
    expect(matchesHttpIfNoneMatch("*", '"a"')).toBe(true)
    expect(matchesHttpIfRangeEtag('W/"a"', '"a"')).toBe(false)
    expect(parseMediaByteRange("bytes=0-9", 100)).toEqual({ offset: 0, length: 10, end: 9 })
    expect(parseMediaByteRange("bytes=-10", 100)).toEqual({ offset: 90, length: 10, end: 99 })
    expect(parseMediaByteRange("bytes=100-120", 100)).toBeNull()
  })

  it("fetchR2MediaObject handles conditional onlyIf with contentType and invalid-ETag fallback", async () => {
    const { bucket } = createR2Mock()
    expect(await fetchR2MediaObject(bucket, FILE_KEY, { ifNoneMatch: '"e1"' })).toEqual({
      kind: "not-modified",
      etag: '"e1"',
      contentType: "image/webp",
    })
    expect(await fetchR2MediaObject(bucket, FILE_KEY, { ifNoneMatch: "bad" })).toMatchObject({
      kind: "ok",
      totalSize: 20,
    })
  })

  it("fetchR2MediaObject resolves size<=0 via head, skips head on weak If-Range, and validates 416", async () => {
    const { bucket, head } = createR2Mock()
    const weakRes = await fetchR2MediaObject(bucket, FILE_KEY, {
      knownSize: 0,
      rangeHeader: "bytes=0-3",
      ifRange: 'W/"e1"',
    })
    expect(weakRes).toMatchObject({ kind: "ok", activeRange: null, totalSize: 20 })
    expect(head).not.toHaveBeenCalled()

    const zeroRange = await fetchR2MediaObject(bucket, FILE_KEY, { knownSize: 0, rangeHeader: "bytes=0-3" })
    expect(zeroRange).toMatchObject({ kind: "ok", activeRange: { offset: 0, length: 4, end: 3 }, totalSize: 20 })
    expect(head).toHaveBeenCalledTimes(1)

    const invalid = await fetchR2MediaObject(bucket, FILE_KEY, { knownSize: 20, rangeHeader: "bytes=50-60" })
    expect(invalid).toEqual({ kind: "range-invalid", totalSize: 20 })
  })

  it("fetchR2MediaObject cancels ranged body on If-Range mismatch and avoids redundant RPCs on HEAD", async () => {
    const getCase = createR2Mock()
    const mismatch = await fetchR2MediaObject(getCase.bucket, FILE_KEY, {
      knownSize: 20,
      rangeHeader: "bytes=0-3",
      ifRange: '"stale"',
    })
    expect(mismatch).toMatchObject({ kind: "ok", activeRange: null })
    expect(getCase.cancel).toHaveBeenCalled()

    const headFallback = createR2Mock()
    const headMismatch = await fetchR2MediaObject(headFallback.bucket, FILE_KEY, {
      isHead: true,
      knownSize: 20,
      rangeHeader: "bytes=0-3",
      ifRange: '"stale"',
    })
    expect(headMismatch).toMatchObject({ kind: "ok", activeRange: null })
    expect(headFallback.get).toHaveBeenCalledTimes(1)

    const preferHeadCase = createR2Mock()
    const headRes = await fetchR2MediaObject(preferHeadCase.bucket, FILE_KEY, { isHead: true, preferHead: true })
    expect(headRes).toMatchObject({ kind: "ok" })
    expect(preferHeadCase.head).toHaveBeenCalledTimes(1)
    expect(preferHeadCase.get).not.toHaveBeenCalled()
  })

  it("signPushMediaEdgeUrl enforces 10-min TTL, 256 KiB cap, safe image MIME allowlist, and verifies via media-edge", () => {
    const now = 1_700_000_000
    const signedThumb = signPushMediaEdgeUrl({
      channelId: "ch_1",
      attachmentId: "att_1",
      kind: "thumb",
      r2Key: THUMB_KEY,
      contentType: "image/jpeg",
      size: 48_000,
    }, SECRET, now)
    expect(signedThumb).toBeTruthy()
    expect(verifyMediaEdgePathname(signedThumb!, SECRET, now)).toEqual({
      ok: true,
      kind: "thumb",
      r2Key: THUMB_KEY,
      contentType: "image/jpeg",
      size: 48_000,
      remainingSec: PUSH_MEDIA_TTL_SEC,
    })
    expect(verifyMediaEdgePathname(signedThumb!, SECRET, now + PUSH_MEDIA_TTL_SEC)).toEqual({
      ok: false,
      status: 403,
      reason: "expired",
    })

    // Rejects oversized, non-image, invalid key, bad secret, or invalid IDs.
    expect(signPushMediaEdgeUrl({
      channelId: "ch_1",
      attachmentId: "att_1",
      kind: "file",
      r2Key: FILE_KEY,
      contentType: "image/png",
      size: PUSH_MEDIA_MAX_BYTES + 1,
    }, SECRET, now)).toBeNull()
    expect(signPushMediaEdgeUrl({
      channelId: "ch_1",
      attachmentId: "att_1",
      kind: "file",
      r2Key: FILE_KEY,
      contentType: "video/mp4",
      size: 1024,
    }, SECRET, now)).toBeNull()
    expect(signPushMediaEdgeUrl({
      channelId: "../bad",
      attachmentId: "att_1",
      kind: "thumb",
      r2Key: THUMB_KEY,
      contentType: "image/jpeg",
    }, SECRET, now)).toBeNull()
    expect(signPushMediaEdgeUrl({
      channelId: "ch_1",
      attachmentId: "att_1",
      kind: "thumb",
      r2Key: FILE_KEY,
      contentType: "image/jpeg",
    }, SECRET, now)).toBeNull()
    expect(signPushMediaEdgeUrl({
      channelId: "ch_1",
      attachmentId: "att_1",
      kind: "thumb",
      r2Key: THUMB_KEY,
      contentType: "image/jpeg",
    }, "short", now)).toBeNull()
  })

  it("signPushAvatarUrl & verifyPushAvatarSignature enforce 10-min TTL and Hide My Bots safety", () => {
    const now = 1_700_000_000
    const signedVersioned = signPushAvatarUrl("/api/community/users/usr_1/avatar?v=3", SECRET, now)
    expect(signedVersioned).toBeTruthy()
    const parsedV = new URL(`https://alook.test${signedVersioned!}`)
    expect(parsedV.pathname).toBe("/api/community/users/usr_1/avatar")
    expect(verifyPushAvatarSignature({
      userId: "usr_1",
      version: parsedV.searchParams.get("v"),
      exp: parsedV.searchParams.get("exp"),
      sig: parsedV.searchParams.get("sig"),
    }, SECRET, now)).toEqual({ ok: true, remainingSec: PUSH_MEDIA_TTL_SEC })
    expect(verifyPushAvatarSignature({
      userId: "usr_1",
      version: parsedV.searchParams.get("v"),
      exp: parsedV.searchParams.get("exp"),
      sig: parsedV.searchParams.get("sig"),
    }, SECRET, now + PUSH_MEDIA_TTL_SEC)).toEqual({ ok: false, reason: "expired" })
    // Cross-user or tampered version/sig fails closed.
    expect(verifyPushAvatarSignature({
      userId: "usr_2",
      version: parsedV.searchParams.get("v"),
      exp: parsedV.searchParams.get("exp"),
      sig: parsedV.searchParams.get("sig"),
    }, SECRET, now)).toEqual({ ok: false, reason: "invalid" })
    expect(verifyPushAvatarSignature({
      userId: "usr_1",
      version: "4",
      exp: parsedV.searchParams.get("exp"),
      sig: parsedV.searchParams.get("sig"),
    }, SECRET, now)).toEqual({ ok: false, reason: "invalid" })

    const signedUnversioned = signPushAvatarUrl("/api/community/users/bot_hidden/avatar", SECRET, now)
    expect(signedUnversioned).toBeTruthy()
    const parsedU = new URL(`https://alook.test${signedUnversioned!}`)
    expect(parsedU.searchParams.get("v")).toBeNull()
    expect(verifyPushAvatarSignature({
      userId: "bot_hidden",
      version: null,
      exp: parsedU.searchParams.get("exp"),
      sig: parsedU.searchParams.get("sig"),
    }, SECRET, now)).toEqual({ ok: true, remainingSec: PUSH_MEDIA_TTL_SEC })

    // Trims secret whitespace/newlines identically between signing and verification, and accepts 128-char IDs.
    const longId = "u".repeat(128)
    const signedTrimmed = signPushAvatarUrl(`/api/community/users/${longId}/avatar?v=5`, ` ${SECRET}\n`, now)
    expect(signedTrimmed).toBeTruthy()
    const parsedT = new URL(`https://alook.test${signedTrimmed!}`)
    expect(verifyPushAvatarSignature({
      userId: longId,
      version: parsedT.searchParams.get("v"),
      exp: parsedT.searchParams.get("exp"),
      sig: parsedT.searchParams.get("sig"),
    }, `${SECRET} `, now)).toEqual({ ok: true, remainingSec: PUSH_MEDIA_TTL_SEC })
    expect(signPushAvatarUrl(`/api/community/users/${"u".repeat(129)}/avatar`, SECRET, now)).toBeNull()

    // Rejects bot-scoped paths, external OAuth URLs, beam tokens, traversal, and missing/short secret.
    for (const badPath of [
      null,
      undefined,
      "",
      "/api/community/bots/bot_1/avatar",
      "/api/community/bots/bot_1/avatar?v=2",
      "https://evil.example/avatar.png",
      "https://lh3.googleusercontent.com/a/example",
      "avatar:beam:seed-1",
      "/api/community/users/../bots/avatar",
      "/api/community/users/usr_1/avatar?v=0",
    ]) {
      expect(signPushAvatarUrl(badPath, SECRET, now)).toBeNull()
    }
    expect(signPushAvatarUrl("/api/community/users/usr_1/avatar", "short", now)).toBeNull()
    expect(verifyPushAvatarSignature({ userId: "usr_1", exp: "1", sig: "bad" }, "short", now)).toEqual({
      ok: false,
      reason: "invalid",
    })
    expect(verifyPushAvatarSignature({ userId: "../bad", exp: "1", sig: "a".repeat(43) }, SECRET, now)).toEqual({
      ok: false,
      reason: "invalid",
    })
    expect(
      verifyPushAvatarSignature(
        { userId: "usr_1", version: "0", exp: "1", sig: "a".repeat(43) },
        SECRET,
        now,
      ),
    ).toEqual({
      ok: false,
      reason: "invalid",
    })
    expect(verifyPushAvatarSignature({ userId: "usr_1", exp: "notnum", sig: "a".repeat(43) }, SECRET, now)).toEqual({
      ok: false,
      reason: "invalid",
    })
    expect(
      verifyPushAvatarSignature(
        { userId: "usr_1", exp: "999999999999999999999", sig: "a".repeat(43) },
        SECRET,
        now,
      ),
    ).toEqual({
      ok: false,
      reason: "invalid",
    })
  })
})
