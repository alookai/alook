import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"

const WORK_THREAD_HEADER = "X-Work-Thread-Id"
import { makeD1Error } from "@alook/shared/db/resilience-testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"
import {
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
  makeSignedSessionCookie,
  mockSharedDbQueries,
} from "./route-test-helpers"

const m = vi.hoisted(() => ({
  r2Get: vi.fn(),
  r2Head: vi.fn(),
  getReadableAttachmentById: vi.fn(),
  getBotAttachableAttachmentById: vi.fn(),
  getSessionWithUserByToken: vi.fn(),
  findActiveAgentRunnerKeyByBearer: vi.fn(),
  findActiveCredentialByBearer: vi.fn(),
  getUserInternal: vi.fn(),
  getBotBinding: vi.fn(),
}))

vi.mock("../services/db", () => makeMockDbServices())
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    session: { getSessionWithUserByToken: m.getSessionWithUserByToken },
    communityAttachment: {
      getReadableAttachmentById: m.getReadableAttachmentById,
      getBotAttachableAttachmentById: m.getBotAttachableAttachmentById,
    },
    communityMachine: {
      findActiveAgentRunnerKeyByBearer: m.findActiveAgentRunnerKeyByBearer,
      findActiveCredentialByBearer: m.findActiveCredentialByBearer,
    },
    user: { getUserInternal: m.getUserInternal },
    communityBot: { getBotBinding: m.getBotBinding },
  }),
)

import { app } from "../app"
import { API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE } from "../services/attachment-media"

const SECRET = "attachments-route-test-secret"
const humanCookie = (token = "human_tok") => makeSignedSessionCookie(SECRET, token)
const makeEnv = (): ApiEnv =>
  ({
    DB: {} as D1Database,
    COMMUNITY_MEDIA: { get: m.r2Get, head: m.r2Head } as unknown as R2Bucket,
    WS_DO_WORKER: { fetch: vi.fn(async () => Response.json({ allowed: true })) } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
  }) as ApiEnv

const reqAttachment = (path: string, init: RequestInit = {}) =>
  app.request(`https://alook.ai/api/community/channels/${path}`, init, makeEnv())
const humanGet = (path: string, extraHeaders?: Record<string, string>, init?: Omit<RequestInit, "headers">) =>
  reqAttachment(path, { ...init, headers: { Cookie: humanCookie(), ...extraHeaders } })

function persistedRow(over: Record<string, unknown> = {}) {
  return {
    id: "att_1",
    uploaderId: "someone",
    r2Key: "channel/c_row/uuid/a.png",
    thumbnailR2Key: "channel/c_row/uuid/a.thumb.jpg",
    filename: "a.png",
    contentType: "image/png",
    size: 10,
    width: null,
    height: null,
    ...over,
  }
}

function r2Object(over: Record<string, unknown> = {}, bytes: Uint8Array = new Uint8Array(10)) {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return {
    body: new Response(copy).body,
    size: copy.byteLength,
    httpEtag: '"etag-v1"',
    httpMetadata: {},
    arrayBuffer: async () => copy.slice().buffer,
    ...over,
  }
}

