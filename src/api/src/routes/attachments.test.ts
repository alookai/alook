import { createHmac } from "node:crypto"
import { WORK_THREAD_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"

const mockR2Get = vi.fn()
const mockR2Head = vi.fn()
const mockGetReadableAttachmentById = vi.fn()
const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockFindActiveCredentialByBearer = vi.fn()
const mockGetWorkThreadByChannelId = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()

vi.mock("../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    withD1Retry: (op: () => unknown) => op(),
    queries: {
      ...actual.queries,
      session: {
        ...actual.queries.session,
        getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args),
      },
      communityAttachment: {
        ...actual.queries.communityAttachment,
        getReadableAttachmentById: (...args: unknown[]) => mockGetReadableAttachmentById(...args),
      },
      communityMachine: {
        ...actual.queries.communityMachine,
        findActiveAgentRunnerKeyByBearer: (...args: unknown[]) =>
          mockFindActiveAgentRunnerKeyByBearer(...args),
        findActiveCredentialByBearer: (...args: unknown[]) =>
          mockFindActiveCredentialByBearer(...args),
      },
      communityWorkThread: {
        ...actual.queries.communityWorkThread,
        getWorkThreadByChannelId: (...args: unknown[]) => mockGetWorkThreadByChannelId(...args),
      },
      user: {
        ...actual.queries.user,
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
      },
    },
  }
})

import { app } from "../app"
import { API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE } from "../services/attachment-media"

const SECRET = "attachments-route-test-secret"

