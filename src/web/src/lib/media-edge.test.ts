import { mediaEdgeCacheNamespace, signMediaEdgeUrl } from "@alook/shared/media-edge"
import { describe, expect, it, vi } from "vitest"
import { handleMediaEdgeRequest, type MediaEdgeEnv } from "./media-edge"

const SECRET = "test-media-signing-secret-32-bytes-01"
const FILE_KEY = `attachments/sha256/${"b".repeat(64)}`
const THUMB_KEY = `attachment-thumbnails/sha256/${"b".repeat(64)}`
const PAYLOAD = new Uint8Array(Array.from({ length: 100 }, (_, i) => i))

const streamOf = (b: Uint8Array) => new Response(b).body!

function sign(over: Partial<Parameters<typeof signMediaEdgeUrl>[0]> = {}, now = 10_800): string {
  return signMediaEdgeUrl(
    {
      channelId: "ch-1",
      attachmentId: "att-1",
      kind: "file",
      r2Key: FILE_KEY,
      contentType: "video/mp4",
      size: 100,
      tier: "public",
      ...over,
    },
    SECRET,
    now,
  )!
}

function createMockR2(
  objects: Record<string, { bytes: Uint8Array; etag: string; contentType?: string }>,
) {
  const arrayBufferSpy = vi.fn(() => {
    throw new Error("arrayBuffer() must never be called")
  })
  const get = vi.fn(
    async (key: string, opts?: { range?: { offset?: number; length?: number }; onlyIf?: Headers }) => {
      const entry = objects[key]
      if (!entry) return null
      if (opts?.onlyIf?.get("if-none-match") === entry.etag) {
        return { key, size: entry.bytes.byteLength, httpEtag: entry.etag } as unknown as R2Object
      }
      const start = opts?.range?.offset ?? 0
      const len = opts?.range?.length ?? entry.bytes.byteLength - start
      return {
        key,
        size: entry.bytes.byteLength,
        httpEtag: entry.etag,
        httpMetadata: entry.contentType ? { contentType: entry.contentType } : {},
        body: streamOf(entry.bytes.slice(start, start + len)),
        arrayBuffer: arrayBufferSpy,
      } as unknown as R2ObjectBody
    },
  )
  const head = vi.fn(async (key: string) => {
    const entry = objects[key]
    if (!entry) return null
    return { key, size: entry.bytes.byteLength, httpEtag: entry.etag } as R2Object
  })
  return { bucket: { get, head } as unknown as R2Bucket, get, head, arrayBufferSpy }
}

