import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"
import {
  makeFakeR2Bucket,
  makeMockDbServices,
  makeSignedSessionCookie,
  mockSharedDbQueries,
} from "../route-test-helpers"

const mockGetListBotVisible = vi.fn()

vi.mock("../../services/db", () => makeMockDbServices())

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityBot: {
    getLiveBotAvatar: vi.fn(),
    getBotOwnedBy: vi.fn(),
    publishOwnedBotAvatar: vi.fn(),
  },
  communityUserProfile: {
    resolveHiddenBotIds: async (_db: unknown, _scope: unknown, bots: Array<{ id: string }>) => {
      const isHidden = await mockGetListBotVisible()
      return isHidden ? new Set(bots.map((b) => b.id)) : new Set<string>()
    },
  },
  communityMember: {
    getCoMemberUserIds: vi.fn(),
    listMemberServerIds: async () => [],
  },
  communityFriendship: {
    getFriendUserIds: vi.fn(),
  },
  communityDm: {
    listDmPeerUserIds: vi.fn(),
    listGroupDmPeerUserIds: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const SECRET = "bots-avatar-test-secret"

const makeCookie = (token = "tok_avatar") => makeSignedSessionCookie(SECRET, token)
const makeBucket = () => makeFakeR2Bucket()

describe("community bots avatar routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess-1",
      userId: "owner-1",
      email: "owner@example.com",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    q.communityMember.getCoMemberUserIds.mockResolvedValue([])
    q.communityFriendship.getFriendUserIds.mockResolvedValue([])
    q.communityDm.listDmPeerUserIds.mockResolvedValue([])
    q.communityDm.listGroupDmPeerUserIds.mockResolvedValue([])
  })

  it("serves GET /:id/avatar with 307 canonical redirect, 200 immutable, 304 conditional, and private media Vary", async () => {
    const { bucket, objects } = makeBucket()
    const objectKey = "bot-avatar/bot-1/objects/obj-1"
    objects.set(objectKey, {
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      contentType: "image/png",
      etag: '"etag-v3"',
    })
    q.communityBot.getLiveBotAvatar.mockResolvedValue({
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
      WS_DO_WORKER: {
        fetch: vi.fn(async (input: string | URL | Request) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
          return url.includes("/rate-limit/check")
            ? Response.json({ allowed: true })
            : Response.json({ sent: 1 })
        }),
      } as unknown as Fetcher,
      BETTER_AUTH_SECRET: SECRET,
    } as ApiEnv

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(null)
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

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({ id: "bot-1", ownerUserId: "owner-1" })
    q.communityBot.publishOwnedBotAvatar.mockImplementationOnce(async (_db, _botId, _ownerId, input: { objectKey: string }) => {
      q.communityBot.getLiveBotAvatar.mockResolvedValue({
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

  it("rate-limits POST /:id/avatar with 429 + Retry-After before DB lookup or multipart read", async () => {
    const { bucket, put } = makeBucket()
    const env = {
      DB: {} as D1Database,
      COMMUNITY_MEDIA: bucket,
      WS_DO_WORKER: {
        fetch: vi.fn(async () => Response.json({ allowed: false, retryAfterSec: 29 })),
      } as unknown as Fetcher,
      BETTER_AUTH_SECRET: SECRET,
    } as ApiEnv
    let bodyPulls = 0
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          bodyPulls += 1
          controller.enqueue(new Uint8Array([1, 2, 3]))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )
    const res = await app.request(
      new Request("https://alook.ai/api/community/bots/bot-1/avatar", {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "multipart/form-data; boundary=---test",
        },
        body,
        duplex: "half",
      } as RequestInit),
      undefined,
      env,
    )
    expect(res.status).toBe(429)
    expect(res.headers.get("Retry-After")).toBe("29")
    expect(bodyPulls).toBe(0)
    expect(q.communityBot.getBotOwnedBy).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()
  })

  it("returns bot_avatar_not_found when GET /:id/avatar bot is missing, hidden, or has no local avatar", async () => {
    const { bucket } = makeBucket()
    const env = {
      DB: {} as D1Database,
      COMMUNITY_MEDIA: bucket,
      BETTER_AUTH_SECRET: SECRET,
    } as ApiEnv

    q.communityBot.getLiveBotAvatar.mockResolvedValueOnce(null)
    const missing = await app.request(
      "https://alook.ai/api/community/bots/bot-1/avatar",
      { headers: { Cookie: makeCookie(), [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } },
      env,
    )
    expect(missing.status).toBe(404)
    await expect(missing.json()).resolves.toMatchObject({ error: { domainCode: "bot_avatar_not_found" } })

    q.communityBot.getLiveBotAvatar.mockResolvedValueOnce({
      image: "/api/community/users/bot-1/avatar",
      avatarVersion: 1,
      avatarObjectKey: "bot-avatar/bot-1/objects/obj-1",
    })
    mockGetListBotVisible.mockResolvedValueOnce(true)
    const hidden = await app.request(
      "https://alook.ai/api/community/bots/bot-1/avatar",
      { headers: { Cookie: makeCookie(), [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } },
      env,
    )
    expect(hidden.status).toBe(404)
    await expect(hidden.json()).resolves.toMatchObject({ error: { domainCode: "bot_avatar_not_found" } })
  })
})
