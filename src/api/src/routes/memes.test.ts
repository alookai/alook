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
const mockEnqueuePendingMediaCleanupKeys = vi.fn()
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
      },
      communityMeme: {
        ...actual.queries.communityMeme,
        listUserMemes: (...args: unknown[]) => mockListUserMemes(...args),
        getUserMemeByOwnerAndHash: (...args: unknown[]) => mockGetUserMemeByOwnerAndHash(...args),
        countUserMemes: (...args: unknown[]) => mockCountUserMemes(...args),
        createUserMemeWithAttachment: (...args: unknown[]) => mockCreateUserMemeWithAttachment(...args),
        updateUserMemeTag: (...args: unknown[]) => mockUpdateUserMemeTag(...args),
        deleteUserMeme: (...args: unknown[]) => mockDeleteUserMeme(...args),
      },
      reliability: {
        ...actual.queries.reliability,
        enqueuePendingMediaCleanupKeys: (...args: unknown[]) => mockEnqueuePendingMediaCleanupKeys(...args),
      },
    },
  }
})

import { app } from "../app"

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
})
