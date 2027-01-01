import { BUILTIN_MEMES, BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { makeD1Error } from "@alook/shared/db/resilience-testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { groupAttachments } from "../services/member-dto"
import type { ApiEnv } from "../types"
import {
  makeExecutionCtx,
  makeMockDbServices,
  makeSignedSessionCookie,
  mockSharedDbQueries,
} from "./route-test-helpers"

const mockCheckRateLimit = vi.fn()
const mockR2Get = vi.fn()
const mockR2Put = vi.fn()
const mockR2Delete = vi.fn()

vi.mock("../services/db", () => makeMockDbServices())
vi.mock("../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityAttachment: {
    getReadableAttachmentById: vi.fn(),
    listByMessageIds: vi.fn(),
  },
  communityMessage: {
    createMessage: vi.fn(),
  },
  communityMeme: {
    listUserMemes: vi.fn(),
    getUserMemeByOwnerAndHash: vi.fn(),
    countUserMemes: vi.fn(),
    createUserMemeWithAttachment: vi.fn(),
    deleteUserMeme: vi.fn(),
    touchUserMemesLastUsed: vi.fn(),
  },
  reliability: {
    findReferencedAttachmentMediaKeys: vi.fn(),
    enqueuePendingMediaCleanupKeys: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { Hono } from "hono"
import { privateMediaResponseCacheMiddleware } from "../middleware/private-media-cache"
import { app } from "../app"
import { createCommunityMessage } from "../services/message-create"

const SECRET = "memes-route-test-secret"
const MEMES_URL = "https://alook.ai/api/community/memes"
const humanCookie = (token = "human_tok") => makeSignedSessionCookie(SECRET, token)

function makeAnimatedWebp(width = 160, height = 120): Uint8Array {
  const bytes = new Uint8Array(30)
  bytes.set([0x52, 0x49, 0x46, 0x46], 0)
  bytes[4] = 22
  bytes.set([0x57, 0x45, 0x42, 0x50], 8)
  bytes.set([0x56, 0x50, 0x38, 0x58], 12)
  bytes[16] = 10
  bytes[20] = 0x02
  const w = width - 1
  const h = height - 1
  bytes[24] = w & 0xff
  bytes[25] = (w >>> 8) & 0xff
  bytes[26] = (w >>> 16) & 0xff
  bytes[27] = h & 0xff
  bytes[28] = (h >>> 8) & 0xff
  bytes[29] = (h >>> 16) & 0xff
  return bytes
}

function makePng(width = 64, height = 64, colorType = 6): Uint8Array {
  const bytes = new Uint8Array(26)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8)
  bytes[16] = (width >>> 24) & 0xff
  bytes[17] = (width >>> 16) & 0xff
  bytes[18] = (width >>> 8) & 0xff
  bytes[19] = width & 0xff
  bytes[20] = (height >>> 24) & 0xff
  bytes[21] = (height >>> 16) & 0xff
  bytes[22] = (height >>> 8) & 0xff
  bytes[23] = height & 0xff
  bytes[24] = 8
  bytes[25] = colorType
  return bytes
}

function makeJpeg(width = 64, height = 64): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >>> 8) & 0xff, height & 0xff,
    (width >>> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0x00,
    0xff, 0xd9,
  ])
}

function makeEnv(extra?: Record<string, unknown>): ApiEnv {
  return {
    DB: {} as D1Database,
    COMMUNITY_MEDIA: {
      get: (...args: unknown[]) => mockR2Get(...args),
      put: (...args: unknown[]) => mockR2Put(...args),
      delete: (...args: unknown[]) => mockR2Delete(...args),
    } as unknown as R2Bucket,
    BETTER_AUTH_SECRET: SECRET,
    ...extra,
  } as ApiEnv
}

function baseHeaders(extra: Record<string, string> = {}) {
  return {
    Cookie: humanCookie(),
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    ...extra,
  }
}

function makeR2Body(bytes: Uint8Array, extra: Record<string, unknown> = {}) {
  return {
    size: bytes.byteLength,
    body: new Response(bytes).body,
    arrayBuffer: async () => bytes.slice().buffer,
    ...extra,
  }
}