function humanCookie(token = "human_tok"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(): ApiEnv {
  return {
    DB: {} as D1Database,
    COMMUNITY_MEDIA: {
      get: (...args: unknown[]) => mockR2Get(...args),
      head: (...args: unknown[]) => mockR2Head(...args),
    } as unknown as R2Bucket,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
}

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
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "u1",
      email: "u@test.local",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "o_1",
      machineId: "m_1",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: true },
    })
    mockGetUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
  })

  it("routes POST /api/community/channels/:id/attachments to the upload handler (requires contract header for human callers)", async () => {
    const res = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments",
      {
        method: "POST",
        headers: { Cookie: humanCookie() },
      },
      makeEnv(),
    )
    expect(res.status).toBe(400)
  })

  it("returns enumeration-safe 404 when unreadable or missing", async () => {
    mockGetReadableAttachmentById.mockResolvedValue(null)
    const res = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1",
      { headers: { Authorization: "Bearer crk_abc" } },
      makeEnv(),
    )
    expect(res.status).toBe(404)
    expect(res.headers.get("Cache-Control")).toBe("private, no-store")
    await expect(res.json()).resolves.toEqual({ error: "attachment not found" })
    expect(mockR2Get).not.toHaveBeenCalled()
  })

  it("serves human inline image with immutable cache, ETag, and strips Cookie from Vary", async () => {
    mockGetReadableAttachmentById.mockResolvedValue(persistedRow())
    mockR2Get.mockResolvedValue(r2Object())

    const res = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1",
      { headers: { Cookie: humanCookie() } },
      makeEnv(),
    )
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
    mockGetReadableAttachmentById.mockResolvedValue(persistedRow())
    mockR2Get.mockImplementationOnce(async (_key: string, options?: R2GetOptions) => {
      expect(options?.onlyIf).toBeInstanceOf(Headers)
      expect((options?.onlyIf as Headers).get("if-none-match")).toBe('"etag-v1"')
      return { httpEtag: '"etag-v1"', size: 10, httpMetadata: {} }
    })

    const res = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1",
      { headers: { Cookie: humanCookie(), "If-None-Match": '"etag-v1"' } },
      makeEnv(),
    )
    expect(res.status).toBe(304)
    expect(res.headers.get("ETag")).toBe('"etag-v1"')
    expect(res.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(res.headers.get("Vary")).toContain("Authorization")
    expect(res.body).toBeNull()
  })

  it("serves bot raw download with RFC 5987 X-Alook-Filename and ignores Range", async () => {
    const bytes = Uint8Array.from({ length: 10 }, (_, idx) => idx)
    mockGetReadableAttachmentById.mockResolvedValue(
      persistedRow({ filename: "€€.mp4", contentType: "video/mp4" }),
    )
    mockR2Get.mockResolvedValue(r2Object({}, bytes))

    const res = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1",
      { headers: { Authorization: "Bearer crk_abc", Range: "bytes=2-4" } },
      makeEnv(),
    )
    expect(res.status).toBe(200)
    expect(mockR2Get).toHaveBeenCalledWith("channel/c_row/uuid/a.png")
    expect(decodeURIComponent(res.headers.get("X-Alook-Filename")!)).toBe("€€.mp4")
    expect(res.headers.get("Content-Range")).toBeNull()
    expect(res.headers.get("Cache-Control")).toBeNull()
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes)
  })

  it("serves human audio/video 206 byte ranges with 4 MiB cap, HEAD fallback, and 416 errors", async () => {
    const bytes = Uint8Array.from({ length: 10 }, (_, idx) => idx)
    mockGetReadableAttachmentById.mockResolvedValue(
      persistedRow({ filename: "clip.mp4", contentType: "video/mp4", size: 10 }),
    )
    mockR2Get.mockImplementationOnce(async (_key: string, options?: R2GetOptions) => {
      const range = options?.range as { offset: number; length: number }
      return r2Object({}, bytes.slice(range.offset, range.offset + range.length))
    })

    const res206 = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1",
      { headers: { Cookie: humanCookie(), Range: "bytes=2-5" } },
      makeEnv(),
    )
    expect(res206.status).toBe(206)
    expect(res206.headers.get("Content-Range")).toBe("bytes 2-5/10")
    expect(res206.headers.get("Content-Length")).toBe("4")
    expect(res206.headers.get("Accept-Ranges")).toBe("bytes")
    expect(new Uint8Array(await res206.arrayBuffer())).toEqual(bytes.slice(2, 6))

    const res416 = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1",
      { headers: { Cookie: humanCookie(), Range: "bytes=99-" } },
      makeEnv(),
    )
    expect(res416.status).toBe(416)
    expect(res416.headers.get("Cache-Control")).toBe("private, no-store")
    expect(res416.headers.get("Content-Range")).toBe("bytes */10")

    mockGetReadableAttachmentById.mockResolvedValue(
      persistedRow({ filename: "clip.mov", contentType: "video/quicktime", size: null }),
    )
    mockR2Head.mockResolvedValueOnce({ size: 10 })
    mockR2Get.mockResolvedValueOnce(r2Object({}, bytes.slice(4, 7)))
    const resHead = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1",
      { headers: { Cookie: humanCookie(), Range: "bytes=4-6" } },
      makeEnv(),
    )
    expect(resHead.status).toBe(206)
    expect(mockR2Head).toHaveBeenCalledWith("channel/c_row/uuid/a.png")
    expect(resHead.headers.get("Content-Range")).toBe("bytes 4-6/10")
  })

  it("serves sandboxed HTML preview for human iframe callers and validates metadata, type, size, and viewport units", async () => {
    const iframeHeaders = {
      Cookie: humanCookie(),
      "Sec-Fetch-Dest": "iframe",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "same-origin",
    }

    const blockedNoHeaders = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1?preview=html&v=1",
      { headers: { Cookie: humanCookie() } },
      makeEnv(),
    )
    expect(blockedNoHeaders.status).toBe(403)
    expect(blockedNoHeaders.headers.get("Cache-Control")).toBe("private, no-store")
    expect(blockedNoHeaders.headers.get("Vary")).toContain("Sec-Fetch-Dest")
    expect(blockedNoHeaders.headers.get("Vary")).toContain("Sec-Fetch-Mode")
    expect(blockedNoHeaders.headers.get("Vary")).toContain("Sec-Fetch-Site")
    expect(mockGetReadableAttachmentById).not.toHaveBeenCalled()

    mockGetReadableAttachmentById.mockResolvedValue(
      persistedRow({ filename: "doc.html", contentType: "text/html", size: 64 }),
    )
    mockR2Get.mockResolvedValueOnce(
      r2Object({}, new TextEncoder().encode("<!doctype html><html><body>Hello</body></html>")),
    )

    const preview = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1?preview=html&v=1",
      { headers: iframeHeaders },
      makeEnv(),
    )
    expect(preview.status).toBe(200)
    expect(preview.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
    expect(preview.headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts")
    expect(preview.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(preview.headers.get("Vary")).toContain("Sec-Fetch-Dest")
    expect(preview.headers.get("Vary")).toContain("Sec-Fetch-Mode")
    expect(preview.headers.get("Vary")).toContain("Sec-Fetch-Site")
    expect(await preview.text()).toContain("alook-html-ready")

    mockGetReadableAttachmentById.mockResolvedValue(
      persistedRow({ filename: "photo.png", contentType: "image/png", size: 64 }),
    )
    const unsupported = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1?preview=html",
      { headers: iframeHeaders },
      makeEnv(),
    )
    expect(unsupported.status).toBe(415)
    expect(unsupported.headers.get("Cache-Control")).toBe("private, no-store")

    mockGetReadableAttachmentById.mockResolvedValue(
      persistedRow({ filename: "vh.html", contentType: "text/html", size: 64 }),
    )
    mockR2Get.mockResolvedValueOnce(
      r2Object({}, new TextEncoder().encode("<style>body{height:100vh}</style>")),
    )
    const vhRejected = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1?preview=html",
      { headers: iframeHeaders },
      makeEnv(),
    )
    expect(vhRejected.status).toBe(422)
    expect(vhRejected.headers.get("Cache-Control")).toBe("private, no-store")
  })

  it("streams attachments over 8 MiB and cancels locked reader on request abort", async () => {
    const largeSize = 9 * 1024 * 1024
    const cancel = vi.fn()
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(0))
    mockGetReadableAttachmentById.mockResolvedValue(
      persistedRow({ filename: "movie.mp4", contentType: "video/mp4", size: largeSize }),
    )
    mockR2Get.mockResolvedValueOnce(
      r2Object({
        size: largeSize,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]))
          },
          cancel,
        }),
        arrayBuffer,
      }),
    )

    const ac = new AbortController()
    const res = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1",
      { headers: { Cookie: humanCookie() }, signal: ac.signal },
      makeEnv(),
    )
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
    mockGetReadableAttachmentById.mockResolvedValue(persistedRow())
    mockR2Get.mockResolvedValueOnce(r2Object({ httpEtag: '"thumb-v1"' }, jpeg))

    const ok = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1/thumbnail",
      { headers: { Cookie: humanCookie() } },
      makeEnv(),
    )
    expect(ok.status).toBe(200)
    expect(ok.headers.get("Content-Type")).toBe("image/jpeg")
    expect(ok.headers.get("Content-Disposition")).toBe("inline")
    expect(ok.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(ok.headers.get("ETag")).toBe('"thumb-v1"')
    expect(ok.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(ok.headers.get("Vary")).toContain("Authorization")
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(jpeg)

    mockR2Get.mockResolvedValueOnce({ httpEtag: '"thumb-v1"', size: 3, httpMetadata: {} })
    const notMod = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1/thumbnail",
      { headers: { Cookie: humanCookie(), "If-None-Match": '"thumb-v1"' } },
      makeEnv(),
    )
    expect(notMod.status).toBe(304)
    expect(notMod.headers.get("ETag")).toBe('"thumb-v1"')

    mockGetReadableAttachmentById.mockResolvedValueOnce(persistedRow({ thumbnailR2Key: null }))
    const noThumb = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1/thumbnail",
      { headers: { Cookie: humanCookie() } },
      makeEnv(),
    )
    expect(noThumb.status).toBe(404)
    expect(noThumb.headers.get("Cache-Control")).toBe("private, no-store")

    mockGetReadableAttachmentById.mockResolvedValueOnce(persistedRow())
    mockR2Get.mockResolvedValueOnce(null)
    const missingR2 = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1/thumbnail",
      { headers: { Cookie: humanCookie() } },
      makeEnv(),
    )
    expect(missingR2.status).toBe(502)

    mockGetReadableAttachmentById.mockResolvedValueOnce(persistedRow())
    const preAborted = new AbortController()
    preAborted.abort()
    const aborted = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1/thumbnail",
      { headers: { Cookie: humanCookie() }, signal: preAborted.signal },
      makeEnv(),
    )
    expect(aborted.status).toBe(499)
    expect(aborted.headers.get("Cache-Control")).toBe("private, no-store")
  })

  it("cancels unconsumed R2 body streams on HEAD requests for download and thumbnail without buffering", async () => {
    const downloadCancel = vi.fn(async () => undefined)
    const downloadArrayBuffer = vi.fn(async () => new ArrayBuffer(0))
    mockGetReadableAttachmentById.mockResolvedValue(persistedRow())
    mockR2Get.mockResolvedValueOnce(
      r2Object({
        body: new ReadableStream({ cancel: downloadCancel }),
        arrayBuffer: downloadArrayBuffer,
      }),
    )

    const headDownload = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1",
      { method: "HEAD", headers: { Cookie: humanCookie() } },
      makeEnv(),
    )
    expect(headDownload.status).toBe(200)
    expect(headDownload.headers.get("Content-Type")).toBe("image/png")
    expect(headDownload.headers.get("Content-Length")).toBe("10")
    expect(headDownload.headers.get("ETag")).toBe('"etag-v1"')
    expect(downloadCancel).toHaveBeenCalledOnce()
    expect(downloadArrayBuffer).not.toHaveBeenCalled()

    const thumbCancel = vi.fn(async () => undefined)
    const thumbArrayBuffer = vi.fn(async () => new ArrayBuffer(0))
    mockR2Get.mockResolvedValueOnce(
      r2Object({
        httpEtag: '"thumb-head"',
        body: new ReadableStream({ cancel: thumbCancel }),
        arrayBuffer: thumbArrayBuffer,
      }),
    )

    const headThumb = await app.request(
      "https://alook.ai/api/community/channels/c1/attachments/att_1/thumbnail",
      { method: "HEAD", headers: { Cookie: humanCookie() } },
      makeEnv(),
    )
    expect(headThumb.status).toBe(200)
    expect(headThumb.headers.get("Content-Type")).toBe("image/jpeg")
    expect(headThumb.headers.get("ETag")).toBe('"thumb-head"')
    expect(thumbCancel).toHaveBeenCalledOnce()
    expect(thumbArrayBuffer).not.toHaveBeenCalled()
  })

  it("allows work-thread machine actors on attachment downloads scoped to their thread and blocks thumbnails", async () => {
    mockFindActiveCredentialByBearer.mockResolvedValue({
      userId: "u1",
      machineId: "m_1",
    })
    mockGetWorkThreadByChannelId.mockResolvedValue({
      channelId: "wt_dl_1",
      ownerUserId: "u1",
      machineId: "m_1",
    })
    const payload = new TextEncoder().encode("work-thread-secret")
    mockGetReadableAttachmentById.mockResolvedValueOnce(
      persistedRow({
        id: "att_wt_1",
        filename: "report.txt",
        contentType: "text/plain",
        size: payload.byteLength,
      }),
    )
    mockR2Get.mockResolvedValueOnce(r2Object({}, payload))

    const ok = await app.request(
      "https://alook.ai/api/community/channels/wt_dl_1/attachments/att_wt_1",
      {
        headers: {
          Authorization: "Bearer cmk_valid",
          [WORK_THREAD_HEADER]: "wt_dl_1",
        },
      },
      makeEnv(),
    )
    expect(ok.status).toBe(200)
    expect(ok.headers.get("X-Alook-Filename")).toBe("report.txt")
    expect(await ok.text()).toBe("work-thread-secret")
    expect(mockGetReadableAttachmentById).toHaveBeenCalledWith(
      expect.anything(),
      "att_wt_1",
      "u1",
    )

    mockGetReadableAttachmentById.mockResolvedValueOnce(null)
    const unreadable = await app.request(
      "https://alook.ai/api/community/channels/wt_dl_1/attachments/att_other",
      {
        headers: {
          Authorization: "Bearer cmk_valid",
          [WORK_THREAD_HEADER]: "wt_dl_1",
        },
      },
      makeEnv(),
    )
    expect(unreadable.status).toBe(404)

    const thumbBlocked = await app.request(
      "https://alook.ai/api/community/channels/wt_dl_1/attachments/att_wt_1/thumbnail",
      {
        headers: {
          Authorization: "Bearer cmk_valid",
          [WORK_THREAD_HEADER]: "wt_dl_1",
        },
      },
      makeEnv(),
    )
    expect(thumbBlocked.status).toBe(403)
  })

  it("returns private immutable cache + ETag + 304 and stored thumbnail Content-Type for displayMode=sticker", async () => {
    const stickerBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    mockGetReadableAttachmentById.mockResolvedValueOnce(
      persistedRow({
        id: "att_sticker",
        filename: "wave.gif",
        contentType: "image/gif",
        displayMode: "sticker",
        size: stickerBytes.byteLength,
        thumbnailR2Key: "meme-thumbnails/u1/k1",
      }),
    )
    mockR2Get.mockResolvedValueOnce(r2Object({ httpEtag: '"sticker-etag"' }, stickerBytes))

    const okRes = await app.request(
      "https://alook.ai/api/community/channels/memes/attachments/att_sticker",
      { headers: { Cookie: humanCookie() } },
      makeEnv(),
    )
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(okRes.headers.get("Cache-Control")).not.toContain("public")
    expect(okRes.headers.get("ETag")).toBe('"sticker-etag"')

    mockGetReadableAttachmentById.mockResolvedValueOnce(
      persistedRow({
        id: "att_sticker",
        filename: "wave.gif",
        contentType: "image/gif",
        displayMode: "sticker",
        thumbnailR2Key: "meme-thumbnails/u1/k1",
      }),
    )
    mockR2Get.mockResolvedValueOnce({
      size: 6,
      httpEtag: '"sticker-etag"',
      httpMetadata: { contentType: "image/webp" },
    })

    const notModifiedThumb = await app.request(
      "https://alook.ai/api/community/channels/memes/attachments/att_sticker/thumbnail",
      { headers: { Cookie: humanCookie(), "If-None-Match": '"sticker-etag"' } },
      makeEnv(),
    )
    expect(notModifiedThumb.status).toBe(304)
    expect(notModifiedThumb.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(notModifiedThumb.headers.get("ETag")).toBe('"sticker-etag"')

    mockGetReadableAttachmentById.mockResolvedValueOnce(
      persistedRow({
        id: "att_sticker",
        filename: "wave.gif",
        contentType: "image/gif",
        displayMode: "sticker",
        thumbnailR2Key: "meme-thumbnails/u1/k1",
      }),
    )
    mockR2Get.mockResolvedValueOnce(
      r2Object({ httpEtag: '"thumb-etag"', httpMetadata: { contentType: "image/webp" } }, stickerBytes),
    )

    const thumbRes = await app.request(
      "https://alook.ai/api/community/channels/memes/attachments/att_sticker/thumbnail",
      { headers: { Cookie: humanCookie() } },
      makeEnv(),
    )
    expect(thumbRes.status).toBe(200)
    expect(thumbRes.headers.get("Content-Type")).toBe("image/webp")
    expect(thumbRes.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'")
    expect(thumbRes.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(thumbRes.headers.get("ETag")).toBe('"thumb-etag"')

    // Disallowed thumbnail httpMetadata contentType (e.g. text/html or image/svg+xml) falls back to image/jpeg + sandbox CSP
    mockGetReadableAttachmentById.mockResolvedValueOnce(
      persistedRow({
        id: "att_sticker",
        filename: "wave.gif",
        contentType: "image/gif",
        displayMode: "sticker",
        thumbnailR2Key: "meme-thumbnails/u1/k1",
      }),
    )
    mockR2Get.mockResolvedValueOnce(
      r2Object({ httpEtag: '"thumb-bad"', httpMetadata: { contentType: "image/svg+xml" } }, stickerBytes),
    )

    const sanitizedThumb = await app.request(
      "https://alook.ai/api/community/channels/memes/attachments/att_sticker/thumbnail",
      { headers: { Cookie: humanCookie() } },
      makeEnv(),
    )
    expect(sanitizedThumb.status).toBe(200)
    expect(sanitizedThumb.headers.get("Content-Type")).toBe("image/jpeg")
    expect(sanitizedThumb.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'")
  })
})