describe("GET attachment download and thumbnail routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    m.getSessionWithUserByToken.mockResolvedValue(makeHumanSession({ userId: "u1", email: "u@test.local" }))
    m.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth({ userId: "o_1", machineId: "m_1", agentId: "bot_1" }))
    m.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    m.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
  })

  it("routes POST /api/community/channels/:id/attachments to the upload handler (requires contract header for human callers)", async () => {
    const res = await humanGet("c1/attachments", undefined, { method: "POST" })
    expect(res.status).toBe(400)
  })

  it("returns enumeration-safe 404 when unreadable or missing", async () => {
    m.getReadableAttachmentById.mockResolvedValue(null)
    const res = await reqAttachment("c1/attachments/att_1", { headers: { Authorization: "Bearer crk_abc" } })
    expect(res.status).toBe(404)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    await expect(res.json()).resolves.toEqual({ error: "attachment not found", code: "attachment_not_found" })
    expect(m.r2Get).not.toHaveBeenCalled()
  })

  it("serves human inline image with immutable cache, ETag, and strips Cookie from Vary", async () => {
    m.getReadableAttachmentById.mockResolvedValue(persistedRow())
    m.r2Get.mockResolvedValue(r2Object())

    const res = await humanGet("c1/attachments/att_1")
    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toBe("image/png")
    expect(res.headers.get("Content-Disposition")).toBe("inline")
    expect(res.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(res.headers.get("ETag")).toBe('"etag-v1"')
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(res.headers.get("Vary")).toContain("Authorization")
    expect(res.headers.get("Vary")).not.toContain("Cookie")
    expect(res.headers.get("Set-Cookie")).toBeNull()
    expect(res.headers.get("X-Alook-Filename")).toBeNull()
  })

  it("returns 304 Not Modified on matching If-None-Match using Headers onlyIf", async () => {
    m.getReadableAttachmentById.mockResolvedValue(persistedRow())
    m.r2Get.mockImplementationOnce(async (_key: string, options?: R2GetOptions) => {
      expect(options?.onlyIf).toBeInstanceOf(Headers)
      expect((options?.onlyIf as Headers).get("if-none-match")).toBe('"etag-v1"')
      return { httpEtag: '"etag-v1"', size: 10, httpMetadata: {} }
    })

    const res = await humanGet("c1/attachments/att_1", { "If-None-Match": '"etag-v1"' })
    expect(res.status).toBe(304)
    expect(res.headers.get("ETag")).toBe('"etag-v1"')
    expect(res.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(res.headers.get("Vary")).toContain("Authorization")
    expect(res.body).toBeNull()
  })

  it("serves bot raw download with RFC 5987 X-Alook-Filename and ignores Range", async () => {
    const bytes = Uint8Array.from({ length: 10 }, (_, idx) => idx)
    m.getReadableAttachmentById.mockResolvedValue(persistedRow({ filename: "€€.mp4", contentType: "video/mp4" }))
    m.r2Get.mockResolvedValue(r2Object({}, bytes))

    const res = await reqAttachment("c1/attachments/att_1", {
      headers: { Authorization: "Bearer crk_abc", Range: "bytes=2-4" },
    })
    expect(res.status).toBe(200)
    expect(m.r2Get).toHaveBeenCalledWith("channel/c_row/uuid/a.png")
    expect(decodeURIComponent(res.headers.get("X-Alook-Filename")!)).toBe("€€.mp4")
    expect(res.headers.get("Content-Range")).toBeNull()
    expect(res.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(res.headers.get("Vary")).toContain("Authorization")
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes)
  })

  it(
    "serves human audio/video streaming 206 byte ranges with ETag, If-Range, open ranges > 4 MiB, HEAD fallback, and 416 errors",
    async () => {
    const bytes = Uint8Array.from({ length: 10 }, (_, idx) => idx)
    const rangeArrayBuffer = vi.fn(async () => {
      throw new Error("206 byte ranges must stream without calling obj.arrayBuffer()")
    })
    m.getReadableAttachmentById.mockResolvedValue(
      persistedRow({ filename: "clip.mp4", contentType: "application/octet-stream", size: 10 }),
    )
    m.r2Get.mockImplementationOnce(async (_key: string, options?: R2GetOptions) => {
      const range = options?.range as { offset: number; length: number }
      return r2Object({ arrayBuffer: rangeArrayBuffer }, bytes.slice(range.offset, range.offset + range.length))
    })

    const res206 = await humanGet("c1/attachments/att_1", { Range: "bytes=2-5" })
    expect(res206.status).toBe(206)
    expect(res206.headers.get("Content-Type")).toBe("video/mp4")
    expect(res206.headers.get("Content-Range")).toBe("bytes 2-5/10")
    expect(res206.headers.get("Content-Length")).toBe("4")
    expect(res206.headers.get("Accept-Ranges")).toBe("bytes")
    expect(res206.headers.get("ETag")).toBe('"etag-v1"')
    expect(rangeArrayBuffer).not.toHaveBeenCalled()
    expect(new Uint8Array(await res206.arrayBuffer())).toEqual(bytes.slice(2, 6))

    // Open-ended range > 4 MiB streams full remaining length without a 4 MiB clamp.
    const largeSize = 15 * 1024 * 1024
    const streamChunk = new Uint8Array([7, 8, 9])
    m.getReadableAttachmentById.mockResolvedValueOnce(
      persistedRow({ filename: "big.m4v", contentType: "application/octet-stream", size: largeSize }),
    )
    m.r2Get.mockImplementationOnce(async (_key: string, options?: R2GetOptions) => {
      expect(options?.range).toEqual({ offset: 0, length: largeSize })
      return r2Object({ size: largeSize, arrayBuffer: rangeArrayBuffer }, streamChunk)
    })
    const openRangeRes = await humanGet("c1/attachments/att_1", { Range: "bytes=0-" })
    expect(openRangeRes.status).toBe(206)
    expect(openRangeRes.headers.get("Content-Type")).toBe("video/mp4")
    expect(openRangeRes.headers.get("Content-Range")).toBe(`bytes 0-${largeSize - 1}/${largeSize}`)
    expect(openRangeRes.headers.get("Content-Length")).toBe(String(largeSize))
    expect(openRangeRes.headers.get("ETag")).toBe('"etag-v1"')
    expect(rangeArrayBuffer).not.toHaveBeenCalled()

    // Matching If-Range uses 0 head() calls and 1 get() call on the hot path.
    m.r2Head.mockClear()
    m.r2Get.mockClear()
    m.r2Get.mockResolvedValueOnce(r2Object({ arrayBuffer: rangeArrayBuffer }, bytes.slice(1, 4)))
    const ifRangeMatch = await humanGet("c1/attachments/att_1", { Range: "bytes=1-3", "If-Range": '"etag-v1"' })
    expect(ifRangeMatch.status).toBe(206)
    expect(ifRangeMatch.headers.get("ETag")).toBe('"etag-v1"')
    expect(ifRangeMatch.headers.get("Content-Range")).toBe("bytes 1-3/10")
    expect(m.r2Head).not.toHaveBeenCalled()
    expect(m.r2Get).toHaveBeenCalledTimes(1)

    // Mismatched If-Range cancels the ranged body and falls back to full 200 OK without head().
    const rangeCancel = vi.fn(async () => undefined)
    m.r2Head.mockClear()
    m.r2Get.mockClear()
    m.r2Get
      .mockResolvedValueOnce(
        r2Object({ body: new ReadableStream({ cancel: rangeCancel }), arrayBuffer: rangeArrayBuffer }, bytes.slice(1, 4)),
      )
      .mockResolvedValueOnce(r2Object({}, bytes))
    const ifRangeMismatch = await humanGet("c1/attachments/att_1", { Range: "bytes=1-3", "If-Range": '"stale"' })
    expect(ifRangeMismatch.status).toBe(200)
    expect(ifRangeMismatch.headers.get("Content-Range")).toBeNull()
    expect(ifRangeMismatch.headers.get("ETag")).toBe('"etag-v1"')
    expect(m.r2Head).not.toHaveBeenCalled()
    expect(rangeCancel).toHaveBeenCalledOnce()
    expect(new Uint8Array(await ifRangeMismatch.arrayBuffer())).toEqual(bytes)

    // Weak If-Range validator skips ranged get directly (0 head(), 1 full get() -> 200 OK).
    m.r2Head.mockClear()
    m.r2Get.mockClear()
    m.r2Get.mockResolvedValueOnce(r2Object({}, bytes))
    const ifRangeWeak = await humanGet("c1/attachments/att_1", { Range: "bytes=1-3", "If-Range": 'W/"etag-v1"' })
    expect(ifRangeWeak.status).toBe(200)
    expect(ifRangeWeak.headers.get("Content-Range")).toBeNull()
    expect(m.r2Head).not.toHaveBeenCalled()
    expect(m.r2Get).toHaveBeenCalledTimes(1)

    const res416 = await humanGet("c1/attachments/att_1", { Range: "bytes=99-" })
    expect(res416.status).toBe(416)
    expect(res416.headers.get("Cache-Control")).toBe("private, no-store")
    expect(res416.headers.get("Content-Range")).toBe("bytes */10")

    m.getReadableAttachmentById.mockResolvedValue(
      persistedRow({ filename: "clip.mov", contentType: "video/quicktime", size: null }),
    )
    m.r2Head.mockResolvedValueOnce({ size: 10, httpEtag: '"etag-mov"' })
    m.r2Get.mockResolvedValueOnce(r2Object({ httpEtag: '"etag-mov"', arrayBuffer: rangeArrayBuffer }, bytes.slice(4, 7)))
    const resHead = await humanGet("c1/attachments/att_1", { Range: "bytes=4-6" })
    expect(resHead.status).toBe(206)
    expect(m.r2Head).toHaveBeenCalledWith("channel/c_row/uuid/a.png")
    expect(resHead.headers.get("Content-Range")).toBe("bytes 4-6/10")
    expect(resHead.headers.get("ETag")).toBe('"etag-mov"')

    m.getReadableAttachmentById.mockResolvedValue(
      persistedRow({ filename: "clip.mov", contentType: "video/quicktime", size: 0 }),
    )
    m.r2Head.mockResolvedValueOnce({ size: 10, httpEtag: '"etag-mov"' })
    m.r2Get.mockResolvedValueOnce(r2Object({ httpEtag: '"etag-mov"', arrayBuffer: rangeArrayBuffer }, bytes.slice(4, 7)))
    expect((await humanGet("c1/attachments/att_1", { Range: "bytes=4-6" })).status).toBe(206)
  })

  it("queries read replica first on GET attachment & thumbnail and falls back to primary on miss", async () => {
    const dbMod = await import("../services/db")
    const getDbMock = vi.mocked(dbMod.getDb)
    const getPrimaryMock = vi.mocked(dbMod.getPrimaryDb)

    // Replica hit on GET attachment: primary is never used for attachment authorization.
    m.getReadableAttachmentById.mockResolvedValueOnce(persistedRow())
    m.r2Get.mockResolvedValueOnce(r2Object())
    const hitRes = await humanGet("c1/attachments/att_1")
    expect(hitRes.status).toBe(200)
    expect(getDbMock).toHaveBeenCalledTimes(1)
    expect(m.getReadableAttachmentById).toHaveBeenCalledWith({ kind: "read-db" }, "att_1", "u1")

    // Replica miss -> falls back to primary DB for read-your-own-writes immediately after upload.
    m.getReadableAttachmentById.mockClear()
    getDbMock.mockClear()
    getPrimaryMock.mockClear()
    m.getReadableAttachmentById.mockResolvedValueOnce(null).mockResolvedValueOnce(persistedRow())
    m.r2Get.mockResolvedValueOnce(r2Object({ httpEtag: '"thumb-primary"' }, new Uint8Array([0xff, 0xd8, 0xff])))
    const fallbackThumb = await humanGet("c1/attachments/att_1/thumbnail")
    expect(fallbackThumb.status).toBe(200)
    expect(fallbackThumb.headers.get("ETag")).toBe('"thumb-primary"')
    expect(m.getReadableAttachmentById).toHaveBeenNthCalledWith(1, { kind: "read-db" }, "att_1", "u1")
    expect(m.getReadableAttachmentById).toHaveBeenNthCalledWith(2, { kind: "primary-db" }, "att_1", "u1")
  })

  it("rejects legacy ?preview=html on /api/community/channels/:id/attachments/:attachmentId with 404 and never serves HTML on alook.ai", async () => {
    const res = await humanGet("c1/attachments/att_1?preview=html&v=1", {
      "Sec-Fetch-Dest": "iframe",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "same-origin",
    })
    expect(res.status).toBe(404)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    expect(res.headers.get("Content-Type")).not.toContain("text/html")
    expect(m.getReadableAttachmentById).not.toHaveBeenCalled()
    expect(m.r2Get).not.toHaveBeenCalled()
  })

  it("streams attachments over 8 MiB and cancels locked reader on request abort", async () => {
    const largeSize = 9 * 1024 * 1024
    const cancel = vi.fn()
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(0))
    m.getReadableAttachmentById.mockResolvedValue(persistedRow({ filename: "movie.mp4", contentType: "video/mp4", size: largeSize }))
    m.r2Get.mockResolvedValueOnce(
      r2Object({
        size: largeSize,
        body: new ReadableStream({
          start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])) },
          cancel,
        }),
        arrayBuffer,
      }),
    )

    const ac = new AbortController()
    const res = await humanGet("c1/attachments/att_1", undefined, { signal: ac.signal })
    expect(res.status).toBe(200)
    expect(arrayBuffer).not.toHaveBeenCalled()
    const reader = res.body!.getReader()
    expect((await reader.read()).value).toEqual(new Uint8Array([1, 2, 3]))
    ac.abort()
    expect((await reader.read()).done).toBe(true)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it("serves thumbnail bytes, 304 Not Modified, 404 when absent, 502 on missing R2, and 499 on abort", async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff])
    m.getReadableAttachmentById.mockResolvedValue(persistedRow())
    m.r2Get.mockResolvedValueOnce(r2Object({ httpEtag: '"thumb-v1"' }, jpeg))

    const ok = await humanGet("c1/attachments/att_1/thumbnail")
    expect(ok.status).toBe(200)
    expect(ok.headers.get("Content-Type")).toBe("image/jpeg")
    expect(ok.headers.get("Content-Disposition")).toBe("inline")
    expect(ok.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(ok.headers.get("ETag")).toBe('"thumb-v1"')
    expect(ok.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(ok.headers.get("Vary")).toContain("Authorization")
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(jpeg)

    m.r2Get.mockResolvedValueOnce({ httpEtag: '"thumb-v1"', size: 3, httpMetadata: {} })
    const notMod = await humanGet("c1/attachments/att_1/thumbnail", { "If-None-Match": '"thumb-v1"' })
    expect(notMod.status).toBe(304)
    expect(notMod.headers.get("ETag")).toBe('"thumb-v1"')

    m.getReadableAttachmentById.mockResolvedValueOnce(persistedRow({ thumbnailR2Key: null }))
    const noThumb = await humanGet("c1/attachments/att_1/thumbnail")
    expect(noThumb.status).toBe(404)
    expect(noThumb.headers.get("Cache-Control")).toBe("private, no-store")

    m.getReadableAttachmentById.mockResolvedValueOnce(persistedRow())
    m.r2Get.mockResolvedValueOnce(null)
    expect((await humanGet("c1/attachments/att_1/thumbnail")).status).toBe(502)

    m.getReadableAttachmentById.mockResolvedValueOnce(persistedRow())
    const preAborted = new AbortController()
    preAborted.abort()
    const aborted = await humanGet("c1/attachments/att_1/thumbnail", undefined, { signal: preAborted.signal })
    expect(aborted.status).toBe(499)
    expect(aborted.headers.get("Cache-Control")).toBe("private, no-store")
  })

  it("cancels unconsumed R2 body streams on HEAD requests for download and thumbnail without buffering", async () => {
    const downloadCancel = vi.fn(async () => undefined)
    const downloadArrayBuffer = vi.fn(async () => new ArrayBuffer(0))
    m.getReadableAttachmentById.mockResolvedValue(persistedRow())
    m.r2Get.mockResolvedValueOnce(
      r2Object({ body: new ReadableStream({ cancel: downloadCancel }), arrayBuffer: downloadArrayBuffer }),
    )

    const headDownload = await humanGet("c1/attachments/att_1", undefined, { method: "HEAD" })
    expect(headDownload.status).toBe(200)
    expect(headDownload.headers.get("Content-Type")).toBe("image/png")
    expect(headDownload.headers.get("Content-Length")).toBe("10")
    expect(headDownload.headers.get("ETag")).toBe('"etag-v1"')
    expect(downloadCancel).toHaveBeenCalledOnce()
    expect(downloadArrayBuffer).not.toHaveBeenCalled()

    const thumbCancel = vi.fn(async () => undefined)
    const thumbArrayBuffer = vi.fn(async () => new ArrayBuffer(0))
    m.r2Get.mockResolvedValueOnce(
      r2Object({ httpEtag: '"thumb-head"', body: new ReadableStream({ cancel: thumbCancel }), arrayBuffer: thumbArrayBuffer }),
    )

    const headThumb = await humanGet("c1/attachments/att_1/thumbnail", undefined, { method: "HEAD" })
    expect(headThumb.status).toBe(200)
    expect(headThumb.headers.get("Content-Type")).toBe("image/jpeg")
    expect(headThumb.headers.get("ETag")).toBe('"thumb-head"')
    expect(thumbCancel).toHaveBeenCalledOnce()
    expect(thumbArrayBuffer).not.toHaveBeenCalled()
  })

  it("rejects machine credentials fail-closed with 403 on attachment downloads and thumbnails", async () => {
    const wtHeaders = { Authorization: "Bearer cmk_valid", [WORK_THREAD_HEADER]: "wt_dl_1" }
    expect((await reqAttachment("wt_dl_1/attachments/att_wt_1", { headers: wtHeaders })).status).toBe(403)
    expect((await reqAttachment("wt_dl_1/attachments/att_wt_1/thumbnail", { headers: wtHeaders })).status).toBe(403)
    expect(m.getReadableAttachmentById).not.toHaveBeenCalled()
  })

  it("returns private immutable cache + ETag + 304 and stored thumbnail Content-Type for displayMode=sticker", async () => {
    const stickerBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    const stickerRow = () =>
      persistedRow({
        id: "att_sticker",
        filename: "wave.gif",
        contentType: "image/gif",
        displayMode: "sticker",
        size: stickerBytes.byteLength,
        thumbnailR2Key: "meme-thumbnails/u1/k1",
      })
    m.getReadableAttachmentById.mockResolvedValueOnce(stickerRow())
    m.r2Get.mockResolvedValueOnce(r2Object({ httpEtag: '"sticker-etag"' }, stickerBytes))

    const okRes = await humanGet("memes/attachments/att_sticker")
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(okRes.headers.get("Cache-Control")).not.toContain("public")
    expect(okRes.headers.get("ETag")).toBe('"sticker-etag"')

    m.getReadableAttachmentById.mockResolvedValueOnce(stickerRow())
    m.r2Get.mockResolvedValueOnce({ size: 6, httpEtag: '"sticker-etag"', httpMetadata: { contentType: "image/webp" } })

    const notModifiedThumb = await humanGet("memes/attachments/att_sticker/thumbnail", { "If-None-Match": '"sticker-etag"' })
    expect(notModifiedThumb.status).toBe(304)
    expect(notModifiedThumb.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(notModifiedThumb.headers.get("ETag")).toBe('"sticker-etag"')

    m.getReadableAttachmentById.mockResolvedValueOnce(stickerRow())
    m.r2Get.mockResolvedValueOnce(
      r2Object({ httpEtag: '"thumb-etag"', httpMetadata: { contentType: "image/webp" } }, stickerBytes),
    )

    const thumbRes = await humanGet("memes/attachments/att_sticker/thumbnail")
    expect(thumbRes.status).toBe(200)
    expect(thumbRes.headers.get("Content-Type")).toBe("image/webp")
    expect(thumbRes.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'")
    expect(thumbRes.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(thumbRes.headers.get("ETag")).toBe('"thumb-etag"')

    // Disallowed thumbnail httpMetadata contentType (e.g. text/html or image/svg+xml) falls back to image/jpeg + sandbox CSP
    m.getReadableAttachmentById.mockResolvedValueOnce(stickerRow())
    m.r2Get.mockResolvedValueOnce(
      r2Object({ httpEtag: '"thumb-bad"', httpMetadata: { contentType: "image/svg+xml" } }, stickerBytes),
    )

    const sanitizedThumb = await humanGet("memes/attachments/att_sticker/thumbnail")
    expect(sanitizedThumb.status).toBe(200)
    expect(sanitizedThumb.headers.get("Content-Type")).toBe("image/jpeg")
    expect(sanitizedThumb.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'")
  })

  it("enforces 1:1 DM non-forwarding and remote_clone isolation when ?purpose=external_send is requested while allowing server-channel and bot uploads", async () => {
    const botBytes = new TextEncoder().encode("safe bot report")
    m.getBotAttachableAttachmentById.mockResolvedValueOnce(
      persistedRow({
        id: "att_bot_own",
        uploaderId: "bot_1",
        filename: "report.txt",
        contentType: "text/plain",
        size: botBytes.byteLength,
        uploadScope: "bot",
      }),
    )
    m.r2Get.mockResolvedValueOnce(r2Object({}, botBytes))

    const okRes = await reqAttachment("resolve/attachments/att_bot_own?purpose=external_send", {
      headers: { Authorization: "Bearer crk_abc" },
    })
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("Cache-Control")).toBe("private, no-store")
    expect(await okRes.text()).toBe("safe bot report")
    expect(m.getBotAttachableAttachmentById).toHaveBeenCalledWith(expect.anything(), "att_bot_own", "bot_1", {
      ownUploadScope: "bot",
    })
    expect(m.getReadableAttachmentById).not.toHaveBeenCalled()

    // Readable server-channel human attachment (returned by getBotAttachableAttachmentById) succeeds
    m.getBotAttachableAttachmentById.mockResolvedValueOnce(
      persistedRow({
        id: "att_server_human",
        uploaderId: "owner_1",
        filename: "channel.txt",
        contentType: "text/plain",
        size: botBytes.byteLength,
        uploadScope: "human",
      }),
    )
    m.r2Get.mockResolvedValueOnce(r2Object({}, botBytes))
    const srvRes = await reqAttachment("resolve/attachments/att_server_human?purpose=external_send", {
      headers: { Authorization: "Bearer crk_abc" },
    })
    expect(srvRes.status).toBe(200)

    // 1:1 DM attachment (getBotAttachableAttachmentById returns null) -> 403 ATTACHMENT_FORWARD_FORBIDDEN + DM hint
    m.getBotAttachableAttachmentById.mockResolvedValueOnce(null)
    const deniedDm = await reqAttachment("resolve/attachments/att_owner_dm?purpose=external_send", {
      headers: { Authorization: "Bearer crk_abc" },
    })
    expect(deniedDm.status).toBe(403)
    await expect(deniedDm.json()).resolves.toMatchObject({
      code: "ATTACHMENT_FORWARD_FORBIDDEN",
      hint: expect.stringContaining("1:1 DM attachments cannot be forwarded outward"),
    })

    // remote_clone scope -> 403 ATTACHMENT_FORWARD_FORBIDDEN
    m.getBotAttachableAttachmentById.mockResolvedValueOnce(
      persistedRow({ id: "att_remote_clone", uploaderId: "bot_1", uploadScope: "remote_clone" }),
    )
    const deniedRemote = await reqAttachment("resolve/attachments/att_remote_clone?purpose=external_send", {
      headers: { Authorization: "Bearer crk_abc" },
    })
    expect(deniedRemote.status).toBe(403)
    await expect(deniedRemote.json()).resolves.toMatchObject({
      code: "ATTACHMENT_FORWARD_FORBIDDEN",
    })

    // Non-bot caller cannot invoke ?purpose=external_send
    const humanRes = await humanGet("resolve/attachments/att_bot_own?purpose=external_send")
    expect(humanRes.status).toBe(403)
    await expect(humanRes.json()).resolves.toMatchObject({ code: "BOT_ACTOR_REQUIRED" })
    expect(m.getReadableAttachmentById).not.toHaveBeenCalled()
    expect(m.r2Get).toHaveBeenCalledTimes(2)

    // Conditional 304 on external_send still enforces private, no-store
    m.getBotAttachableAttachmentById.mockResolvedValueOnce(
      persistedRow({
        id: "att_bot_own",
        uploaderId: "bot_1",
        filename: "report.txt",
        contentType: "text/plain",
        size: botBytes.byteLength,
        uploadScope: "bot",
      }),
    )
    m.r2Get.mockResolvedValueOnce({ httpEtag: '"etag-v1"' })
    const extNotMod = await reqAttachment("resolve/attachments/att_bot_own?purpose=external_send", {
      headers: { Authorization: "Bearer crk_abc", "If-None-Match": '"etag-v1"' },
    })
    expect(extNotMod.status).toBe(304)
    expect(extNotMod.headers.get("Cache-Control")).toBe("private, no-store")
  })

  it("streams attachments over API_BUFFERED_ATTACHMENT_MAX_BYTES for bots without calling obj.arrayBuffer(), while buffering small ones", async () => {
    const largeSize = 25 * 1024 * 1024
    const chunk = new Uint8Array([9, 8, 7, 6])

    const botCancel = vi.fn()
    const botArrayBuffer = vi.fn(async () => {
      throw new Error("must not buffer oversized bot attachment")
    })
    m.getReadableAttachmentById.mockResolvedValueOnce(
      persistedRow({ filename: "huge.bin", contentType: "application/octet-stream", size: largeSize }),
    )
    m.r2Get.mockResolvedValueOnce(
      r2Object({
        size: largeSize,
        httpEtag: '"etag-bot-large"',
        body: new ReadableStream({
          start(controller) { controller.enqueue(chunk) },
          cancel: botCancel,
        }),
        arrayBuffer: botArrayBuffer,
      }),
    )

    const botAc = new AbortController()
    const botRes = await reqAttachment("c1/attachments/att_large", {
      headers: { Authorization: "Bearer crk_abc" },
      signal: botAc.signal,
    })
    expect(botRes.status).toBe(200)
    expect(botRes.headers.get("Content-Length")).toBe(String(largeSize))
    expect(botRes.headers.get("X-Alook-Filename")).toBe("huge.bin")
    expect(botRes.headers.get("ETag")).toBe('"etag-bot-large"')
    expect(botRes.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(botArrayBuffer).not.toHaveBeenCalled()
    const botReader = botRes.body!.getReader()
    expect((await botReader.read()).value).toEqual(chunk)
    botAc.abort()
    expect((await botReader.read()).done).toBe(true)
    expect(botCancel).toHaveBeenCalledOnce()

    const smallBytes = new Uint8Array([1, 2, 3, 4])
    const smallArrayBuffer = vi.fn(async () => smallBytes.slice().buffer)
    m.getReadableAttachmentById.mockResolvedValueOnce(
      persistedRow({ id: "att_small", filename: "small.bin", contentType: "application/octet-stream", size: 4 }),
    )
    m.r2Get.mockResolvedValueOnce(r2Object({ size: 4, arrayBuffer: smallArrayBuffer }, smallBytes))
    const smallRes = await reqAttachment("c1/attachments/att_small", {
      headers: { Authorization: "Bearer crk_abc" },
    })
    expect(smallRes.status).toBe(200)
    expect(smallArrayBuffer).toHaveBeenCalledOnce()
    expect(new Uint8Array(await smallRes.arrayBuffer())).toEqual(smallBytes)
  })

  it("maps retryable D1 failures on download, thumbnail, and preview-token routes to 503 with Retry-After", async () => {
    const transient = makeD1Error("internal_error")
    m.getReadableAttachmentById.mockRejectedValueOnce(transient)
    const dlRes = await humanGet("c1/attachments/att_1")
    expect(dlRes.status).toBe(503)
    expect(dlRes.headers.get("Retry-After")).toBe("1")

    m.getReadableAttachmentById.mockRejectedValueOnce(transient)
    const thumbRes = await humanGet("c1/attachments/att_1/thumbnail")
    expect(thumbRes.status).toBe(503)
    expect(thumbRes.headers.get("Retry-After")).toBe("1")

    m.getReadableAttachmentById.mockRejectedValueOnce(transient)
    const tokenRes = await humanGet(
      "c1/attachments/att_1/preview-token",
      { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      { method: "POST" },
    )
    expect(tokenRes.status).toBe(503)
    expect(tokenRes.headers.get("Retry-After")).toBe("1")
  })

  it("honors RFC 9110 If-None-Match before Range (304 on match with body canceled, 206 on mismatch, 0 head calls)", async () => {
    const mp4Row = () =>
      persistedRow({
        id: "att_inm_range",
        filename: "clip.mp4",
        contentType: "video/mp4",
        size: 1024,
      })
    const cancel = vi.fn(async () => undefined)
    m.getReadableAttachmentById.mockResolvedValueOnce(mp4Row())
    m.r2Get.mockResolvedValueOnce(
      r2Object({
        httpEtag: '"mp4-v1"',
        size: 1024,
        body: new ReadableStream({ cancel }),
      }),
    )

    const notMod = await humanGet("c1/attachments/att_inm_range", {
      Range: "bytes=32-63",
      "If-None-Match": '"mp4-v1"',
    })
    expect(notMod.status).toBe(304)
    expect(notMod.headers.get("ETag")).toBe('"mp4-v1"')
    expect(notMod.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(cancel).toHaveBeenCalledOnce()
    expect(m.r2Head).not.toHaveBeenCalled()
    expect(m.r2Get).toHaveBeenCalledTimes(1)

    const slice = new Uint8Array([1, 2, 3, 4])
    m.getReadableAttachmentById.mockResolvedValueOnce(mp4Row())
    m.r2Get.mockResolvedValueOnce(r2Object({ httpEtag: '"mp4-v1"', size: 1024 }, slice))
    const mismatch = await humanGet("c1/attachments/att_inm_range", {
      Range: "bytes=0-3",
      "If-None-Match": '"mp4-old"',
    })
    expect(mismatch.status).toBe(206)
    expect(mismatch.headers.get("ETag")).toBe('"mp4-v1"')
    expect(mismatch.headers.get("Content-Range")).toBe("bytes 0-3/1024")
    expect(new Uint8Array(await mismatch.arrayBuffer())).toEqual(slice)
    expect(m.r2Head).not.toHaveBeenCalled()
  })

  it("emits canonical codes across attachment preview, upload validation, and avatar-media helpers", async () => {
    const htmlQuery = await humanGet("c1/attachments/att_1?preview=html")
    expect(htmlQuery.status).toBe(404)
    await expect(htmlQuery.json()).resolves.toMatchObject({ code: "attachment_not_found" })

    const botPreview = await reqAttachment("c1/attachments/att_1/preview-token", {
      method: "POST",
      headers: { Authorization: "Bearer crk_abc" },
    })
    expect(botPreview.status).toBe(403)
    await expect(botPreview.json()).resolves.toMatchObject({ code: "human_only_endpoint" })

    const rateLimitedEnv: ApiEnv = {
      ...makeEnv(),
      WS_DO_WORKER: {
        fetch: vi.fn(async () => Response.json({ allowed: false, retryAfterSec: 12 })),
      } as unknown as Fetcher,
    }
    const rlPreview = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1/preview-token",
      {
        method: "POST",
        headers: { Cookie: humanCookie(), [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      },
      rateLimitedEnv,
    )
    expect(rlPreview.status).toBe(429)
    await expect(rlPreview.json()).resolves.toMatchObject({ error: { domainCode: "rate_limited" } })

    m.getReadableAttachmentById.mockResolvedValueOnce(null)
    const missingPreview = await humanGet(
      "c1/attachments/att_missing/preview-token",
      { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      { method: "POST" },
    )
    expect(missingPreview.status).toBe(404)
    await expect(missingPreview.json()).resolves.toMatchObject({ error: { domainCode: "attachment_not_found" } })

    const { handleAttachmentUpload, runHumanAttachmentUpload, uploadAndPersistAttachment } = await import(
      "../services/attachment-upload"
    )
    const fakeBucket = { put: vi.fn(), head: vi.fn(async () => null) } as unknown as R2Bucket

    const badModeForm = new FormData()
    badModeForm.append("file", new File([new Uint8Array(10)], "a.png", { type: "image/png" }))
    badModeForm.append("displayMode", "invalid_mode")
    expect(
      await handleAttachmentUpload(
        new Request("https://alook.ai/upload", { method: "POST", body: badModeForm }),
        fakeBucket,
      ),
    ).toMatchObject({ ok: false, status: 400, code: "invalid_display_mode" })

    const badStickerForm = new FormData()
    badStickerForm.append("file", new File([new Uint8Array(16)], "s.webp", { type: "image/webp" }))
    badStickerForm.append("displayMode", "sticker")
    expect(
      await handleAttachmentUpload(
        new Request("https://alook.ai/upload", { method: "POST", body: badStickerForm }),
        fakeBucket,
      ),
    ).toMatchObject({ ok: false, status: 400, code: "meme_invalid_type" })

    const thumbReqForm = new FormData()
    thumbReqForm.append("file", new File([new Uint8Array(10)], "big.png", { type: "image/png" }))
    thumbReqForm.append("width", "1000")
    thumbReqForm.append("height", "1000")
    expect(
      await handleAttachmentUpload(
        new Request("https://alook.ai/upload", { method: "POST", body: thumbReqForm }),
        fakeBucket,
      ),
    ).toMatchObject({ ok: false, status: 400, code: "thumbnail_required" })

    const badThumbMedia = new FormData()
    badThumbMedia.append("file", new File(["hi"], "a.txt", { type: "text/plain" }))
    badThumbMedia.append("thumbnail", new File([new Uint8Array(10)], "t.jpg", { type: "image/jpeg" }))
    expect(
      await handleAttachmentUpload(
        new Request("https://alook.ai/upload", { method: "POST", body: badThumbMedia }),
        fakeBucket,
      ),
    ).toMatchObject({ ok: false, status: 400, code: "thumbnail_unsupported_media" })

    const nonJpegThumb = new FormData()
    nonJpegThumb.append("file", new File([new Uint8Array(10)], "a.png", { type: "image/png" }))
    nonJpegThumb.append("thumbnail", new File([new Uint8Array(10)], "t.png", { type: "image/png" }))
    expect(
      await handleAttachmentUpload(
        new Request("https://alook.ai/upload", { method: "POST", body: nonJpegThumb }),
        fakeBucket,
      ),
    ).toMatchObject({ ok: false, status: 400, code: "thumbnail_invalid" })

    const badJpegThumb = new FormData()
    badJpegThumb.append("file", new File([new Uint8Array(10)], "a.png", { type: "image/png" }))
    badJpegThumb.append("thumbnail", new File([new Uint8Array(10)], "t.jpg", { type: "image/jpeg" }))
    expect(
      await handleAttachmentUpload(
        new Request("https://alook.ai/upload", { method: "POST", body: badJpegThumb }),
        fakeBucket,
      ),
    ).toMatchObject({ ok: false, status: 400, code: "thumbnail_invalid" })

    const badBuiltin = await uploadAndPersistAttachment(
      new Request("https://alook.ai/upload", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad",
      }),
      {} as never,
      fakeBucket,
      "u1",
    )
    expect(badBuiltin.status).toBe(400)
    await expect(badBuiltin.json()).resolves.toMatchObject({ code: "invalid_request_body" })

    const badPayload = await uploadAndPersistAttachment(
      new Request("https://alook.ai/upload", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ builtinMemeSlug: 123 }),
      }),
      {} as never,
      fakeBucket,
      "u1",
    )
    expect(badPayload.status).toBe(400)
    await expect(badPayload.json()).resolves.toMatchObject({ code: "invalid_builtin_meme" })

    const badSlug = await uploadAndPersistAttachment(
      new Request("https://alook.ai/upload", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ builtinMemeSlug: "nope" }),
      }),
      {} as never,
      fakeBucket,
      "u1",
    )
    expect(badSlug.status).toBe(400)
    await expect(badSlug.json()).resolves.toMatchObject({ code: "builtin_meme_not_found" })

    const noChRl = await runHumanAttachmentUpload(new Request("https://alook.ai/u", { method: "POST" }), {
      db: {} as never,
      bucket: fakeBucket,
      userId: "u1",
      channelId: "",
      rateLimitPromise: Promise.resolve({ allowed: false, retryAfterSec: 9 }),
    })
    expect(noChRl.status).toBe(429)
    await expect(noChRl.json()).resolves.toMatchObject({ code: "rate_limited" })

    const noCh = await runHumanAttachmentUpload(new Request("https://alook.ai/u", { method: "POST" }), {
      db: {} as never,
      bucket: fakeBucket,
      userId: "u1",
      channelId: "",
    })
    expect(noCh.status).toBe(400)
    await expect(noCh.json()).resolves.toMatchObject({ code: "missing_channel_id" })

    const { resolveAvatarMediaDelivery, uploadAndPublishBotAvatar } = await import("../services/avatar-media")
    const onInvalid = vi.fn()
    const invalidDelivery = resolveAvatarMediaDelivery(
      new Request("https://alook.ai/api/community/bots/bot-1/avatar"),
      { kind: "bot", id: "bot-1" },
      { avatarVersion: 2, avatarObjectKey: "bot-avatar/other-bot/objects/x" },
      onInvalid,
    )
    expect(invalidDelivery.kind).toBe("response")
    if (invalidDelivery.kind === "response") {
      expect(invalidDelivery.response.status).toBe(404)
      await expect(invalidDelivery.response.json()).resolves.toMatchObject({ code: "avatar_not_found" })
    }

    // Aborted download & thumbnail requests -> 499 request_aborted
    const aborted = new AbortController()
    aborted.abort()
    m.getReadableAttachmentById.mockResolvedValueOnce(persistedRow())
    const abortedDl = await humanGet("c1/attachments/att_1", undefined, { signal: aborted.signal })
    expect(abortedDl.status).toBe(499)

    m.getReadableAttachmentById.mockResolvedValueOnce(persistedRow({ thumbnailR2Key: "thumbs/t1" }))
    const abortedThumb = await humanGet("c1/attachments/att_1/thumbnail", undefined, { signal: aborted.signal })
    expect(abortedThumb.status).toBe(499)

    // Thumbnail 404, 416 invalid range, invalid jpeg thumbnail dimensions
    m.getReadableAttachmentById.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    const missThumb = await humanGet("c1/attachments/att_none/thumbnail")
    expect(missThumb.status).toBe(404)

    m.getReadableAttachmentById.mockResolvedValueOnce(
      persistedRow({ filename: "clip.mp4", contentType: "video/mp4", size: 100 }),
    )
    const badRange = await humanGet("c1/attachments/att_1", { Range: "bytes=999-2000" })
    expect(badRange.status).toBe(416)
    await expect(badRange.json()).resolves.toMatchObject({ code: "range_not_satisfiable" })

    const badJpegThumb2 = new FormData()
    badJpegThumb2.append("file", new File([new Uint8Array(10)], "a.png", { type: "image/png" }))
    badJpegThumb2.append("thumbnail", new File([new Uint8Array([1, 2, 3, 4])], "t.jpg", { type: "image/jpeg" }))
    expect(
      await handleAttachmentUpload(
        new Request("https://alook.ai/upload", { method: "POST", body: badJpegThumb2 }),
        fakeBucket,
      ),
    ).toMatchObject({ ok: false, status: 400, code: "thumbnail_invalid" })

    // Oversized sticker/attachment & oversized thumbnail & collect/upload meme error codes
    const hugeSticker = new FormData()
    hugeSticker.append("file", new File([new Uint8Array(2 * 1024 * 1024 + 5)], "big.webp", { type: "image/webp" }))
    hugeSticker.append("displayMode", "sticker")
    expect(
      await handleAttachmentUpload(
        new Request("https://alook.ai/upload", { method: "POST", body: hugeSticker }),
        fakeBucket,
      ),
    ).toMatchObject({ ok: false, status: 413, code: "meme_size_limit" })

    const hugeThumb = new FormData()
    hugeThumb.append("file", new File([new Uint8Array(10)], "a.png", { type: "image/png" }))
    hugeThumb.append("thumbnail", new File([new Uint8Array(300 * 1024)], "t.jpg", { type: "image/jpeg" }))
    expect(
      await handleAttachmentUpload(
        new Request("https://alook.ai/upload", { method: "POST", body: hugeThumb }),
        fakeBucket,
      ),
    ).toMatchObject({ ok: false, status: 400, code: "thumbnail_too_large" })

    const { collectAttachmentToUserMeme, uploadUserMeme } = await import("../services/attachment-upload")
    m.getReadableAttachmentById.mockResolvedValueOnce(null)
    expect(
      await collectAttachmentToUserMeme({
        db: {} as never,
        bucket: fakeBucket,
        userId: "u1",
        sourceAttachmentId: "att_none",
      }),
    ).toMatchObject({ ok: false, status: 404, code: "attachment_not_found" })

    m.getReadableAttachmentById.mockResolvedValueOnce(persistedRow({ size: 3 * 1024 * 1024 }))
    expect(
      await collectAttachmentToUserMeme({
        db: {} as never,
        bucket: fakeBucket,
        userId: "u1",
        sourceAttachmentId: "att_big",
      }),
    ).toMatchObject({ ok: false, status: 413, code: "meme_size_limit" })

    m.getReadableAttachmentById.mockResolvedValueOnce(persistedRow({ size: 100 }))
    const emptyBucket = { get: vi.fn(async () => null) } as unknown as R2Bucket
    expect(
      await collectAttachmentToUserMeme({
        db: {} as never,
        bucket: emptyBucket,
        userId: "u1",
        sourceAttachmentId: "att_r2_miss",
      }),
    ).toMatchObject({ ok: false, status: 502, code: "attachment_storage_unavailable" })

    m.getReadableAttachmentById.mockResolvedValueOnce(persistedRow({ size: null }))
    const oversizedR2Bucket = {
      get: vi.fn(async () => ({ size: 3 * 1024 * 1024, body: { cancel: vi.fn(async () => undefined) } })),
    } as unknown as R2Bucket
    expect(
      await collectAttachmentToUserMeme({
        db: {} as never,
        bucket: oversizedR2Bucket,
        userId: "u1",
        sourceAttachmentId: "att_r2_big",
      }),
    ).toMatchObject({ ok: false, status: 413, code: "meme_size_limit" })

    const badMemeUpload = await uploadUserMeme({
      req: new Request("https://alook.ai/memes", { method: "POST", body: "not-multipart" }),
      db: {} as never,
      bucket: fakeBucket,
      userId: "u1",
    })
    expect(badMemeUpload).toMatchObject({ ok: false, status: 400, code: "invalid_upload" })

    const hugeMemeForm = new FormData()
    hugeMemeForm.append("file", new File([new Uint8Array(2 * 1024 * 1024 + 5)], "big.webp", { type: "image/webp" }))
    const hugeMemeUpload = await uploadUserMeme({
      req: new Request("https://alook.ai/memes", { method: "POST", body: hugeMemeForm }),
      db: {} as never,
      bucket: fakeBucket,
      userId: "u1",
    })
    expect(hugeMemeUpload).toMatchObject({ ok: false, status: 413, code: "meme_size_limit" })

    // avatar-media uploadAndPublishBotAvatar invalid upload
    const sharedDb = await import("@alook/shared/db")
    const botOwnedSpy = vi
      .spyOn(sharedDb.queries.communityBot, "getBotOwnedBy")
      .mockResolvedValueOnce({ id: "bot-1", ownerUserId: "u1" } as never)
    try {
      const badAv = await uploadAndPublishBotAvatar(
        new Request("https://alook.ai/avatar", { method: "POST", body: "not-multipart" }),
        {} as never,
        fakeBucket as never,
        undefined,
        { botId: "bot-1", ownerId: "u1", onAliasUnavailable: vi.fn(), onPublished: vi.fn() },
      )
      expect(badAv.status).toBe(400)
      await expect(badAv.json()).resolves.toMatchObject({ code: "invalid_avatar_upload" })
    } finally {
      botOwnedSpy.mockRestore()
    }
  })
})
