import { signMediaEdgeUrl } from "@alook/shared/media-edge-token"
import { describe, expect, it, vi } from "vitest"
import { handleMediaEdgeRequest, type MediaEdgeEnv } from "./media-edge"

const SECRET = "test-media-signing-secret-32-bytes-01"
const SHA = "b".repeat(64)
const FILE_KEY = `attachments/sha256/${SHA}`
const THUMB_KEY = `attachment-thumbnails/sha256/${SHA}`
const PAYLOAD = new Uint8Array(Array.from({ length: 100 }, (_, i) => i))

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

function createMockR2(objects: Record<string, { bytes: Uint8Array, etag: string, contentType?: string }>) {
  const arrayBufferSpy = vi.fn(() => {
    throw new Error("arrayBuffer() must never be called on streaming media edge responses")
  })
  const get = vi.fn(async (key: string, opts?: { range?: { offset?: number, length?: number } }) => {
    const entry = objects[key]
    if (!entry) return null
    const start = opts?.range?.offset ?? 0
    const len = opts?.range?.length ?? entry.bytes.byteLength - start
    const slice = entry.bytes.slice(start, start + len)
    return {
      key,
      size: entry.bytes.byteLength,
      httpEtag: entry.etag,
      httpMetadata: entry.contentType ? { contentType: entry.contentType } : {},
      body: streamOf(slice),
      arrayBuffer: arrayBufferSpy,
    } as unknown as R2ObjectBody
  })
  const head = vi.fn(async (key: string) => {
    const entry = objects[key]
    if (!entry) return null
    return { key, size: entry.bytes.byteLength, httpEtag: entry.etag } as unknown as R2Object
  })
  return { bucket: { get, head } as unknown as R2Bucket, get, head, arrayBufferSpy }
}

function createSlicingCache() {
  const store = new Map<string, { bytes: Uint8Array, headers: Headers }>()
  const match = vi.fn(async (req: RequestInfo | URL) => {
    const r = req instanceof Request ? req : new Request(req)
    const entry = store.get(r.url)
    if (!entry) return undefined
    const etag = entry.headers.get("etag")
    const inm = r.headers.get("if-none-match")
    if (inm && etag && inm.includes(etag)) {
      return new Response(null, { status: 304, headers: { ETag: etag } })
    }
    const range = r.headers.get("range")
    const ifRange = r.headers.get("if-range")
    if (range && (!ifRange || ifRange === etag)) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range)
      if (m) {
        const start = Number(m[1])
        const end = m[2] ? Math.min(Number(m[2]), entry.bytes.byteLength - 1) : entry.bytes.byteLength - 1
        const slice = entry.bytes.slice(start, end + 1)
        const headers = new Headers(entry.headers)
        headers.set("Content-Length", String(slice.byteLength))
        headers.set("Content-Range", `bytes ${start}-${end}/${entry.bytes.byteLength}`)
        return new Response(streamOf(slice), { status: 206, headers })
      }
    }
    return new Response(streamOf(entry.bytes), { status: 200, headers: new Headers(entry.headers) })
  })
  const put = vi.fn(async (req: RequestInfo | URL, res: Response) => {
    const r = req instanceof Request ? req : new Request(req)
    const bytes = new Uint8Array(await res.arrayBuffer())
    store.set(r.url, { bytes, headers: new Headers(res.headers) })
  })
  return { cache: { match, put, delete: vi.fn() } as unknown as Cache, match, put, store }
}

function createWaitUntil() {
  const tasks: Promise<unknown>[] = []
  return {
    ctx: { waitUntil: (p: Promise<unknown>) => { tasks.push(p) } },
    flush: async () => { await Promise.all(tasks) },
  }
}

