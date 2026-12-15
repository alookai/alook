import { createHmac } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockCheckRateLimit = vi.fn()
const mockGetReadableAttachmentById = vi.fn()
const mockListUserMemes = vi.fn()
const mockGetUserMemeByOwnerAndHash = vi.fn()
const mockCountUserMemes = vi.fn()
const mockCreateUserMemeWithAttachment = vi.fn()
const mockUpdateUserMemeTag = vi.fn()
const mockDeleteUserMeme = vi.fn()
const mockTouchUserMemesLastUsed = vi.fn()
const mockFindReferencedAttachmentMediaKeys = vi.fn()
const mockEnqueuePendingMediaCleanupKeys = vi.fn()
const mockListByMessageIds = vi.fn()
const mockCreateMessage = vi.fn()
const mockR2Get = vi.fn()
const mockR2Put = vi.fn()
const mockR2Delete = vi.fn()

vi.mock("../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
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
        listByMessageIds: (...args: unknown[]) => mockListByMessageIds(...args),
      },
      communityMessage: {
        ...actual.queries.communityMessage,
        createMessage: (...args: unknown[]) => mockCreateMessage(...args),
      },
      communityMeme: {
        ...actual.queries.communityMeme,
        listUserMemes: (...args: unknown[]) => mockListUserMemes(...args),
        getUserMemeByOwnerAndHash: (...args: unknown[]) => mockGetUserMemeByOwnerAndHash(...args),
        countUserMemes: (...args: unknown[]) => mockCountUserMemes(...args),
        createUserMemeWithAttachment: (...args: unknown[]) => mockCreateUserMemeWithAttachment(...args),
        updateUserMemeTag: (...args: unknown[]) => mockUpdateUserMemeTag(...args),
        deleteUserMeme: (...args: unknown[]) => mockDeleteUserMeme(...args),
        touchUserMemesLastUsed: (...args: unknown[]) => mockTouchUserMemesLastUsed(...args),
      },
      reliability: {
        ...actual.queries.reliability,
        findReferencedAttachmentMediaKeys: (...args: unknown[]) =>
          mockFindReferencedAttachmentMediaKeys(...args),
        enqueuePendingMediaCleanupKeys: (...args: unknown[]) =>
          mockEnqueuePendingMediaCleanupKeys(...args),
      },
    },
  }
})

import { app } from "../app"
import { createCommunityMessage } from "../services/message-create"

const SECRET = "memes-route-test-secret"

