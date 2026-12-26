import { mediaEdgeCacheNamespace, signMediaEdgeUrl } from "@alook/shared/media-edge-token"
import { describe, expect, it, vi } from "vitest"
import { handleMediaEdgeRequest, type MediaEdgeEnv } from "./media-edge"

const SECRET = "test-media-signing-secret-32-bytes-01"
const FILE_KEY = `attachments/sha256/${"b".repeat(64)}`
const THUMB_KEY = `attachment-thumbnails/sha256/${"b".repeat(64)}`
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

  it("uses tee() single-R2-read on <=4MiB 200, dedupes 206 fills, uses same-zone 7d cache key, and serves HEAD", async () => {
    const { bucket, get, head, arrayBufferSpy } = createMockR2({
      [FILE_KEY]: { bytes: PAYLOAD, etag: '"v1"' },
      [THUMB_KEY]: { bytes: PAYLOAD.slice(0, 20), etag: '"t1"', contentType: "image/webp" },
    })
    const match = vi.fn(async () => undefined as Response | undefined)
    const put = vi.fn(async (_k: RequestInfo | URL, res: Response) => { await res.body?.cancel() })
    const cache = { match, put, delete: vi.fn() } as unknown as Cache
    const tasks: Promise<unknown>[] = []
    const ctx = { waitUntil: (p: Promise<unknown>) => { tasks.push(p) } }
    const env: MediaEdgeEnv = { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET }
    const call = (p: string, init?: RequestInit) =>
      handleMediaEdgeRequest(new Request(`https://alook.ai${p}`, init), env, ctx, { cache, nowSec: () => 11_000 })

    // Small 200 (<=4 MiB) uses tee() -> exactly 1 R2.get() call and same-zone 7d PoP cache entry!
    const thumbSigned = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "thumb", r2Key: THUMB_KEY, contentType: "image/jpeg", tier: "public",
    }, SECRET, 10_800)!
    const tRes = await call(thumbSigned)
    expect(tRes.status).toBe(200)
    expect(tRes.headers.get("Server-Timing")).toBe("edge-cache;desc=miss")
    expect(new Uint8Array(await tRes.arrayBuffer())).toEqual(PAYLOAD.slice(0, 20))
    await Promise.all(tasks.splice(0))
    expect(get).toHaveBeenCalledTimes(1)
    expect(put).toHaveBeenCalledTimes(1)
    const ns = mediaEdgeCacheNamespace(SECRET)
    expect((put.mock.calls[0]?.[0] as Request).url).toBe(`https://alook.ai/__media-edge-cache/v1/${ns}/${THUMB_KEY}`)
    expect((put.mock.calls[0]?.[1] as Response).headers.get("Cache-Control")).toBe("public, max-age=604800, immutable")

    // Concurrent 206 Range misses dedupe background fill without arrayBuffer()
    const signed = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "file", r2Key: FILE_KEY, contentType: "video/mp4", size: 100, tier: "public",
    }, SECRET, 10_800)!
    const [r1, r2] = await Promise.all([
      call(signed, { headers: { Range: "bytes=0-9" } }),
      call(signed, { headers: { Range: "bytes=10-19" } }),
    ])
    expect(r1.status).toBe(206)
    expect(r1.headers.get("Cache-Control")).toBe("private, max-age=21400, immutable")
    expect(new Uint8Array(await r1.arrayBuffer())).toEqual(PAYLOAD.slice(0, 10))
    expect(new Uint8Array(await r2.arrayBuffer())).toEqual(PAYLOAD.slice(10, 20))
    await Promise.all(tasks.splice(0))
    expect(put).toHaveBeenCalledTimes(2)
    expect(arrayBufferSpy).not.toHaveBeenCalled()

    // HEAD MISS uses R2.head(); HEAD HIT returns Server-Timing hit with 0 R2 calls
    const getBeforeHead = get.mock.calls.length
    const headMiss = await call(signed, { method: "HEAD" })
    expect(headMiss.status).toBe(200)
    expect(head).toHaveBeenCalledTimes(1)
    expect(get.mock.calls.length).toBe(getBeforeHead)
    expect((match.mock.calls.at(-1) as unknown[] | undefined)?.[0]).toMatchObject({ method: "GET" })

    match.mockResolvedValueOnce(new Response(streamOf(PAYLOAD), {
      status: 200, headers: { "Content-Type": "video/mp4", "Content-Length": "100", ETag: '"v1"' },
    }))
    const headHit = await call(signed, { method: "HEAD" })
    expect(headHit.status).toBe(200)
    expect(headHit.headers.get("Server-Timing")).toBe("edge-cache;desc=hit")
    expect(head).toHaveBeenCalledTimes(1)
  })

  it("handles 304, zero-HEAD If-Range, 416, size<=0 Range head fallback, 404, and strict thumbnail MIME", async () => {
    const gifKey = `attachment-thumbnails/sha256/${"f".repeat(64)}`
    const { bucket, head } = createMockR2({
      [FILE_KEY]: { bytes: PAYLOAD, etag: '"strong-1"' },
      [THUMB_KEY]: { bytes: PAYLOAD.slice(0, 20), etag: '"t1"', contentType: "image/webp" },
      [gifKey]: { bytes: PAYLOAD.slice(0, 20), etag: '"t2"', contentType: "image/gif" },
    })
    const env: MediaEdgeEnv = { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET }
    const call = (p: string, headers?: Record<string, string>, now = 2000, e: MediaEdgeEnv = env) =>
      handleMediaEdgeRequest(new Request(`https://alook.ai${p}`, headers ? { headers } : undefined), e, undefined, {
        cache: null, nowSec: () => now,
      })
    const signed = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "file", r2Key: FILE_KEY, contentType: "video/mp4", size: 100, tier: "private",
    }, SECRET, 1800)!
    const reqCases: Array<[Record<string, string>, number]> = [
      [{ Range: "bytes=0-9", "If-None-Match": '"strong-1"' }, 304],
      [{ Range: "bytes=0-9", "If-Range": '"stale"' }, 200],
      [{ Range: "bytes=0-9", "If-Range": 'W/"strong-1"' }, 200],
      [{ Range: "bytes=500-600" }, 416],
    ]
    for (const [hdrs, expected] of reqCases) expect((await call(signed, hdrs)).status).toBe(expected)
    expect(head).not.toHaveBeenCalled()

    const webpThumb = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "thumb", r2Key: THUMB_KEY, contentType: "image/jpeg", tier: "public",
    }, SECRET, 10_800)!
    const gifThumb = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-2", kind: "thumb", r2Key: gifKey, contentType: "image/jpeg", tier: "public",
    }, SECRET, 10_800)!
    expect((await call(webpThumb, undefined, 11_000)).headers.get("Content-Type")).toBe("image/webp")
    expect((await call(gifThumb, undefined, 11_000)).headers.get("Content-Type")).toBe("image/jpeg")
    expect((await call(signed, undefined, 2000, {})).status).toBe(404)
    const missingSigned = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-x", kind: "file",
      r2Key: `attachments/sha256/${"e".repeat(64)}`, contentType: "video/mp4", size: 0, tier: "public",
    }, SECRET, 10_800)!
    expect((await call(missingSigned, { Range: "bytes=0-3" }, 11_000)).status).toBe(404)
    const zeroRange = await call(webpThumb, { Range: "bytes=0-3" }, 11_000)
    expect(zeroRange.status).toBe(206)
    expect(zeroRange.headers.get("Content-Range")).toBe("bytes 0-3/20")
  })
})