function makeCreatedMemeRow(
  id: string,
  attachmentId: string,
  input: Record<string, unknown>,
  createdAt = 5_000,
) {
  return {
    kind: "created" as const,
    row: {
      id,
      ownerUserId: input.ownerUserId,
      attachmentId,
      sourceHash: input.sourceHash,
      tag: input.tag ?? "",
      lastUsedAt: null,
      createdAt,
      r2Key: input.r2Key,
      thumbnailR2Key: input.thumbnailR2Key,
      filename: input.filename,
      contentType: input.contentType,
      size: input.size,
      width: input.width,
      height: input.height,
      displayMode: "sticker",
    },
  }
}

function makeForm(file: [Uint8Array, string, string], thumb?: [Uint8Array, string, string]) {
  const form = new FormData()
  form.append("file", new File([new Uint8Array(file[0])], file[1], { type: file[2] }))
  if (thumb) {
    form.append("thumbnail", new File([new Uint8Array(thumb[0])], thumb[1], { type: thumb[2] }))
  }
  return form
}

function memeReq(
  path = "",
  opts: {
    method?: string
    headers?: Record<string, string>
    json?: unknown
    body?: BodyInit
    env?: ApiEnv
    ctx?: ExecutionContext
    auth?: boolean
  } = {},
) {
  const headers = opts.auth === false
    ? { ...opts.headers }
    : baseHeaders({
        ...(opts.json !== undefined ? { "content-type": "application/json" } : {}),
        ...opts.headers,
      })
  const init: RequestInit = {
    method: opts.method ?? "GET",
    headers,
    ...(opts.json !== undefined ? { body: JSON.stringify(opts.json) } : opts.body ? { body: opts.body } : {}),
  }
  const url = `${MEMES_URL}${path}`
  const env = opts.env ?? makeEnv()
  return opts.ctx ? app.fetch(new Request(url, init), env, opts.ctx) : app.request(url, init, env)
}