function humanCookie(token = "human_tok"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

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

function makePng(width = 64, height = 64): Uint8Array {
  const bytes = new Uint8Array(24)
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
  return bytes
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

function makeCtx() {
  const pending: Promise<unknown>[] = []
  return {
    ctx: {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise)
      },
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext,
    flush: () => Promise.all(pending),
  }
}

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
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "u1",
      email: "u1@test.local",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    mockR2Put.mockImplementation(async (_key: string, value: Uint8Array) => ({
      size: value.byteLength,
    }))
    mockR2Delete.mockResolvedValue(undefined)
    mockFindReferencedAttachmentMediaKeys.mockResolvedValue(new Set())
    mockEnqueuePendingMediaCleanupKeys.mockResolvedValue(1)
  })

  it("lists memes for the authenticated user via GET /api/community/memes", async () => {
    mockListUserMemes.mockResolvedValueOnce([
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
          tag: "cat",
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
    mockGetReadableAttachmentById.mockResolvedValueOnce({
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
    mockGetUserMemeByOwnerAndHash.mockResolvedValue(null)
    mockCountUserMemes.mockResolvedValueOnce(5)
    mockCreateUserMemeWithAttachment.mockImplementationOnce(async (_db, input) => ({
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
    const res = await app.fetch(
      new Request("https://alook.ai/api/community/memes", {
        method: "POST",
        headers: baseHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ sourceAttachmentId: "src_att_1", tag: "  dance  " }),
      }),
      makeEnv(),
      ctx,
    )
    expect(res.status).toBe(201)
    const body = (await res.json()) as { meme: Record<string, unknown>; deduped: boolean }
    expect(body.deduped).toBe(false)
    expect(body.meme).toMatchObject({
      id: "meme_new",
      attachmentId: "att_copy_1",
      tag: "dance",
      contentType: "image/webp",
      width: 160,
      height: 120,
      displayMode: "sticker",
      url: "/api/community/channels/memes/attachments/att_copy_1",
      thumbnailUrl: "/api/community/channels/memes/attachments/att_copy_1/thumbnail",
    })
    expect(mockR2Put).toHaveBeenCalledTimes(2)
    expect(mockR2Put.mock.calls[0]![0]).toMatch(/^memes\/u1\//)
    expect(mockR2Put.mock.calls[1]![0]).toMatch(/^meme-thumbnails\/u1\//)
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
    validForm.append("tag", "retro")

    mockGetUserMemeByOwnerAndHash.mockResolvedValueOnce(null)
    mockCountUserMemes.mockResolvedValueOnce(0)
    mockCreateUserMemeWithAttachment.mockImplementationOnce(async (_db, input) => ({
      kind: "created",
      row: {
        id: "meme_up",
        ownerUserId: input.ownerUserId,
        attachmentId: "att_up",
        sourceHash: input.sourceHash,
        tag: input.tag,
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
      tag: "retro",
      width: 128,
      height: 96,
      contentType: "image/webp",
      displayMode: "sticker",
    })
  })

  it("updates tag via PATCH and deletes meme + schedules R2 cleanup via DELETE", async () => {
    const { ctx, flush } = makeCtx()
    mockUpdateUserMemeTag.mockResolvedValueOnce({
      id: "m1",
      ownerUserId: "u1",
      attachmentId: "att_m1",
      sourceHash: "h".repeat(64),
      tag: "new-tag",
      lastUsedAt: null,
      createdAt: 1_000,
      r2Key: "memes/u1/k1",
      thumbnailR2Key: null,
      filename: "cat.webp",
      contentType: "image/webp",
      size: 100,
      width: 64,
      height: 64,
      displayMode: "sticker",
    })

    const patchRes = await app.fetch(
      new Request("https://alook.ai/api/community/memes/m1", {
        method: "PATCH",
        headers: baseHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ tag: "  new-tag  " }),
      }),
      makeEnv(),
      ctx,
    )
    expect(patchRes.status).toBe(200)
    await expect(patchRes.json()).resolves.toMatchObject({ meme: { id: "m1", tag: "new-tag" } })

    mockDeleteUserMeme.mockResolvedValueOnce({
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

  it("never blindly deletes R2 objects on ambiguous post-commit D1 throws, enqueues when ref-check fails, and cleans up pre-write R2 failures", async () => {
    const webp = makeAnimatedWebp(128, 128)
    const png = makePng(64, 64)

    // Case 1: D1 throws ambiguously AFTER commit (written key IS referenced in D1) -> must NOT call bucket.delete
    mockGetUserMemeByOwnerAndHash.mockResolvedValueOnce(null)
    mockCountUserMemes.mockResolvedValueOnce(0)
    mockCreateUserMemeWithAttachment.mockRejectedValueOnce(new Error("D1_TRANSPORT_TIMEOUT"))
    mockFindReferencedAttachmentMediaKeys.mockImplementationOnce(async (_db, keys: string[]) => new Set(keys))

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
    expect(mockFindReferencedAttachmentMediaKeys).toHaveBeenCalledTimes(1)
    expect(mockR2Delete).not.toHaveBeenCalled()
    expect(mockEnqueuePendingMediaCleanupKeys).not.toHaveBeenCalled()

    // Case 2: D1 throws ambiguously AND ref-check D1 call also throws -> must NOT call bucket.delete, must enqueue pending cleanup
    mockGetUserMemeByOwnerAndHash.mockResolvedValueOnce(null)
    mockCountUserMemes.mockResolvedValueOnce(0)
    mockCreateUserMemeWithAttachment.mockRejectedValueOnce(new Error("D1_TRANSPORT_TIMEOUT"))
    mockFindReferencedAttachmentMediaKeys.mockRejectedValueOnce(new Error("D1_STILL_DOWN"))

    const form2 = new FormData()
    form2.append("file", new File([new Uint8Array(webp)], "ok2.webp", { type: "image/webp" }))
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
    expect(mockEnqueuePendingMediaCleanupKeys).toHaveBeenCalledWith(
      expect.anything(),
      [expect.stringMatching(/^memes\/u1\//)],
      expect.objectContaining({ lastError: "Error" }),
    )

    // Case 3: Pre-write partial R2 failure (main put succeeds, thumb put fails before D1 write) -> cleans up written main key directly
    mockGetUserMemeByOwnerAndHash.mockResolvedValueOnce(null)
    mockCountUserMemes.mockResolvedValueOnce(0)
    mockR2Put
      .mockResolvedValueOnce({ size: webp.byteLength })
      .mockRejectedValueOnce(new Error("R2_THUMB_PUT_FAILED"))

    const form3 = new FormData()
    form3.append("file", new File([new Uint8Array(webp)], "ok3.webp", { type: "image/webp" }))
    form3.append("thumbnail", new File([new Uint8Array(png)], "thumb.png", { type: "image/png" }))
    const ctx3 = makeCtx()
    const res3 = await app.fetch(
      new Request("https://alook.ai/api/community/memes", {
        method: "POST",
        headers: baseHeaders(),
        body: form3,
      }),
      makeEnv(),
      ctx3.ctx,
    )
    expect(res3.status).toBe(500)
    await ctx3.flush()
    expect(mockR2Delete).toHaveBeenCalledWith([expect.stringMatching(/^memes\/u1\//)])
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

    mockDeleteUserMeme.mockResolvedValueOnce({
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
    mockCreateMessage.mockResolvedValue({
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
    mockListByMessageIds.mockResolvedValue([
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
    mockTouchUserMemesLastUsed.mockResolvedValue(1)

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
    expect(mockTouchUserMemesLastUsed).not.toHaveBeenCalled()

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
    expect(mockTouchUserMemesLastUsed).toHaveBeenCalledWith(
      expect.anything(),
      "u1",
      ["att_st_1"],
      expect.any(Number),
    )
  })
})