describe("handleMediaEdgeRequest", () => {
  it("rejects 405/403 with CORP+no-store BEFORE cache.match and returns 404 when unbound", async () => {
    const { bucket } = createMockR2({ [FILE_KEY]: { bytes: PAYLOAD, etag: '"e1"' } })
    const match = vi.fn()
    const cache = { match, put: vi.fn(), delete: vi.fn() } as unknown as Cache
    const env: MediaEdgeEnv = { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET }
    const cases: Array<[string, RequestInit | undefined, number]> = [
      ["/media/v1/c/ch/a/att/file/a.b", { method: "POST" }, 405],
      ["/media/v1/c/ch/a/att/file/bad.sig", undefined, 403],
      [sign({ tier: "dm" }, 900), undefined, 403],
    ]
    for (const [path, init, status] of cases) {
      const res = await handleMediaEdgeRequest(
        new Request(`https://alook.ai${path}`, init),
        env,
        undefined,
        { cache, nowSec: () => 3000 },
      )
      expect(res.status).toBe(status)
      expect(res.headers.get("Cache-Control")).toBe("no-store")
      expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin")
    }
    expect(match).not.toHaveBeenCalled()

    const unbound = await handleMediaEdgeRequest(
      new Request(`https://alook.ai${sign()}`),
      {},
      undefined,
      { cache: null },
    )
    expect(unbound.status).toBe(404)
  })

  it("tees <=4MiB 200 into same-zone 7d cache and enforces strict thumbnail MIME allowlist", async () => {
    const gifKey = `attachment-thumbnails/sha256/${"f".repeat(64)}`
    const { bucket, get } = createMockR2({
      [THUMB_KEY]: { bytes: PAYLOAD.slice(0, 20), etag: '"t1"', contentType: "image/webp" },
      [gifKey]: { bytes: PAYLOAD.slice(0, 20), etag: '"t2"', contentType: "image/gif" },
    })
    const put = vi.fn(async (_k: RequestInfo | URL, res: Response) => {
      await res.body?.cancel()
    })
    const cache = { match: vi.fn(async () => undefined), put, delete: vi.fn() } as unknown as Cache
    const tasks: Promise<unknown>[] = []
    const call = (p: string) =>
      handleMediaEdgeRequest(
        new Request(`https://alook.ai${p}`),
        { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET },
        { waitUntil: (t: Promise<unknown>) => { tasks.push(t) } },
        { cache, nowSec: () => 11_000 },
      )

    const webpRes = await call(sign({ kind: "thumb", r2Key: THUMB_KEY, contentType: "image/jpeg", size: null }))
    expect(webpRes.headers.get("Content-Type")).toBe("image/webp")
    expect(new Uint8Array(await webpRes.arrayBuffer())).toEqual(PAYLOAD.slice(0, 20))
    await Promise.all(tasks.splice(0))
    expect(get).toHaveBeenCalledTimes(1)
    expect((put.mock.calls[0]?.[0] as Request).url).toBe(
      `https://alook.ai/__media-edge-cache/v1/${mediaEdgeCacheNamespace(SECRET)}/${THUMB_KEY}`,
    )
    expect((put.mock.calls[0]?.[1] as Response).headers.get("Cache-Control")).toBe(
      "public, max-age=604800, immutable",
    )

    const gifRes = await call(sign({ kind: "thumb", r2Key: gifKey, contentType: "image/jpeg", size: null }))
    expect(gifRes.headers.get("Content-Type")).toBe("image/jpeg")
    await gifRes.body?.cancel()
    await Promise.all(tasks.splice(0))
  })

  it("dedupes concurrent 206 background cache fills without buffering in RAM", async () => {
    const { bucket, arrayBufferSpy } = createMockR2({
      [FILE_KEY]: { bytes: PAYLOAD, etag: '"v1"' },
    })
    const put = vi.fn(async (_k: RequestInfo | URL, res: Response) => {
      await res.body?.cancel()
    })
    const cache = { match: vi.fn(async () => undefined), put, delete: vi.fn() } as unknown as Cache
    const tasks: Promise<unknown>[] = []
    const call = (p: string, init?: RequestInit) =>
      handleMediaEdgeRequest(
        new Request(`https://alook.ai${p}`, init),
        { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET },
        { waitUntil: (t: Promise<unknown>) => { tasks.push(t) } },
        { cache, nowSec: () => 11_000 },
      )

    const fileUrl = sign()
    const [res1, res2] = await Promise.all([
      call(fileUrl, { headers: { Range: "bytes=0-9" } }),
      call(fileUrl, { headers: { Range: "bytes=10-19" } }),
    ])
    expect(res1.status).toBe(206)
    expect(res1.headers.get("Cache-Control")).toBe("private, max-age=21400, immutable")
    expect(new Uint8Array(await res1.arrayBuffer())).toEqual(PAYLOAD.slice(0, 10))
    expect(new Uint8Array(await res2.arrayBuffer())).toEqual(PAYLOAD.slice(10, 20))
    await Promise.all(tasks.splice(0))
    expect(put).toHaveBeenCalledTimes(1)
    expect(arrayBufferSpy).not.toHaveBeenCalled()
  })

  it("serves 304/416/HEAD cleanly and falls through on malformed 206 PoP cache entries", async () => {
    const { bucket, head } = createMockR2({
      [FILE_KEY]: { bytes: PAYLOAD, etag: '"v1"' },
    })
    const match = vi.fn(async () => undefined as Response | undefined)
    const cache = { match, put: vi.fn(), delete: vi.fn() } as unknown as Cache
    const call = (p: string, init?: RequestInit) =>
      handleMediaEdgeRequest(
        new Request(`https://alook.ai${p}`, init),
        { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET },
        undefined,
        { cache, nowSec: () => 11_000 },
      )

    const fileUrl = sign()
    const statusCases: Array<[RequestInit, number]> = [
      [{ headers: { "If-None-Match": '"v1"' } }, 304],
      [{ headers: { Range: "bytes=500-600" } }, 416],
      [{ method: "HEAD" }, 200],
    ]
    for (const [init, expectedStatus] of statusCases) {
      const res = await call(fileUrl, init)
      expect(res.status).toBe(expectedStatus)
    }
    expect(head).toHaveBeenCalledTimes(1)

    match.mockResolvedValueOnce(new Response(streamOf(PAYLOAD.slice(0, 5)), { status: 206 }))
    const badHit = await call(fileUrl, { headers: { Range: "bytes=0-4" } })
    expect(badHit.headers.get("Server-Timing")).toBe("edge-cache;desc=miss")
    await badHit.body?.cancel()

    match.mockResolvedValueOnce(
      new Response(streamOf(PAYLOAD), {
        status: 200,
        headers: { "Content-Type": "video/mp4", "Content-Length": "100", ETag: '"v1"' },
      }),
    )
    const headHit = await call(fileUrl, { method: "HEAD" })
    expect(headHit.headers.get("Server-Timing")).toBe("edge-cache;desc=hit")
    expect(head).toHaveBeenCalledTimes(1)
  })
})
