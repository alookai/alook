import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockGetLiveBotAvatar = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockPublishOwnedBotAvatar = vi.fn()
const mockGetListBotVisible = vi.fn()
const mockGetCoMemberUserIds = vi.fn()
const mockGetFriendUserIds = vi.fn()
const mockListDmPeerUserIds = vi.fn()
const mockListGroupDmPeerUserIds = vi.fn()

vi.mock("../../services/db", () => ({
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
      communityBot: {
        ...actual.queries.communityBot,
        getLiveBotAvatar: (...args: unknown[]) => mockGetLiveBotAvatar(...args),
        getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args),
        publishOwnedBotAvatar: (...args: unknown[]) => mockPublishOwnedBotAvatar(...args),
      },
      communityUserProfile: {
        ...actual.queries.communityUserProfile,
        resolveHiddenBotIds: async (_db: unknown, _scope: unknown, bots: Array<{ id: string }>) => {
          const isHidden = await mockGetListBotVisible()
          return isHidden ? new Set(bots.map((b) => b.id)) : new Set<string>()
        },
      },
      communityMember: {
        ...actual.queries.communityMember,
        getCoMemberUserIds: (...args: unknown[]) => mockGetCoMemberUserIds(...args),
        listMemberServerIds: async () => [],
      },
      communityFriendship: {
        ...actual.queries.communityFriendship,
        getFriendUserIds: (...args: unknown[]) => mockGetFriendUserIds(...args),
      },
      communityDm: {
        ...actual.queries.communityDm,
        listDmPeerUserIds: (...args: unknown[]) => mockListDmPeerUserIds(...args),
        listGroupDmPeerUserIds: (...args: unknown[]) => mockListGroupDmPeerUserIds(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "bots-avatar-test-secret"

function makeCookie(token = "tok_avatar"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeBucket() {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string; etag: string }>()
  return {
    objects,
    bucket: {
      put: vi.fn(async (key: string, value: File | ArrayBuffer | Uint8Array, opts?: { httpMetadata?: { contentType?: string } }) => {
        const bytes =
          value instanceof Uint8Array
            ? value
            : value instanceof ArrayBuffer
              ? new Uint8Array(value)
              : new Uint8Array(await value.arrayBuffer())
        objects.set(key, {
          bytes,
          contentType: opts?.httpMetadata?.contentType ?? "image/png",
          etag: `"etag-${key}"`,
        })
      }),
      head: vi.fn(async (key: string) => {
        const found = objects.get(key)
        return found ? { httpEtag: found.etag, httpMetadata: { contentType: found.contentType } } : null
      }),
      get: vi.fn(async (key: string, opts?: { onlyIf?: Headers }) => {
        const found = objects.get(key)
        if (!found) return null
        const inm = opts?.onlyIf?.get("if-none-match")
        if (inm && inm === found.etag) {
          return { httpEtag: found.etag, httpMetadata: { contentType: found.contentType } }
        }
        return {
          httpEtag: found.etag,
          httpMetadata: { contentType: found.contentType },
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(found.bytes)
              controller.close()
            },
          }),
          arrayBuffer: async () => found.bytes.buffer.slice(found.bytes.byteOffset, found.bytes.byteOffset + found.bytes.byteLength),
        }
      }),
      delete: vi.fn(async (key: string | string[]) => {
        for (const k of Array.isArray(key) ? key : [key]) objects.delete(k)
      }),
    } as unknown as R2Bucket,
  }
}

describe("community bots avatar routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess-1",
      userId: "owner-1",
      email: "owner@example.com",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockGetCoMemberUserIds.mockResolvedValue([])
    mockGetFriendUserIds.mockResolvedValue([])
    mockListDmPeerUserIds.mockResolvedValue([])
    mockListGroupDmPeerUserIds.mockResolvedValue([])
  })

  it("serves GET /:id/avatar with 307 canonical redirect, 200 immutable, 304 conditional, and private media Vary", async () => {
    const { bucket, objects } = makeBucket()
    const objectKey = "bot-avatar/bot-1/objects/obj-1"
    objects.set(objectKey, {
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      contentType: "image/png",
      etag: '"etag-v3"',
    })
    mockGetLiveBotAvatar.mockResolvedValue({
      image: "/api/community/users/bot-1/avatar",
      avatarVersion: 3,
      avatarObjectKey: objectKey,
    })
    mockGetListBotVisible.mockResolvedValue(false)
    const env = {
      DB: {} as D1Database,
      COMMUNITY_MEDIA: bucket,
      BETTER_AUTH_SECRET: SECRET,
    } as ApiEnv

    const redirectRes = await app.request(
      "https://alook.ai/api/community/bots/bot-1/avatar?v=2",
      { headers: { Cookie: makeCookie() } },
      env,
    )
    expect(redirectRes.status).toBe(307)
    expect(redirectRes.headers.get("Location")).toBe("/api/community/users/bot-1/avatar?v=3")

    const okRes = await app.request(
      "https://alook.ai/api/community/bots/bot-1/avatar?v=3",
      { headers: { Cookie: makeCookie() } },
      env,
    )
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("ETag")).toBe('"etag-v3"')
    expect(okRes.headers.get("Vary")).toBe("Authorization, X-Alook-Bot-Id")

    const notModified = await app.request(
      "https://alook.ai/api/community/bots/bot-1/avatar?v=3",
      { headers: { Cookie: makeCookie(), "If-None-Match": '"etag-v3"' } },
      env,
    )
    expect(notModified.status).toBe(304)
  })

  it("enforces owner 404 before multipart parse on POST /:id/avatar and persists uploaded avatar with alias", async () => {
    const { bucket } = makeBucket()
    const env = {
      DB: {} as D1Database,
      COMMUNITY_MEDIA: bucket,
      WS_DO_WORKER: { fetch: vi.fn(async () => Response.json({ sent: 1 })) } as unknown as Fetcher,
      BETTER_AUTH_SECRET: SECRET,
    } as ApiEnv

    mockGetBotOwnedBy.mockResolvedValueOnce(null)
    const unowned = await app.request(
      "https://alook.ai/api/community/bots/bot-1/avatar",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: "not-multipart",
      },
      env,
    )
    expect(unowned.status).toBe(404)

    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", ownerUserId: "owner-1" })
    mockPublishOwnedBotAvatar.mockImplementationOnce(async (_db, _botId, _ownerId, input: { objectKey: string }) => {
      mockGetLiveBotAvatar.mockResolvedValue({
        image: "/api/community/bots/bot-1/avatar",
        avatarVersion: 1,
        avatarObjectKey: input.objectKey,
      })
      return {
        current: { avatarVersion: 1 },
        previous: { avatarObjectKey: null },
      }
    })

    const form = new FormData()
    form.append("file", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], "bot.png", { type: "image/png" }))
    const uploaded = await app.request(
      "https://alook.ai/api/community/bots/bot-1/avatar",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: form,
      },
      env,
    )
    expect(uploaded.status).toBe(200)
    await expect(uploaded.json()).resolves.toEqual({
      url: "/api/community/users/bot-1/avatar?v=1",
      avatarVersion: 1,
    })
  })
})