describe("community/memes routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "u1",
      email: "u1@test.local",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    mockR2Put.mockImplementation(
      async (_key: string, value: Uint8Array, opts?: { sha256?: string }) => ({
        size: value.byteLength,
        checksums: opts?.sha256 ? { sha256: Buffer.from(opts.sha256, "hex") } : {},
      }),
    )
    mockR2Delete.mockResolvedValue(undefined)
    q.reliability.findReferencedAttachmentMediaKeys.mockResolvedValue(new Set())
    q.reliability.enqueuePendingMediaCleanupKeys.mockResolvedValue(1)
  })

  it("lists memes for the authenticated user via GET /api/community/memes", async () => {
    q.communityMeme.listUserMemes.mockResolvedValueOnce([
      {
        id: "m1",
        ownerUserId: "u1",
        attachmentId: "att_m1",
        sourceHash: "h".repeat(64),
        tag: "cat",
        lastUsedAt: 9_000,
        createdAt: 1_000,
        r2Key: "memes/u1/k1",
        thumbnailR2Key: "meme-thumbnails/u1/k1",
        filename: "cat.webp",
        contentType: "image/webp",
        size: 1234,
        width: 160,
        height: 120,
        displayMode: "sticker",
      },
    ])

    const { ctx } = makeExecutionCtx()
    const res = await memeReq("", { ctx })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      memes: [
        {
          id: "m1",
          attachmentId: "att_m1",
          contentType: "image/webp",
          size: 1234,
          width: 160,
          height: 120,
          url: "/api/community/channels/memes/attachments/att_m1",
          thumbnailUrl: "/api/community/channels/memes/attachments/att_m1/thumbnail",
          displayMode: "sticker",
          sourceHash: "h".repeat(64),
          lastUsedAt: 9_000,
          createdAt: 1_000,
        },
      ],
    })
  })

  it("collects a readable animated WebP attachment with same-bucket R2 copy and dedupes idempotently", async () => {
    const webp = makeAnimatedWebp(160, 120)
    const pngThumb = makePng(64, 64)
    q.communityAttachment.getReadableAttachmentById.mockResolvedValueOnce({
      id: "src_att_1",
      uploaderId: "other_user",
      r2Key: "attachments/sha256/src",
      thumbnailR2Key: "attachment-thumbnails/sha256/src-thumb",
      filename: "dance.webp",
      contentType: "image/webp",
      size: webp.byteLength,
      width: 160,
      height: 120,
      displayMode: null,
    })
    mockR2Get
      .mockResolvedValueOnce(makeR2Body(webp))
      .mockResolvedValueOnce(makeR2Body(pngThumb))
    q.communityMeme.getUserMemeByOwnerAndHash.mockResolvedValue(null)
    q.communityMeme.countUserMemes.mockResolvedValueOnce(5)
    q.communityMeme.createUserMemeWithAttachment.mockImplementationOnce(async (_db, input) =>
      makeCreatedMemeRow("meme_new", "att_copy_1", input),
    )

    const { ctx } = makeExecutionCtx()
    const writeDataPoint = vi.fn()
    const res = await memeReq("", {
      method: "POST",
      json: { sourceAttachmentId: "src_att_1" },
      env: makeEnv({ ANALYTICS: { writeDataPoint } }),
      ctx,
    })
    expect(res.status).toBe(201)
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["feature", "feature.use", "u1", "meme_library", "sticker_meme"]),
    }))

    // Opted-out user must not emit feature.use WAE event
    const deniedWrite = vi.fn()
    q.communityAttachment.getReadableAttachmentById.mockResolvedValueOnce({
      id: "src_att_1",
      uploaderId: "other_user",
      r2Key: "attachments/source/src_att_1.webp",
      thumbnailR2Key: null,
      filename: "wave.webp",
      contentType: "image/webp",
      size: webp.byteLength,
      width: 160,
      height: 120,
      displayMode: null,
    })
    mockR2Get.mockResolvedValueOnce(makeR2Body(webp))
    q.communityMeme.getUserMemeByOwnerAndHash.mockResolvedValueOnce({
      id: "meme_new",
      ownerUserId: "u1",
      attachmentId: "att_copy_1",
      contentHash: "h1",
      lastUsedAt: null,
      createdAt: 5_000,
      r2Key: "attachments/sha256/h1",
      thumbnailR2Key: null,
      filename: "wave.webp",
      contentType: "image/webp",
      size: webp.byteLength,
      width: 160,
      height: 120,
      displayMode: "sticker",
    })
    const deniedRes = await memeReq("", {
      method: "POST",
      headers: { Cookie: `${humanCookie()}; alook_analytics_consent=v1.denied` },
      json: { sourceAttachmentId: "src_att_1" },
      env: makeEnv({ ANALYTICS: { writeDataPoint: deniedWrite } }),
      ctx,
    })
    expect(deniedRes.status).toBe(200)
    expect(deniedWrite).not.toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["feature", "feature.use"]),
    }))
    const body = (await res.json()) as { meme: Record<string, unknown>; deduped: boolean }
    expect(body.deduped).toBe(false)
    expect(body.meme).toMatchObject({
      id: "meme_new",
      attachmentId: "att_copy_1",
      contentType: "image/webp",
      width: 160,
      height: 120,
      displayMode: "sticker",
      url: "/api/community/channels/memes/attachments/att_copy_1",
      thumbnailUrl: "/api/community/channels/memes/attachments/att_copy_1/thumbnail",
    })
    expect(mockR2Put).toHaveBeenCalledTimes(2)
    expect(mockR2Put.mock.calls[0]![0]).toMatch(/^attachments\/sha256\/[0-9a-f]{64}$/)
    expect(mockR2Put.mock.calls[1]![0]).toMatch(/^attachment-thumbnails\/sha256\/[0-9a-f]{64}$/)
  })

  it("drops JPEG thumbnail when collecting any PNG while preserving JPEG thumbnail for JPEG and non-JPEG thumbnails for PNG", async () => {
    const jpegThumb = makeJpeg(64, 64)
    const pngThumb = makePng(64, 64, 6)
    const runCollect = async (
      id: string,
      bytes: Uint8Array,
      filename: string,
      contentType: string,
      thumbBytes = jpegThumb,
    ) => {
      q.communityAttachment.getReadableAttachmentById.mockResolvedValueOnce({
        id,
        uploaderId: "other_user",
        r2Key: `attachments/sha256/${id}`,
        thumbnailR2Key: `attachment-thumbnails/sha256/${id}-thumb`,
        filename,
        contentType,
        size: bytes.byteLength,
        width: 512,
        height: 512,
        displayMode: null,
      })
      mockR2Get
        .mockResolvedValueOnce(makeR2Body(bytes))
        .mockResolvedValueOnce(makeR2Body(thumbBytes))
      q.communityMeme.getUserMemeByOwnerAndHash.mockResolvedValueOnce(null)
      q.communityMeme.countUserMemes.mockResolvedValueOnce(1)
      q.communityMeme.createUserMemeWithAttachment.mockImplementationOnce(async (_db, input) =>
        makeCreatedMemeRow(`meme_${id}`, `att_${id}`, { ...input, tag: "" }),
      )
      const { ctx } = makeExecutionCtx()
      const res = await memeReq("", { method: "POST", json: { sourceAttachmentId: id }, ctx })
      expect(res.status).toBe(201)
      return (await res.json()) as { meme: { thumbnailUrl: string | null } }
    }

    const rgbaRes = await runCollect("rgba_png", makePng(512, 512, 6), "cutout.png", "image/png")
    expect(rgbaRes.meme.thumbnailUrl).toBeNull()

    const rgbRes = await runCollect("rgb_png", makePng(512, 512, 2), "rgb.png", "image/png")
    expect(rgbRes.meme.thumbnailUrl).toBeNull()

    const pngWithPngThumb = await runCollect(
      "png_thumb",
      makePng(512, 512, 6),
      "alpha.png",
      "image/png",
      pngThumb,
    )
    expect(pngWithPngThumb.meme.thumbnailUrl).toBe(
      "/api/community/channels/memes/attachments/att_png_thumb/thumbnail",
    )

    const jpgRes = await runCollect("static_jpg", makeJpeg(512, 512), "photo.jpg", "image/jpeg")
    expect(jpgRes.meme.thumbnailUrl).toBe(
      "/api/community/channels/memes/attachments/att_static_jpg/thumbnail",
    )
  })

  it("uploads a meme via multipart/form-data and rejects spoofed SVG or >2MiB payloads", async () => {
    const { ctx } = makeExecutionCtx()
    const badRes = await memeReq("", {
      method: "POST",
      body: makeForm([new TextEncoder().encode("<svg/>"), "bad.webp", "image/webp"]),
      ctx,
    })
    expect(badRes.status).toBe(400)

    q.communityMeme.getUserMemeByOwnerAndHash.mockResolvedValueOnce(null)
    q.communityMeme.countUserMemes.mockResolvedValueOnce(0)
    q.communityMeme.createUserMemeWithAttachment.mockImplementationOnce(async (_db, input) =>
      makeCreatedMemeRow("meme_up", "att_up", { ...input, tag: "" }, 6_000),
    )

    const okRes = await memeReq("", {
      method: "POST",
      body: makeForm(
        [makeAnimatedWebp(128, 96), "ok.webp", "image/webp"],
        [makePng(64, 48), "thumb.png", "image/png"],
      ),
      ctx,
    })
    expect(okRes.status).toBe(201)
    const body = (await okRes.json()) as { meme: Record<string, unknown>; deduped: boolean }
    expect(body.deduped).toBe(false)
    expect(body.meme).toMatchObject({
      id: "meme_up",
      width: 128,
      height: 96,
      contentType: "image/webp",
      displayMode: "sticker",
    })
  })

  it("deletes meme and schedules R2 cleanup via DELETE", async () => {
    const { ctx, flush } = makeExecutionCtx()
    q.communityMeme.deleteUserMeme.mockResolvedValueOnce({
      deleted: true,
      attachmentId: "att_m1",
      orphanedR2Keys: ["memes/u1/k1", "meme-thumbnails/u1/k1"],
    })
    const delRes = await memeReq("/m1", { method: "DELETE", ctx })
    expect(delRes.status).toBe(200)
    await expect(delRes.json()).resolves.toEqual({ deleted: true, id: "m1" })
    await flush()
    expect(mockR2Delete).toHaveBeenCalledWith(["memes/u1/k1", "meme-thumbnails/u1/k1"])
  })

  it("reuses content-addressed R2 keys via onlyIf+head and never deletes shared R2 objects on D1 or partial upload errors", async () => {
    const webp = makeAnimatedWebp(128, 128)
    const png = makePng(64, 64)

    // Case 1: D1 throws ambiguously AFTER commit -> content-addressed key is NEVER deleted
    q.communityMeme.getUserMemeByOwnerAndHash.mockResolvedValueOnce(null)
    q.communityMeme.countUserMemes.mockResolvedValueOnce(0)
    q.communityMeme.createUserMemeWithAttachment.mockRejectedValueOnce(new Error("D1_TRANSPORT_TIMEOUT"))

    const ctx1 = makeExecutionCtx()
    const res1 = await memeReq("", {
      method: "POST",
      body: makeForm([webp, "ok.webp", "image/webp"]),
      ctx: ctx1.ctx,
    })
    expect(res1.status).toBe(500)
    await ctx1.flush()
    expect(mockR2Delete).not.toHaveBeenCalled()
    expect(mockR2Put).toHaveBeenCalledWith(
      expect.stringMatching(/^attachments\/sha256\/[0-9a-f]{64}$/),
      expect.any(Uint8Array),
      expect.objectContaining({ onlyIf: { etagDoesNotMatch: "*" } }),
    )

    // Case 2: Pre-write partial R2 failure -> returns 500 without deleting shared main key
    q.communityMeme.getUserMemeByOwnerAndHash.mockResolvedValueOnce(null)
    q.communityMeme.countUserMemes.mockResolvedValueOnce(0)
    mockR2Put
      .mockImplementationOnce(async (_k: string, value: Uint8Array, opts?: { sha256?: string }) => ({
        size: value.byteLength,
        checksums: opts?.sha256 ? { sha256: Buffer.from(opts.sha256, "hex") } : {},
      }))
      .mockRejectedValueOnce(new Error("R2_THUMB_PUT_FAILED"))

    const ctx2 = makeExecutionCtx()
    const res2 = await memeReq("", {
      method: "POST",
      body: makeForm([webp, "ok2.webp", "image/webp"], [png, "thumb.png", "image/png"]),
      ctx: ctx2.ctx,
    })
    expect(res2.status).toBe(500)
    await ctx2.flush()
    expect(mockR2Delete).not.toHaveBeenCalled()

    // Case 3: Retryable D1 failure surfaces 503 + Retry-After via apiErrorHandler
    q.communityMeme.listUserMemes.mockRejectedValueOnce(makeD1Error("internal_error"))
    const res3 = await memeReq()
    expect(res3.status).toBe(503)
    expect(res3.headers.get("Retry-After")).toBe("1")
  })

  it("rejects oversized meme multipart requests before buffering 25MiB and works via app.request without ExecutionContext", async () => {
    const oversized = await memeReq("", {
      method: "POST",
      headers: {
        "content-type": "multipart/form-data; boundary=---test",
        "content-length": String(4 * 1024 * 1024),
      },
      body: "-----test--",
    })
    expect(oversized.status).toBe(413)

    q.communityMeme.deleteUserMeme.mockResolvedValueOnce({
      deleted: true,
      attachmentId: "att_m2",
      orphanedR2Keys: ["memes/u1/k2"],
    })
    const delNoCtx = await memeReq("/m2", { method: "DELETE" })
    expect(delNoCtx.status).toBe(200)
    await Promise.resolve()
    expect(mockR2Delete).toHaveBeenCalledWith(["memes/u1/k2"])
  })

  it("touches meme last_used_at in waitUntil only for human sticker sends and skips for bot sends", async () => {
    q.communityMessage.createMessage.mockResolvedValue({
      id: "msg_sticker_1",
      authorId: "bot_1",
      content: "",
      type: "default",
      mentionType: null,
      replyToId: null,
      embeds: null,
      createdAt: "2026-12-15T00:00:00.000Z",
      deletedAt: null,
      channelId: "ch_1",
      seq: 1,
      friendshipId: null,
      clientNonce: null,
      authorProfile: {
        name: "Actor",
        email: "actor@test.local",
        image: null,
        avatarVersion: 0,
        resourceProfile: {
          id: "actor_1",
          name: "Actor",
          discriminator: "0001",
          avatar: null,
          avatarVersion: 0,
        },
      },
    })
    q.communityAttachment.listByMessageIds.mockResolvedValue([
      {
        id: "att_st_1",
        targetId: "ch_1",
        filename: "wave.webp",
        r2Key: "attachments/sha256/abc",
        thumbnailR2Key: null,
        contentType: "image/webp",
        size: 100,
        width: 120,
        height: 120,
        displayMode: "sticker",
      },
    ])
    q.communityMeme.touchUserMemesLastUsed.mockResolvedValue(1)

    const sendSticker = async (authorId: string, authorKind: "bot" | "human") => {
      const exec = makeExecutionCtx()
      const res = await createCommunityMessage(
        { db: {} as never, env: makeEnv() as never, executionCtx: exec.ctx },
        {
          authorId,
          authorKind,
          target: { kind: "dm", channelId: "ch_1", otherUserId: "u_other" },
          body: { content: "" },
          attachmentIds: ["att_st_1"],
          deferBroadcast: true,
        },
      )
      expect(res.ok).toBe(true)
      await exec.flush()
    }

    await sendSticker("bot_1", "bot")
    expect(q.communityMeme.touchUserMemesLastUsed).not.toHaveBeenCalled()

    await sendSticker("u1", "human")
    expect(q.communityMeme.touchUserMemesLastUsed).toHaveBeenCalledWith(
      expect.anything(),
      "u1",
      ["att_st_1"],
      expect.any(Number),
    )
  })

  it("serves allowlisted builtin Alook WebP with immutable public cache, 304 ETag, falls back to legacy GIF with short cache, and rejects unknown slugs", async () => {
    const unknown = await memeReq("/builtin/not-real", { auth: false })
    expect(unknown.status).toBe(404)
    expect(mockR2Get).not.toHaveBeenCalled()

    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x16, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])
    const webpObj = () => makeR2Body(webp, {
      httpEtag: '"etag-cooking-webp"',
      httpMetadata: { contentType: "image/webp" },
    })
    mockR2Get.mockResolvedValueOnce(webpObj())
    const okRes = await memeReq("/builtin/alook-cooking?v=2", { auth: false })
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("content-type")).toBe("image/webp")
    expect(okRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect(okRes.headers.get("vary")).toBeNull()
    expect(okRes.headers.get("etag")).toBe('"etag-cooking-webp"')
    expect(okRes.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'")
    expect(okRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(mockR2Get).toHaveBeenCalledWith("builtin-memes/alook-cooking.webp")

    mockR2Get.mockResolvedValueOnce({ httpEtag: '"etag-cooking-webp"' })
    const notMod = await memeReq("/builtin/alook-cooking?v=2", {
      auth: false,
      headers: { "if-none-match": '"etag-cooking-webp"' },
    })
    expect(notMod.status).toBe(304)
    expect(notMod.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect(notMod.headers.get("vary")).toBeNull()

    // Revalidating with an old legacy .gif ETag once .webp exists returns 200 image/webp.
    mockR2Get.mockResolvedValueOnce(webpObj())
    const upgradedRes = await memeReq("/builtin/alook-cooking?v=2", {
      auth: false,
      headers: { "if-none-match": '"etag-cooking-gif"' },
    })
    expect(upgradedRes.status).toBe(200)
    expect(upgradedRes.headers.get("content-type")).toBe("image/webp")
    expect(upgradedRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect(upgradedRes.headers.get("etag")).toBe('"etag-cooking-webp"')

    // Fallback: when .webp is absent, serve legacy .gif with short 60s cache
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    mockR2Get.mockResolvedValueOnce(null).mockResolvedValueOnce(
      makeR2Body(gif, { httpEtag: '"etag-cooking-gif"', httpMetadata: { contentType: "image/gif" } }),
    )
    const fallbackRes = await memeReq("/builtin/alook-cooking?v=2", { auth: false })
    expect(fallbackRes.status).toBe(200)
    expect(fallbackRes.headers.get("content-type")).toBe("image/gif")
    expect(fallbackRes.headers.get("cache-control")).toBe("public, max-age=60")
    expect(fallbackRes.headers.get("etag")).toBe('"etag-cooking-gif"')
    expect(mockR2Get).toHaveBeenLastCalledWith("builtin-memes/alook-cooking.gif")

    // Fallback conditional 304 matches .gif ETag with max-age=60
    mockR2Get.mockResolvedValueOnce(null).mockResolvedValueOnce({ httpEtag: '"etag-cooking-gif"' })
    const fallbackNotMod = await memeReq("/builtin/alook-cooking?v=2", {
      auth: false,
      headers: { "if-none-match": '"etag-cooking-gif"' },
    })
    expect(fallbackNotMod.status).toBe(304)
    expect(fallbackNotMod.headers.get("cache-control")).toBe("public, max-age=60")
    expect(fallbackNotMod.headers.get("etag")).toBe('"etag-cooking-gif"')

    // Missing or mismatched ?v= serves short non-immutable cache
    mockR2Get.mockResolvedValueOnce(webpObj())
    const unversionedRes = await memeReq("/builtin/alook-cooking", { auth: false })
    expect(unversionedRes.status).toBe(200)
    expect(unversionedRes.headers.get("content-type")).toBe("image/webp")
    expect(unversionedRes.headers.get("cache-control")).toBe("public, max-age=60")

    mockR2Get.mockResolvedValueOnce(webpObj())
    const staleVersionRes = await memeReq("/builtin/alook-cooking?v=1", { auth: false })
    expect(staleVersionRes.status).toBe(200)
    expect(staleVersionRes.headers.get("cache-control")).toBe("public, max-age=60")

    // Missing both .webp and .gif returns 404
    mockR2Get.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    const missingRes = await memeReq("/builtin/alook-cooking?v=2", { auth: false })
    expect(missingRes.status).toBe(404)
  })

  it("blocks saving or uploading built-in memes as duplicate personal memes and rewrites built-in sticker URLs", async () => {
    const builtin = BUILTIN_MEMES[0]
    const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0x40, 0x01])
    const shared = await import("@alook/shared")
    const spy = vi.spyOn(shared, "findBuiltinMemeByHash").mockReturnValue(builtin)
    try {
      q.communityAttachment.getReadableAttachmentById.mockResolvedValueOnce({
        id: "att_sent_builtin",
        r2Key: `attachments/sha256/${builtin.sourceHash}`,
        thumbnailR2Key: null,
        filename: `${builtin.slug}.gif`,
        contentType: "image/gif",
        size: gifBytes.byteLength,
        width: 320,
        height: 320,
        displayMode: "sticker",
      })
      mockR2Get.mockResolvedValueOnce(makeR2Body(gifBytes))

      const expectedDedupe = {
        meme: null,
        deduped: true,
        builtin: true,
        builtinSlug: builtin.slug,
      }
      const collectRes = await memeReq("", {
        method: "POST",
        json: { sourceAttachmentId: "att_sent_builtin" },
      })
      expect(collectRes.status).toBe(200)
      await expect(collectRes.json()).resolves.toEqual(expectedDedupe)
      expect(q.communityMeme.createUserMemeWithAttachment).not.toHaveBeenCalled()
      expect(mockR2Put).not.toHaveBeenCalled()

      const uploadRes = await memeReq("", {
        method: "POST",
        body: makeForm([gifBytes, `${builtin.slug}.gif`, "image/gif"]),
      })
      expect(uploadRes.status).toBe(200)
      await expect(uploadRes.json()).resolves.toEqual(expectedDedupe)
      expect(q.communityMeme.createUserMemeWithAttachment).not.toHaveBeenCalled()
      expect(mockR2Put).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }

    const grouped = groupAttachments([
      {
        id: "att_builtin_chat",
        messageId: "msg_1",
        targetId: "ch_1",
        filename: `${builtin.slug}.gif`,
        r2Key: `attachments/sha256/${builtin.sourceHash}`,
        thumbnailR2Key: "attachment-thumbnails/sha256/ignored",
        contentType: "image/gif",
        size: 1234,
        width: 320,
        height: 320,
        displayMode: "sticker",
      },
      {
        id: "att_custom_chat",
        messageId: "msg_1",
        targetId: "ch_1",
        filename: "custom.webp",
        r2Key: `attachments/sha256/${"a".repeat(64)}`,
        thumbnailR2Key: null,
        contentType: "image/webp",
        size: 512,
        width: 200,
        height: 200,
        displayMode: "sticker",
      },
    ])
    expect(grouped.msg_1?.[0]).toMatchObject({
      id: "att_builtin_chat",
      url: builtin.url,
      thumbnailUrl: null,
    })
    expect(grouped.msg_1?.[1]).toMatchObject({
      id: "att_custom_chat",
      url: "/api/community/channels/memes/attachments/att_custom_chat",
    })
  })

  it("strips Set-Cookie while preserving public Cache-Control without Vary: Authorization", async () => {
    const publicMediaApp = new Hono()
      .use("*", privateMediaResponseCacheMiddleware as never)
      .get("/public-gif", () =>
        new Response("gif", {
          headers: {
            "Cache-Control": "public, max-age=31536000, immutable",
            "Set-Cookie": "sid=leak",
          },
        }),
      )
    const res = await publicMediaApp.request("https://alook.ai/public-gif")
    expect(res.status).toBe(200)
    expect(res.headers.get("set-cookie")).toBeNull()
    expect(res.headers.get("vary")).toBeNull()
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
  })

  it("strips Set-Cookie on private, no-store and error responses without altering Cache-Control or Vary", async () => {
    const privateMediaApp = new Hono()
      .use("*", privateMediaResponseCacheMiddleware as never)
      .get("/no-store-html", () =>
        new Response("<!doctype html><p>ok</p>", {
          headers: {
            "Cache-Control": "private, no-store",
            Vary: "Sec-Fetch-Dest, Cookie, Authorization",
            "Set-Cookie": "sid=leak-no-store",
          },
        }),
      )
      .get("/forbidden-html", () =>
        new Response("forbidden", {
          status: 403,
          headers: {
            "Set-Cookie": "sid=leak-error",
          },
        }),
      )

    const okRes = await privateMediaApp.request("https://alook.ai/no-store-html")
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("set-cookie")).toBeNull()
    expect(okRes.headers.get("cache-control")).toBe("private, no-store")
    expect(okRes.headers.get("vary")).toBe("Sec-Fetch-Dest, Cookie, Authorization")

    const errRes = await privateMediaApp.request("https://alook.ai/forbidden-html")
    expect(errRes.status).toBe(403)
    expect(errRes.headers.get("set-cookie")).toBeNull()
    expect(errRes.headers.get("cache-control")).toBe("private, no-store")
  })

  it("emits rate_limited and unsupported_content_type domain codes on POST /memes", async () => {
    const badType = await memeReq("", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "hi",
    })
    expect(badType.status).toBe(400)
    await expect(badType.json()).resolves.toMatchObject({ error: { domainCode: "unsupported_content_type" } })

    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 11 })
    const rlRes = await memeReq("", {
      method: "POST",
      json: { sourceAttachmentId: "att_1" },
    })
    expect(rlRes.status).toBe(429)
    await expect(rlRes.json()).resolves.toMatchObject({ error: { domainCode: "rate_limited" } })

    const webp = makeAnimatedWebp(128, 128)
    // Precheck limit reached -> 409 meme_limit_reached with params.max
    q.communityMeme.getUserMemeByOwnerAndHash.mockResolvedValueOnce(null)
    q.communityMeme.countUserMemes.mockResolvedValueOnce(500)
    const preLimit = await memeReq("", {
      method: "POST",
      body: makeForm([webp, "lim.webp", "image/webp"]),
    })
    expect(preLimit.status).toBe(409)
    await expect(preLimit.json()).resolves.toMatchObject({
      error: { domainCode: "meme_limit_reached", params: { max: expect.any(Number) } },
    })

    // uploader_missing -> 404 account_not_found
    q.communityMeme.getUserMemeByOwnerAndHash.mockResolvedValueOnce(null)
    q.communityMeme.countUserMemes.mockResolvedValueOnce(0)
    q.communityMeme.createUserMemeWithAttachment.mockResolvedValueOnce({ kind: "uploader_missing" })
    const noUploader = await memeReq("", {
      method: "POST",
      body: makeForm([webp, "u.webp", "image/webp"]),
    })
    expect(noUploader.status).toBe(404)
    await expect(noUploader.json()).resolves.toMatchObject({ error: { domainCode: "account_not_found" } })

    // Post-race limit reached without dedupe hit -> 409 meme_limit_reached
    q.communityMeme.getUserMemeByOwnerAndHash.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    q.communityMeme.countUserMemes.mockResolvedValueOnce(0)
    q.communityMeme.createUserMemeWithAttachment.mockResolvedValueOnce({ kind: "limit_reached" })
    const postLimit = await memeReq("", {
      method: "POST",
      body: makeForm([webp, "race.webp", "image/webp"]),
    })
    expect(postLimit.status).toBe(409)
    await expect(postLimit.json()).resolves.toMatchObject({ error: { domainCode: "meme_limit_reached" } })
  })
})
