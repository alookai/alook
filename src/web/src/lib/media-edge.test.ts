import { signMediaEdgeUrl } from "@alook/shared/media-edge-token"
import { describe, expect, it, vi } from "vitest"
import { handleMediaEdgeRequest, type MediaEdgeEnv } from "./media-edge"

const SECRET = "test-media-signing-secret-32-bytes-01"
const SHA = "b".repeat(64)
const FILE_KEY = `attachments/sha256/${SHA}`
const THUMB_KEY = `attachment-thumbnails/sha256/${SHA}`
const PAYLOAD = new Uint8Array(Array.from({ length: 100 }, (_, i) => i))

const streamOf = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close() } })

function createMockR2(objects: Record<string, { bytes: Uint8Array, etag: string, contentType?: string }>) {
  const arrayBufferSpy = vi.fn(() => { throw new Error("arrayBuffer() must never be called") })
  const get = vi.fn(async (key: string, opts?: { range?: { offset?: number, length?: number } }) => {
    const entry = objects[key]
    if (!entry) return null
    const start = opts?.range?.offset ?? 0
    const len = opts?.range?.length ?? entry.bytes.byteLength - start
    return {
      key, size: entry.bytes.byteLength, httpEtag: entry.etag,
      httpMetadata: entry.contentType ? { contentType: entry.contentType } : {},
      body: streamOf(entry.bytes.slice(start, start + len)), arrayBuffer: arrayBufferSpy,
    } as unknown as R2ObjectBody
  })
  const head = vi.fn(async (key: string) => {
    const entry = objects[key]
    return entry
      ? ({ key, size: entry.bytes.byteLength, httpEtag: entry.etag,
          httpMetadata: entry.contentType ? { contentType: entry.contentType } : {} } as unknown as R2Object)
      : null
  })
  return { bucket: { get, head } as unknown as R2Bucket, get, head, arrayBufferSpy }
}

