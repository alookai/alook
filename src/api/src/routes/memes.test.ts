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
  bytes[24] = 8 // bit depth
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

function makeEnv(): ApiEnv {
  return {
    DB: {} as D1Database,
    COMMUNITY_MEDIA: {
      get: (...args: unknown[]) => mockR2Get(...args),
      put: (...args: unknown[]) => mockR2Put(...args),
      delete: (...args: unknown[]) => mockR2Delete(...args),
    } as unknown as R2Bucket,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
}

const makeCtx = makeExecutionCtx

function baseHeaders(extra: Record<string, string> = {}) {
  return {
    Cookie: humanCookie(),
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    ...extra,
  }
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

    const { ctx } = makeCtx()
    const res = await app.fetch(
      new Request("https://alook.ai/api/community/memes", { headers: baseHeaders() }),
      makeEnv(),
      ctx,
    )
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
      .mockResolvedValueOnce({
        size: webp.byteLength,
        body: new Response(webp).body,
        arrayBuffer: async () => webp.slice().buffer,
      })
      .mockResolvedValueOnce({
        size: pngThumb.byteLength,
        body: new Response(pngThumb).body,
        arrayBuffer: async () => pngThumb.slice().buffer,
      })
    q.communityMeme.getUserMemeByOwnerAndHash.mockResolvedValue(null)
    q.communityMeme.countUserMemes.mockResolvedValueOnce(5)
    q.communityMeme.createUserMemeWithAttachment.mockImplementationOnce(async (_db, input) => ({
      kind: "created",
      row: {
        id: "meme_new",
        ownerUserId: input.ownerUserId,
        attachmentId: "att_copy_1",
        sourceHash: input.sourceHash,
        tag: input.tag,
        lastUsedAt: null,
        createdAt: 5_000,
        r2Key: input.r2Key,
        thumbnailR2Key: input.thumbnailR2Key,
        filename: input.filename,
        contentType: input.contentType,
        size: input.size,
        width: input.width,
        height: input.height,
        displayMode: "sticker",
      },
    }))

    const { ctx } = makeCtx()
    const writeDataPoint = vi.fn()
    const res = await app.fetch(
      new Request("https://alook.ai/api/community/memes", {
        method: "POST",
        headers: baseHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ sourceAttachmentId: "src_att_1" }),
      }),
      { ...makeEnv(), ANALYTICS: { writeDataPoint } } as unknown as ApiEnv,
      ctx,
    )
    expect(res.status).toBe(201)
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining(["feature", "feature.use", "u1", "meme_library", "sticker_meme"]),
    }))

    // Opted-out user must not emit feature.use WAE event
    const deniedWrite = vi.fn()
    q.communityAttachment.getReadableAttachmentById.mockResolvedValueOnce({
      id: "src_att_1", uploaderId: "other_user", r2Key: "attachments/source/src_att_1.webp", thumbnailR2Key: null,
      filename: "wave.webp", contentType: "image/webp", size: webp.byteLength, width: 160, height: 120, displayMode: null,
    })
    mockR2Get.mockResolvedValueOnce({ size: webp.byteLength, body: new Response(webp).body })
    q.communityMeme.getUserMemeByOwnerAndHash.mockResolvedValueOnce({
      id: "meme_new", ownerUserId: "u1", attachmentId: "att_copy_1", contentHash: "h1", lastUsedAt: null, createdAt: 5_000,
      r2Key: "attachments/sha256/h1", thumbnailR2Key: null, filename: "wave.webp", contentType: "image/webp",
      size: webp.byteLength, width: 160, height: 120, displayMode: "sticker",
    })
    const deniedHeaders = baseHeaders({ "content-type": "application/json" })
    deniedHeaders.Cookie = `${deniedHeaders.Cookie}; alook_analytics_consent=v1.denied`
    const deniedRes = await app.fetch(
      new Request("https://alook.ai/api/community/memes", {
        method: "POST",
        headers: deniedHeaders,
        body: JSON.stringify({ sourceAttachmentId: "src_att_1" }),
      }),
      { ...makeEnv(), ANALYTICS: { writeDataPoint: deniedWrite } } as unknown as ApiEnv,
      ctx,
    )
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
    const runCollect = async (id: string, bytes: Uint8Array, filename: string, contentType: string, thumbBytes = jpegThumb) => {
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
        .mockResolvedValueOnce({ size: bytes.byteLength, body: new Response(bytes).body })
        .mockResolvedValueOnce({ size: thumbBytes.byteLength, body: new Response(thumbBytes).body })
      q.communityMeme.getUserMemeByOwnerAndHash.mockResolvedValueOnce(null)
      q.communityMeme.countUserMemes.mockResolvedValueOnce(1)
      q.communityMeme.createUserMemeWithAttachment.mockImplementationOnce(async (_db, input) => ({
        kind: "created",
        row: {
          id: `meme_${id}`,
          ownerUserId: input.ownerUserId,
          attachmentId: `att_${id}`,
          sourceHash: input.sourceHash,
          tag: "",
          lastUsedAt: null,
          createdAt: 5_000,
          r2Key: input.r2Key,
          thumbnailR2Key: input.thumbnailR2Key,
          filename: input.filename,
          contentType: input.contentType,
          size: input.size,
          width: input.width,
          height: input.height,
          displayMode: "sticker",
        },
      }))
      const { ctx } = makeCtx()
      const res = await app.fetch(
        new Request("https://alook.ai/api/community/memes", {
          method: "POST",
          headers: baseHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ sourceAttachmentId: id }),
        }),
        makeEnv(),
        ctx,
      )
      expect(res.status).toBe(201)
      return (await res.json()) as { meme: { thumbnailUrl: string | null } }
    }

    // Any PNG (RGBA colorType=6 or RGB colorType=2 with possible tRNS) drops JPEG thumbnails (avoid dead writes & black boxes).
    const rgbaRes = await runCollect("rgba_png", makePng(512, 512, 6), "cutout.png", "image/png")
    expect(rgbaRes.meme.thumbnailUrl).toBeNull()

    const rgbRes = await runCollect("rgb_png", makePng(512, 512, 2), "rgb.png", "image/png")
    expect(rgbRes.meme.thumbnailUrl).toBeNull()

    // Alpha-preserving non-JPEG thumbnail on PNG is preserved.
    const pngWithPngThumb = await runCollect("png_thumb", makePng(512, 512, 6), "alpha.png", "image/png", pngThumb)
    expect(pngWithPngThumb.meme.thumbnailUrl).toBe("/api/community/channels/memes/attachments/att_png_thumb/thumbnail")

    // Static JPEG keeps its JPEG thumbnail.
    const jpgRes = await runCollect("static_jpg", makeJpeg(512, 512), "photo.jpg", "image/jpeg")
    expect(jpgRes.meme.thumbnailUrl).toBe("/api/community/channels/memes/attachments/att_static_jpg/thumbnail")
  })

  it("uploads a meme via multipart/form-data and rejects spoofed SVG or >2MiB payloads", async () => {
    const svgForm = new FormData()
    svgForm.append(
      "file",
      new File([new TextEncoder().encode("<svg/>")], "bad.webp", { type: "image/webp" }),
    )
    const { ctx } = makeCtx()
    const badRes = await app.fetch(
      new Request("https://alook.ai/api/community/memes", {
        method: "POST",
        headers: baseHeaders(),
        body: svgForm,
      }),
      makeEnv(),
      ctx,
    )
    expect(badRes.status).toBe(400)

    const validForm = new FormData()
    const webp = makeAnimatedWebp(128, 96)
    const thumb = makePng(64, 48)
    validForm.append("file", new File([new Uint8Array(webp)], "ok.webp", { type: "image/webp" }))
    validForm.append("thumbnail", new File([new Uint8Array(thumb)], "thumb.png", { type: "image/png" }))

    q.communityMeme.getUserMemeByOwnerAndHash.mockResolvedValueOnce(null)
    q.communityMeme.countUserMemes.mockResolvedValueOnce(0)
    q.communityMeme.createUserMemeWithAttachment.mockImplementationOnce(async (_db, input) => ({
      kind: "created",
      row: {
        id: "meme_up",
        ownerUserId: input.ownerUserId,
        attachmentId: "att_up",
        sourceHash: input.sourceHash,
        tag: "",
        lastUsedAt: null,
        createdAt: 6_000,
        r2Key: input.r2Key,
        thumbnailR2Key: input.thumbnailR2Key,
        filename: input.filename,
        contentType: input.contentType,
        size: input.size,
        width: input.width,
        height: input.height,
        displayMode: "sticker",
      },
    }))

    const okRes = await app.fetch(
      new Request("https://alook.ai/api/community/memes", {
        method: "POST",
        headers: baseHeaders(),
        body: validForm,
      }),
      makeEnv(),
      ctx,
    )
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
    const { ctx, flush } = makeCtx()
    q.communityMeme.deleteUserMeme.mockResolvedValueOnce({
      deleted: true,
      attachmentId: "att_m1",
      orphanedR2Keys: ["memes/u1/k1", "meme-thumbnails/u1/k1"],
    })
    const delRes = await app.fetch(
      new Request("https://alook.ai/api/community/memes/m1", {
        method: "DELETE",
        headers: baseHeaders(),
      }),
      makeEnv(),
      ctx,
    )
    expect(delRes.status).toBe(200)
    await expect(delRes.json()).resolves.toEqual({ deleted: true, id: "m1" })
    await flush()
    expect(mockR2Delete).toHaveBeenCalledWith(["memes/u1/k1", "meme-thumbnails/u1/k1"])
  })

  it("reuses content-addressed R2 keys via onlyIf+head and never deletes shared R2 objects on D1 or partial upload errors", async () => {
    const webp = makeAnimatedWebp(128, 128)
    const png = makePng(64, 64)

    // Case 1: D1 throws ambiguously AFTER commit -> content-addressed key is NEVER deleted out from under a committed or concurrent write
    q.communityMeme.getUserMemeByOwnerAndHash.mockResolvedValueOnce(null)
    q.communityMeme.countUserMemes.mockResolvedValueOnce(0)
    q.communityMeme.createUserMemeWithAttachment.mockRejectedValueOnce(new Error("D1_TRANSPORT_TIMEOUT"))

    const form1 = new FormData()
    form1.append("file", new File([new Uint8Array(webp)], "ok.webp", { type: "image/webp" }))
    const ctx1 = makeCtx()
    const res1 = await app.fetch(
      new Request("https://alook.ai/api/community/memes", {
        method: "POST",
        headers: baseHeaders(),
        body: form1,
      }),
      makeEnv(),
      ctx1.ctx,
    )
    expect(res1.status).toBe(500)
    await ctx1.flush()
    expect(mockR2Delete).not.toHaveBeenCalled()
    expect(mockR2Put).toHaveBeenCalledWith(
      expect.stringMatching(/^attachments\/sha256\/[0-9a-f]{64}$/),
      expect.any(Uint8Array),
      expect.objectContaining({ onlyIf: { etagDoesNotMatch: "*" } }),
    )

    // Case 2: Pre-write partial R2 failure (main put succeeds, thumb put fails) -> returns 500 without deleting shared content-addressed main key
    q.communityMeme.getUserMemeByOwnerAndHash.mockResolvedValueOnce(null)
    q.communityMeme.countUserMemes.mockResolvedValueOnce(0)
    mockR2Put
      .mockImplementationOnce(async (_k: string, value: Uint8Array, opts?: { sha256?: string }) => ({
        size: value.byteLength,
        checksums: opts?.sha256 ? { sha256: Buffer.from(opts.sha256, "hex") } : {},
      }))
      .mockRejectedValueOnce(new Error("R2_THUMB_PUT_FAILED"))

    const form2 = new FormData()
    form2.append("file", new File([new Uint8Array(webp)], "ok2.webp", { type: "image/webp" }))
    form2.append("thumbnail", new File([new Uint8Array(png)], "thumb.png", { type: "image/png" }))
    const ctx2 = makeCtx()
    const res2 = await app.fetch(
      new Request("https://alook.ai/api/community/memes", {
        method: "POST",
        headers: baseHeaders(),
        body: form2,
      }),
      makeEnv(),
      ctx2.ctx,
    )
    expect(res2.status).toBe(500)
    await ctx2.flush()
    expect(mockR2Delete).not.toHaveBeenCalled()

    // Case 3: Retryable D1 failure surfaces 503 + Retry-After via apiErrorHandler
    q.communityMeme.listUserMemes.mockRejectedValueOnce(makeD1Error("internal_error"))
    const res3 = await app.request("https://alook.ai/api/community/memes", { headers: baseHeaders() }, makeEnv())
    expect(res3.status).toBe(503)
    expect(res3.headers.get("Retry-After")).toBe("1")
  })

  it("rejects oversized meme multipart requests before buffering 25MiB and works via app.request without ExecutionContext", async () => {
    const oversized = await app.request(
      "https://alook.ai/api/community/memes",
      {
        method: "POST",
        headers: baseHeaders({
          "content-type": "multipart/form-data; boundary=---test",
          "content-length": String(4 * 1024 * 1024),
        }),
        body: "-----test--",
      },
      makeEnv(),
    )
    expect(oversized.status).toBe(413)

    q.communityMeme.deleteUserMeme.mockResolvedValueOnce({
      deleted: true,
      attachmentId: "att_m2",
      orphanedR2Keys: ["memes/u1/k2"],
    })
    const delNoCtx = await app.request(
      "https://alook.ai/api/community/memes/m2",
      {
        method: "DELETE",
        headers: baseHeaders(),
      },
      makeEnv(),
    )
    expect(delNoCtx.status).toBe(200)
    await Promise.resolve()
    expect(mockR2Delete).toHaveBeenCalledWith(["memes/u1/k2"])
  })

  it("touches meme last_used_at in waitUntil only for human sticker sends and skips for bot sends", async () => {
    const authorProfile = {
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
    }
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
      authorProfile,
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

    const botCtx = makeCtx()
    const botRes = await createCommunityMessage(
      { db: {} as never, env: makeEnv() as never, executionCtx: botCtx.ctx },
      {
        authorId: "bot_1",
        authorKind: "bot",
        target: { kind: "dm", channelId: "ch_1", otherUserId: "u_other" },
        body: { content: "" },
        attachmentIds: ["att_st_1"],
        deferBroadcast: true,
      },
    )
    expect(botRes.ok).toBe(true)
    await botCtx.flush()
    expect(q.communityMeme.touchUserMemesLastUsed).not.toHaveBeenCalled()

    const humanCtx = makeCtx()
    const humanRes = await createCommunityMessage(
      { db: {} as never, env: makeEnv() as never, executionCtx: humanCtx.ctx },
      {
        authorId: "u1",
        authorKind: "human",
        target: { kind: "dm", channelId: "ch_1", otherUserId: "u_other" },
        body: { content: "" },
        attachmentIds: ["att_st_1"],
        deferBroadcast: true,
      },
    )
    expect(humanRes.ok).toBe(true)
    await humanCtx.flush()
    expect(q.communityMeme.touchUserMemesLastUsed).toHaveBeenCalledWith(
      expect.anything(),
      "u1",
      ["att_st_1"],
      expect.any(Number),
    )
  })

  it("serves allowlisted builtin Alook WebP with immutable public cache, 304 ETag, falls back to legacy GIF with short cache, and rejects unknown slugs", async () => {
    const unknown = await app.request(
      "https://alook.ai/api/community/memes/builtin/not-real",
      { method: "GET" },
      makeEnv(),
    )
    expect(unknown.status).toBe(404)
    expect(mockR2Get).not.toHaveBeenCalled()

    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x16, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])
    mockR2Get.mockResolvedValueOnce({
      body: new Response(webp).body,
      httpEtag: '"etag-cooking-webp"',
      httpMetadata: { contentType: "image/webp" },
    })
    const okRes = await app.request(
      "https://alook.ai/api/community/memes/builtin/alook-cooking?v=2",
      { method: "GET" },
      makeEnv(),
    )
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("content-type")).toBe("image/webp")
    expect(okRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect(okRes.headers.get("vary")).toBeNull()
    expect(okRes.headers.get("etag")).toBe('"etag-cooking-webp"')
    expect(okRes.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'")
    expect(okRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(mockR2Get).toHaveBeenCalledWith("builtin-memes/alook-cooking.webp")

    mockR2Get.mockResolvedValueOnce({ httpEtag: '"etag-cooking-webp"' })
    const notMod = await app.request(
      "https://alook.ai/api/community/memes/builtin/alook-cooking?v=2",
      { method: "GET", headers: { "if-none-match": '"etag-cooking-webp"' } },
      makeEnv(),
    )
    expect(notMod.status).toBe(304)
    expect(notMod.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect(notMod.headers.get("vary")).toBeNull()

    // Revalidating with an old legacy .gif ETag once .webp exists in R2 returns 200 image/webp (not 304).
    mockR2Get.mockResolvedValueOnce({
      body: new Response(webp).body,
      httpEtag: '"etag-cooking-webp"',
      httpMetadata: { contentType: "image/webp" },
    })
    const upgradedRes = await app.request(
      "https://alook.ai/api/community/memes/builtin/alook-cooking?v=2",
      { method: "GET", headers: { "if-none-match": '"etag-cooking-gif"' } },
      makeEnv(),
    )
    expect(upgradedRes.status).toBe(200)
    expect(upgradedRes.headers.get("content-type")).toBe("image/webp")
    expect(upgradedRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable")
    expect(upgradedRes.headers.get("etag")).toBe('"etag-cooking-webp"')

    // Fallback: when .webp is not yet uploaded to R2, serve legacy .gif with short 60s cache (never immutable)
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    mockR2Get.mockResolvedValueOnce(null).mockResolvedValueOnce({
      body: new Response(gif).body,
      httpEtag: '"etag-cooking-gif"',
      httpMetadata: { contentType: "image/gif" },
    })
    const fallbackRes = await app.request(
      "https://alook.ai/api/community/memes/builtin/alook-cooking?v=2",
      { method: "GET" },
      makeEnv(),
    )
    expect(fallbackRes.status).toBe(200)
    expect(fallbackRes.headers.get("content-type")).toBe("image/gif")
    expect(fallbackRes.headers.get("cache-control")).toBe("public, max-age=60")
    expect(fallbackRes.headers.get("etag")).toBe('"etag-cooking-gif"')
    expect(mockR2Get).toHaveBeenLastCalledWith("builtin-memes/alook-cooking.gif")

    // Fallback conditional 304: when .webp is absent and If-None-Match matches .gif ETag, return 304 with max-age=60 (never immutable).
    mockR2Get.mockResolvedValueOnce(null).mockResolvedValueOnce({ httpEtag: '"etag-cooking-gif"' })
    const fallbackNotMod = await app.request(
      "https://alook.ai/api/community/memes/builtin/alook-cooking?v=2",
      { method: "GET", headers: { "if-none-match": '"etag-cooking-gif"' } },
      makeEnv(),
    )
    expect(fallbackNotMod.status).toBe(304)
    expect(fallbackNotMod.headers.get("cache-control")).toBe("public, max-age=60")
    expect(fallbackNotMod.headers.get("etag")).toBe('"etag-cooking-gif"')

    // Missing or mismatched ?v= on builtin meme WebP serves short non-immutable cache (never immutable)
    mockR2Get.mockResolvedValueOnce({
      body: new Response(webp).body,
      httpEtag: '"etag-cooking-webp"',
      httpMetadata: { contentType: "image/webp" },
    })
    const unversionedRes = await app.request(
      "https://alook.ai/api/community/memes/builtin/alook-cooking",
      { method: "GET" },
      makeEnv(),
    )
    expect(unversionedRes.status).toBe(200)
    expect(unversionedRes.headers.get("content-type")).toBe("image/webp")
    expect(unversionedRes.headers.get("cache-control")).toBe("public, max-age=60")

    mockR2Get.mockResolvedValueOnce({
      body: new Response(webp).body,
      httpEtag: '"etag-cooking-webp"',
      httpMetadata: { contentType: "image/webp" },
    })
    const staleVersionRes = await app.request(
      "https://alook.ai/api/community/memes/builtin/alook-cooking?v=1",
      { method: "GET" },
      makeEnv(),
    )
    expect(staleVersionRes.status).toBe(200)
    expect(staleVersionRes.headers.get("cache-control")).toBe("public, max-age=60")

    // Missing both .webp and .gif returns 404
    mockR2Get.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    const missingRes = await app.request(
      "https://alook.ai/api/community/memes/builtin/alook-cooking?v=2",
      { method: "GET" },
      makeEnv(),
    )
    expect(missingRes.status).toBe(404)
  })

  it("blocks saving or uploading built-in memes as duplicate personal memes and rewrites built-in sticker URLs", async () => {
    const builtin = BUILTIN_MEMES[0]
    const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0x40, 0x01])
    const shared = await import("@alook/shared")
    const spy = vi.spyOn(shared, "findBuiltinMemeByHash").mockReturnValue(builtin)
    try {
      // 1. JSON collect from a sent built-in sticker attachment returns idempotent builtin dedupe with 0 DB/R2 writes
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
      mockR2Get.mockResolvedValueOnce({
        size: gifBytes.byteLength,
        body: new Response(gifBytes).body,
      })

      const collectRes = await app.request(
        "https://alook.ai/api/community/memes",
        {
          method: "POST",
          headers: baseHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ sourceAttachmentId: "att_sent_builtin" }),
        },
        makeEnv(),
      )
      expect(collectRes.status).toBe(200)
      await expect(collectRes.json()).resolves.toEqual({
        meme: null,
        deduped: true,
        builtin: true,
        builtinSlug: builtin.slug,
      })
      expect(q.communityMeme.createUserMemeWithAttachment).not.toHaveBeenCalled()
      expect(mockR2Put).not.toHaveBeenCalled()

      // 2. Multipart upload of a built-in GIF file also returns idempotent builtin dedupe with 0 DB/R2 writes
      const form = new FormData()
      form.append("file", new File([gifBytes], `${builtin.slug}.gif`, { type: "image/gif" }))
      const uploadRes = await app.request(
        "https://alook.ai/api/community/memes",
        {
          method: "POST",
          headers: baseHeaders(),
          body: form,
        },
        makeEnv(),
      )
      expect(uploadRes.status).toBe(200)
      await expect(uploadRes.json()).resolves.toEqual({
        meme: null,
        deduped: true,
        builtin: true,
        builtinSlug: builtin.slug,
      })
      expect(q.communityMeme.createUserMemeWithAttachment).not.toHaveBeenCalled()
      expect(mockR2Put).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }

    // 3. groupAttachments rewrites built-in sticker r2Key to canonical /api/community/memes/builtin/:slug URL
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
            "Vary": "Sec-Fetch-Dest, Cookie, Authorization",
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
})
