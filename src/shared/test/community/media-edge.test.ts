import { describe, expect, it, vi } from "vitest"
import { canonicalMediaAttachmentUrl, mediaEdgeFallbackUrl } from "../../src/constants/community"
import {
  computeMediaEdgeBucketExpiry,
  fetchR2MediaObject,
  matchesHttpIfNoneMatch,
  matchesHttpIfRangeEtag,
  parseMediaByteRange,
  signMediaEdgeUrl,
  verifyMediaEdgePathname,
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
    const urlB = signMediaEdgeUrl(base, SECRET, 3599)
    expect(urlA).toBe(urlB)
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
      {
        channelId: "ch_1",
        attachmentId: "att_1",
        kind: "file",
        r2Key: FILE_KEY,
        contentType: "video/mp4",
        size: 12345,
        tier: "private",
      },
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
      expect(verifyMediaEdgePathname(path, sec, 2500)).toEqual({
        ok: false,
        status: 403,
        reason: "invalid",
      })
    }
  })

  it("enforces key prefixes, file/thumb MIMEs, relative-only URL canonicalization, and RFC 9110 helpers", () => {
    const mk = (kind: "file" | "thumb", r2Key: string, contentType: string) =>
      signMediaEdgeUrl(
        { channelId: "c9", attachmentId: "a9", kind, r2Key, contentType, tier: "public" },
        SECRET,
        1000,
      )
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
      expect(mk(kind, r2Key, ct)).toBeNull()
    }

    const fileUrl = mk("file", FILE_KEY, "video/mp4")!
    const thumbUrl = mk("thumb", THUMB_KEY, "image/jpeg")!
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

  it("fetchR2MediaObject handles size<=0 Range, weak/mismatched If-Range, 416, and HEAD without extra RPCs", async () => {
    const { bucket, get, head, cancel } = createR2Mock()

    const weakRes = await fetchR2MediaObject(bucket, FILE_KEY, {
      knownSize: 0,
      rangeHeader: "bytes=0-3",
      ifRange: 'W/"e1"',
    })
    expect(weakRes).toMatchObject({ kind: "ok", activeRange: null, totalSize: 20 })
    expect(head).not.toHaveBeenCalled()

    const zeroRange = await fetchR2MediaObject(bucket, FILE_KEY, {
      knownSize: 0,
      rangeHeader: "bytes=0-3",
    })
    expect(zeroRange).toMatchObject({
      kind: "ok",
      activeRange: { offset: 0, length: 4, end: 3 },
      totalSize: 20,
    })
    expect(head).toHaveBeenCalledTimes(1)

    const invalidRange = await fetchR2MediaObject(bucket, FILE_KEY, {
      knownSize: 20,
      rangeHeader: "bytes=50-60",
    })
    expect(invalidRange).toEqual({ kind: "range-invalid", totalSize: 20 })

    const ifRangeFail = await fetchR2MediaObject(bucket, FILE_KEY, {
      knownSize: 20,
      rangeHeader: "bytes=0-3",
      ifRange: '"stale"',
    })
    expect(ifRangeFail).toMatchObject({ kind: "ok", activeRange: null })
    expect(cancel).toHaveBeenCalled()

    get.mockClear()
    const headMismatch = await fetchR2MediaObject(bucket, FILE_KEY, {
      isHead: true,
      preferHead: false,
      knownSize: 20,
      rangeHeader: "bytes=0-3",
      ifRange: '"stale"',
    })
    expect(headMismatch).toMatchObject({ kind: "ok", activeRange: null })
    expect(get).toHaveBeenCalledTimes(1)

    get.mockClear()
    head.mockClear()
    expect(await fetchR2MediaObject(bucket, FILE_KEY, { isHead: true, preferHead: true })).toMatchObject({
      kind: "ok",
    })
    expect(head).toHaveBeenCalledTimes(1)
    expect(get).not.toHaveBeenCalled()
  })
})