describe("handleMediaEdgeRequest", () => {
  it("rejects 405/403 with CORP+no-store BEFORE cache.match", async () => {
    const { bucket } = createMockR2({ [FILE_KEY]: { bytes: PAYLOAD, etag: '"e1"' } })
    const match = vi.fn()
    const cache = { match, put: vi.fn(), delete: vi.fn() } as unknown as Cache
    const env: MediaEdgeEnv = { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET }
    const expired = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "file", r2Key: FILE_KEY, contentType: "video/mp4", size: 100, tier: "dm",
    }, SECRET, 900)!
    const cases: Array<[Request, number]> = [
      [new Request("https://alook.ai/media/v1/c/ch/a/att/file/a.b", { method: "POST" }), 405],
      [new Request("https://alook.ai/media/v1/c/ch/a/att/file/bad.sig"), 403],
      [new Request(`https://alook.ai${expired}`), 403],
    ]
    for (const [req, status] of cases) {
      const res = await handleMediaEdgeRequest(req, env, undefined, { cache, nowSec: () => 3000 })
      expect(res.status).toBe(status)
      expect(res.headers.get("Cache-Control")).toBe("no-store")
      expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin")
    }
    expect(match).not.toHaveBeenCalled()
  })

  it("streams 206 misses without arrayBuffer(), dedupes waitUntil fills, and serves HEAD from cache/R2.head()", async () => {
    const { bucket, get, head, arrayBufferSpy } = createMockR2({ [FILE_KEY]: { bytes: PAYLOAD, etag: '"v1"' } })
    const match = vi.fn(async () => undefined as Response | undefined)
    const put = vi.fn(async (_k: RequestInfo | URL, res: Response) => { await res.body?.cancel() })
    const cache = { match, put, delete: vi.fn() } as unknown as Cache
    const tasks: Promise<unknown>[] = []
    const ctx = { waitUntil: (p: Promise<unknown>) => { tasks.push(p) } }
    const env: MediaEdgeEnv = { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET }
    const signed = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "file", r2Key: FILE_KEY, contentType: "video/mp4", size: 100, tier: "public",
    }, SECRET, 10_800)!

    const deps = { cache, nowSec: () => 11_000 }
    const [r1, r2] = await Promise.all([
      handleMediaEdgeRequest(new Request(`https://alook.ai${signed}`, { headers: { Range: "bytes=0-9" } }), env, ctx, deps),
      handleMediaEdgeRequest(new Request(`https://alook.ai${signed}`, { headers: { Range: "bytes=10-19" } }), env, ctx, deps),
    ])
    expect(r1.status).toBe(206)
    expect(r1.headers.get("Cache-Control")).toBe("private, max-age=21400, immutable")
    expect(r1.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin")
    expect(new Uint8Array(await r1.arrayBuffer())).toEqual(PAYLOAD.slice(0, 10))
    expect(new Uint8Array(await r2.arrayBuffer())).toEqual(PAYLOAD.slice(10, 20))
    await Promise.all(tasks)
    expect(put).toHaveBeenCalledTimes(1)
    expect(arrayBufferSpy).not.toHaveBeenCalled()

    // HEAD MISS uses R2.head() (0 extra R2.get() calls) and queries cache with method GET
    const getBeforeHead = get.mock.calls.length
    const headMiss = await handleMediaEdgeRequest(new Request(`https://alook.ai${signed}`, { method: "HEAD" }), env, ctx, deps)
    expect(headMiss.status).toBe(200)
    expect(headMiss.headers.get("Content-Length")).toBe("100")
    expect(head).toHaveBeenCalledTimes(1)
    expect(get.mock.calls.length).toBe(getBeforeHead)
    expect((match.mock.calls.at(-1) as unknown[] | undefined)?.[0]).toMatchObject({ method: "GET" })

    // HEAD HIT returns 200 with 0 R2 calls
    match.mockResolvedValueOnce(new Response(streamOf(PAYLOAD), {
      status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": "100", ETag: '"v1"' },
    }))
    const headHit = await handleMediaEdgeRequest(new Request(`https://alook.ai${signed}`, { method: "HEAD" }), env, ctx, deps)
    expect(headHit.status).toBe(200)
    expect(head).toHaveBeenCalledTimes(1)
  })

  it("handles If-None-Match 304, zero-HEAD If-Range, 416, and strict thumbnail MIME allowlist", async () => {
    const { bucket, head } = createMockR2({
      [FILE_KEY]: { bytes: PAYLOAD, etag: '"strong-1"' },
      [THUMB_KEY]: { bytes: PAYLOAD.slice(0, 20), etag: '"t1"', contentType: "image/webp" },
      [`attachment-thumbnails/sha256/${"f".repeat(64)}`]: { bytes: PAYLOAD.slice(0, 20), etag: '"t2"', contentType: "image/gif" },
    })
    const env: MediaEdgeEnv = { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET }
    const signed = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "file", r2Key: FILE_KEY, contentType: "video/mp4", size: 100, tier: "private",
    }, SECRET, 1800)!

    const reqCases: Array<[Record<string, string>, number]> = [
      [{ Range: "bytes=0-9", "If-None-Match": '"strong-1"' }, 304],
      [{ Range: "bytes=0-9", "If-Range": '"stale"' }, 200],
      [{ Range: "bytes=0-9", "If-Range": 'W/"strong-1"' }, 200],
      [{ Range: "bytes=500-600" }, 416],
    ]
    const noCache = { cache: null, nowSec: () => 2000 }
    for (const [headers, expected] of reqCases) {
      const res = await handleMediaEdgeRequest(new Request(`https://alook.ai${signed}`, { headers }), env, undefined, noCache)
      expect(res.status).toBe(expected)
    }
    expect(head).not.toHaveBeenCalled()

    const webpThumb = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "thumb", r2Key: THUMB_KEY, contentType: "image/jpeg", tier: "public",
    }, SECRET, 10_800)!
    const gifThumb = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-2", kind: "thumb",
      r2Key: `attachment-thumbnails/sha256/${"f".repeat(64)}`, contentType: "image/jpeg", tier: "public",
    }, SECRET, 10_800)!
    const thumbDeps = { cache: null, nowSec: () => 11_000 }
    const webpRes = await handleMediaEdgeRequest(new Request(`https://alook.ai${webpThumb}`), env, undefined, thumbDeps)
    const gifRes = await handleMediaEdgeRequest(new Request(`https://alook.ai${gifThumb}`), env, undefined, thumbDeps)
    expect(webpRes.headers.get("Content-Type")).toBe("image/webp")
    expect(gifRes.headers.get("Content-Type")).toBe("image/jpeg")

    // Missing binding/secret, missing R2 object, and size-less Range (via R2.head()) return 404 / 206 cleanly
    expect((await handleMediaEdgeRequest(new Request(`https://alook.ai${signed}`), {}, undefined, noCache)).status).toBe(404)
    const missingSigned = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-x", kind: "file",
      r2Key: `attachments/sha256/${"e".repeat(64)}`, contentType: "video/mp4", tier: "public",
    }, SECRET, 10_800)!
    expect((await handleMediaEdgeRequest(new Request(`https://alook.ai${missingSigned}`), env, undefined, thumbDeps)).status).toBe(404)
    const sizelessThumbRange = await handleMediaEdgeRequest(
      new Request(`https://alook.ai${webpThumb}`, { headers: { Range: "bytes=0-3" } }), env, undefined, thumbDeps,
    )
    expect(sizelessThumbRange.status).toBe(206)
    expect(sizelessThumbRange.headers.get("Content-Range")).toBe("bytes 0-3/20")
  })
})