describe("handleMediaEdgeRequest", () => {
  it("rejects non-GET/HEAD with 405 and invalid/expired tokens with 403 BEFORE caches.default.match", async () => {
    const { bucket } = createMockR2({ [FILE_KEY]: { bytes: PAYLOAD, etag: '"e1"' } })
    const { cache, match } = createSlicingCache()
    const env: MediaEdgeEnv = { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET }

    const postRes = await handleMediaEdgeRequest(
      new Request("https://alook.ai/media/v1/c/ch/a/att/file/a.b", { method: "POST" }),
      env, undefined, { cache, nowSec: () => 2000 },
    )
    expect(postRes.status).toBe(405)
    expect(postRes.headers.get("Allow")).toBe("GET, HEAD")
    expect(match).not.toHaveBeenCalled()

    const badRes = await handleMediaEdgeRequest(
      new Request("https://alook.ai/media/v1/c/ch/a/att/file/bad.sig"),
      env, undefined, { cache, nowSec: () => 2000 },
    )
    expect(badRes.status).toBe(403)
    expect(badRes.headers.get("Cache-Control")).toBe("no-store")
    expect(match).not.toHaveBeenCalled()

    const expiredUrl = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "file",
      r2Key: FILE_KEY, contentType: "video/mp4", size: 100, tier: "dm",
    }, SECRET, 900)!
    const expiredRes = await handleMediaEdgeRequest(
      new Request(`https://alook.ai${expiredUrl}`),
      env, undefined, { cache, nowSec: () => 3000 },
    )
    expect(expiredRes.status).toBe(403)
    expect(expiredRes.headers.get("Cache-Control")).toBe("no-store")
    expect(match).not.toHaveBeenCalled()
  })

  it("streams 206 Range miss directly, fills caches.default without arrayBuffer(), dedupes fills, and serves 206 HIT", async () => {
    const { bucket, get, head, arrayBufferSpy } = createMockR2({
      [FILE_KEY]: { bytes: PAYLOAD, etag: '"v1-etag"' },
    })
    const { cache, put } = createSlicingCache()
    const { ctx, flush } = createWaitUntil()
    const env: MediaEdgeEnv = { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET }
    const signed = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "file",
      r2Key: FILE_KEY, contentType: "video/mp4", size: 100, tier: "public",
    }, SECRET, 10_800)!

    const [r1, r2] = await Promise.all([
      handleMediaEdgeRequest(
        new Request(`https://alook.ai${signed}`, { headers: { Range: "bytes=0-9" } }),
        env, ctx, { cache, nowSec: () => 11_000 },
      ),
      handleMediaEdgeRequest(
        new Request(`https://alook.ai${signed}`, { headers: { Range: "bytes=10-19" } }),
        env, ctx, { cache, nowSec: () => 11_000 },
      ),
    ])

    expect(r1.status).toBe(206)
    expect(r1.headers.get("Content-Range")).toBe("bytes 0-9/100")
    expect(r1.headers.get("Content-Length")).toBe("10")
    expect(r1.headers.get("ETag")).toBe('"v1-etag"')
    expect(r1.headers.get("Cache-Control")).toBe("private, max-age=21400, immutable")
    expect(r1.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin")
    expect(r1.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(r1.headers.get("Content-Disposition")).toBe("inline")
    expect(r1.headers.get("Content-Security-Policy")).toContain("sandbox;")
    expect(new Uint8Array(await r1.arrayBuffer())).toEqual(PAYLOAD.slice(0, 10))
    expect(new Uint8Array(await r2.arrayBuffer())).toEqual(PAYLOAD.slice(10, 20))
    expect(head).not.toHaveBeenCalled()

    await flush()
    expect(put).toHaveBeenCalledTimes(1) // deduped across concurrent Range misses
    expect(arrayBufferSpy).not.toHaveBeenCalled()

    // Subsequent Range request must hit caches.default without calling R2 again!
    const r2CallsBefore = get.mock.calls.length
    const hit = await handleMediaEdgeRequest(
      new Request(`https://alook.ai${signed}`, { headers: { Range: "bytes=50-59" } }),
      env, ctx, { cache, nowSec: () => 11_000 },
    )
    expect(hit.status).toBe(206)
    expect(hit.headers.get("Content-Range")).toBe("bytes 50-59/100")
    expect(hit.headers.get("Cache-Control")).toBe("private, max-age=21400, immutable")
    expect(hit.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin")
    expect(new Uint8Array(await hit.arrayBuffer())).toEqual(PAYLOAD.slice(50, 60))
    expect(get.mock.calls.length).toBe(r2CallsBefore)
  })

  it("handles RFC 9110 If-None-Match 304, zero-HEAD If-Range, 416, HEAD, and thumbnail R2 MIME", async () => {
    const { bucket, head } = createMockR2({
      [FILE_KEY]: { bytes: PAYLOAD, etag: '"strong-1"' },
      [THUMB_KEY]: { bytes: PAYLOAD.slice(0, 20), etag: '"thumb-1"', contentType: "image/webp" },
    })
    const env: MediaEdgeEnv = { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET }
    const signed = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "file",
      r2Key: FILE_KEY, contentType: "video/mp4", size: 100, tier: "private",
    }, SECRET, 1800)!

    const notMod = await handleMediaEdgeRequest(
      new Request(`https://alook.ai${signed}`, { headers: { Range: "bytes=0-9", "If-None-Match": '"strong-1"' } }),
      env, undefined, { cache: null, nowSec: () => 2000 },
    )
    expect(notMod.status).toBe(304)
    expect(notMod.headers.get("ETag")).toBe('"strong-1"')
    expect(notMod.headers.get("Cache-Control")).toBe("private, max-age=3400, immutable")

    // If-Range mismatch -> 200 full body, 0 head() calls
    const mismatch = await handleMediaEdgeRequest(
      new Request(`https://alook.ai${signed}`, { headers: { Range: "bytes=0-9", "If-Range": '"stale"' } }),
      env, undefined, { cache: null, nowSec: () => 2000 },
    )
    expect(mismatch.status).toBe(200)
    expect(mismatch.headers.get("Content-Length")).toBe("100")
    expect(head).not.toHaveBeenCalled()

    // Weak If-Range -> 200 full body per RFC 9110
    const weak = await handleMediaEdgeRequest(
      new Request(`https://alook.ai${signed}`, { headers: { Range: "bytes=0-9", "If-Range": 'W/"strong-1"' } }),
      env, undefined, { cache: null, nowSec: () => 2000 },
    )
    expect(weak.status).toBe(200)

    // Invalid range -> 416
    const badRange = await handleMediaEdgeRequest(
      new Request(`https://alook.ai${signed}`, { headers: { Range: "bytes=500-600" } }),
      env, undefined, { cache: null, nowSec: () => 2000 },
    )
    expect(badRange.status).toBe(416)
    expect(badRange.headers.get("Content-Range")).toBe("bytes */100")

    // HEAD returns empty body with Content-Length
    const headRes = await handleMediaEdgeRequest(
      new Request(`https://alook.ai${signed}`, { method: "HEAD" }),
      env, undefined, { cache: null, nowSec: () => 2000 },
    )
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get("Content-Length")).toBe("100")
    expect(await headRes.text()).toBe("")

    // Thumbnail serves exact R2 httpMetadata.contentType (image/webp) when safe
    const thumbSigned = signMediaEdgeUrl({
      channelId: "ch-1", attachmentId: "att-1", kind: "thumb",
      r2Key: THUMB_KEY, contentType: "image/jpeg", tier: "public",
    }, SECRET, 10_800)!
    const thumbRes = await handleMediaEdgeRequest(
      new Request(`https://alook.ai${thumbSigned}`),
      env, undefined, { cache: null, nowSec: () => 11_000 },
    )
    expect(thumbRes.status).toBe(200)
    expect(thumbRes.headers.get("Content-Type")).toBe("image/webp")
  })
})
