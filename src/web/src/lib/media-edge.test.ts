import {
  mediaEdgeCacheNamespace,
  signMediaEdgeUrl,
  signPushMediaEdgeUrl,
} from "@alook/shared/media-edge"
import { describe, expect, it, vi } from "vitest"
import { handleMediaEdgeRequest, type MediaEdgeEnv } from "./media-edge"

const SECRET = "test-media-signing-secret-32-bytes-01"
const FILE_KEY = `attachments/sha256/${"b".repeat(64)}`
const THUMB_KEY = `attachment-thumbnails/sha256/${"b".repeat(64)}`
const PAYLOAD = new Uint8Array(Array.from({ length: 100 }, (_, i) => i))

const streamOf = (b: Uint8Array<ArrayBuffer>) => new Response(b).body!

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
  objects: Record<string, { bytes: Uint8Array<ArrayBuffer>; etag: string; contentType?: string }>,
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
    return entry ? ({ key, size: entry.bytes.byteLength, httpEtag: entry.etag } as R2Object) : null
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
    expect((await handleMediaEdgeRequest(new Request(`https://alook.ai${sign()}`), {}, undefined, { cache: null })).status).toBe(404)
  })

  it("tees <=4MiB 200 into same-zone 7d cache with single R2 read", async () => {
    const { bucket, get } = createMockR2({
      [THUMB_KEY]: { bytes: PAYLOAD.slice(0, 20), etag: '"t1"', contentType: "image/webp" },
    })
    const put = vi.fn(async (_k: RequestInfo | URL, res: Response) => {
      await res.body?.cancel()
    })
    const cache = { match: vi.fn(async () => undefined), put, delete: vi.fn() } as unknown as Cache
    const tasks: Promise<unknown>[] = []
    const url = sign({ kind: "thumb", r2Key: THUMB_KEY, contentType: "image/jpeg", size: null })
    const res = await handleMediaEdgeRequest(
      new Request(`https://alook.ai${url}`),
      { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET },
      { waitUntil: (t: Promise<unknown>) => { tasks.push(t) } },
      { cache, nowSec: () => 11_000 },
    )
    expect(res.headers.get("Content-Type")).toBe("image/webp")
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PAYLOAD.slice(0, 20))
    await Promise.all(tasks)
    expect(get).toHaveBeenCalledTimes(1)
    expect((put.mock.calls[0]?.[0] as Request).url).toBe(
      `https://alook.ai/__media-edge-cache/v1/${mediaEdgeCacheNamespace(SECRET)}/${THUMB_KEY}`,
    )
    expect((put.mock.calls[0]?.[1] as Response).headers.get("Cache-Control")).toBe("public, max-age=604800, immutable")
  })

  it("restricts thumbnail MIME override to image/{jpeg,png,webp}", async () => {
    const gifKey = `attachment-thumbnails/sha256/${"f".repeat(64)}`
    const { bucket } = createMockR2({
      [gifKey]: { bytes: PAYLOAD.slice(0, 20), etag: '"t2"', contentType: "image/gif" },
    })
    const url = sign({ kind: "thumb", r2Key: gifKey, contentType: "image/jpeg", size: null })
    const res = await handleMediaEdgeRequest(
      new Request(`https://alook.ai${url}`),
      { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET },
      undefined,
      { cache: null, nowSec: () => 11_000 },
    )
    expect(res.headers.get("Content-Type")).toBe("image/jpeg")
    await res.body?.cancel()
  })

  it("dedupes concurrent 206 background cache fills without buffering in RAM", async () => {
    const { bucket, arrayBufferSpy } = createMockR2({ [FILE_KEY]: { bytes: PAYLOAD, etag: '"v1"' } })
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
    await Promise.all(tasks)
    expect(put).toHaveBeenCalledTimes(1)
    expect(arrayBufferSpy).not.toHaveBeenCalled()
  })

  it("serves 304, 416, and HEAD misses cleanly via fetchR2MediaObject", async () => {
    const { bucket, head } = createMockR2({ [FILE_KEY]: { bytes: PAYLOAD, etag: '"v1"' } })
    const fileUrl = sign()
    const cases: Array<[RequestInit, number]> = [
      [{ headers: { "If-None-Match": '"v1"' } }, 304],
      [{ headers: { Range: "bytes=500-600" } }, 416],
      [{ method: "HEAD" }, 200],
    ]
    for (const [init, expectedStatus] of cases) {
      const res = await handleMediaEdgeRequest(
        new Request(`https://alook.ai${fileUrl}`, init),
        { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET },
        undefined,
        { cache: null, nowSec: () => 11_000 },
      )
      expect(res.status).toBe(expectedStatus)
    }
    expect(head).toHaveBeenCalledTimes(1)
  })

  it("falls through on malformed 206 PoP cache entries and serves HEAD hits without R2 reads", async () => {
    const { bucket, head } = createMockR2({ [FILE_KEY]: { bytes: PAYLOAD, etag: '"v1"' } })
    const match = vi.fn()
    const cache = { match, put: vi.fn(), delete: vi.fn() } as unknown as Cache
    const fileUrl = sign()
    const env: MediaEdgeEnv = { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET }

    match.mockResolvedValueOnce(new Response(streamOf(PAYLOAD.slice(0, 5)), { status: 206 }))
    const badHit = await handleMediaEdgeRequest(
      new Request(`https://alook.ai${fileUrl}`, { headers: { Range: "bytes=0-4" } }),
      env,
      undefined,
      { cache, nowSec: () => 11_000 },
    )
    expect(badHit.headers.get("Server-Timing")).toBe("edge-cache;desc=miss")
    await badHit.body?.cancel()

    match.mockResolvedValueOnce(
      new Response(streamOf(PAYLOAD), {
        status: 200,
        headers: { "Content-Type": "video/mp4", "Content-Length": "100", ETag: '"v1"' },
      }),
    )
    const headHit = await handleMediaEdgeRequest(
      new Request(`https://alook.ai${fileUrl}`, { method: "HEAD" }),
      env,
      undefined,
      { cache, nowSec: () => 11_000 },
    )
    expect(headHit.headers.get("Server-Timing")).toBe("edge-cache;desc=hit")
    expect(head).not.toHaveBeenCalled()
  })

  it("serves signPushMediaEdgeUrl thumbnails end-to-end without cookies and rejects expired tokens", async () => {
    const thumbBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])
    const { bucket } = createMockR2({
      [THUMB_KEY]: { bytes: thumbBytes, contentType: "image/jpeg", etag: '"t1"' },
    })
    const signedPath = signPushMediaEdgeUrl(
      {
        channelId: "ch_1",
        attachmentId: "att_1",
        kind: "thumb",
        r2Key: THUMB_KEY,
        contentType: "image/jpeg",
        size: thumbBytes.byteLength,
      },
      SECRET,
      10_000,
    )
    expect(signedPath).toBeTruthy()
    const env: MediaEdgeEnv = { COMMUNITY_MEDIA: bucket, MEDIA_SIGNING_SECRET: SECRET }
    const okRes = await handleMediaEdgeRequest(
      new Request(`https://alook.ai${signedPath}`),
      env,
      undefined,
      { cache: null, nowSec: () => 10_300 },
    )
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("Content-Type")).toBe("image/jpeg")
    expect(new Uint8Array(await okRes.arrayBuffer())).toEqual(thumbBytes)

    const expiredRes = await handleMediaEdgeRequest(
      new Request(`https://alook.ai${signedPath}`),
      env,
      undefined,
      { cache: null, nowSec: () => 10_601 },
    )
    expect(expiredRes.status).toBe(403)
  })
})
