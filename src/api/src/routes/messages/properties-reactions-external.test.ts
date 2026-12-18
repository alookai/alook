import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeChannelSurfaceContext,
  makeHumanSession,
  makeRunnerKeyAuth,
} from "../route-test-helpers"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockGetMessage = vi.fn()
const mockGetChannelType = vi.fn()
const mockGetMessageSurfaceAccessContext = vi.fn()
const mockListReactions = vi.fn()
const mockAddReaction = vi.fn()
const mockRemoveReaction = vi.fn()
const mockListMarks = vi.fn()
const mockSetMark = vi.fn()
const mockRemoveMark = vi.fn()
const mockGetBotImReplyRef = vi.fn()
const mockGetBotWebhookById = vi.fn()
const mockRecordBotWebhookDelivery = vi.fn()
const mockResolveMessageRefForBot = vi.fn()

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db", select: vi.fn() })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db", select: vi.fn() })),
}))

vi.mock("../../services/resolve-ref", async () => {
  const actual = await vi.importActual<typeof import("../../services/resolve-ref")>(
    "../../services/resolve-ref",
  )
  return {
    ...actual,
    resolveMessageRefForBot: (...args: unknown[]) => mockResolveMessageRefForBot(...args),
  }
})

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
      communityMachine: {
        ...actual.queries.communityMachine,
        findActiveAgentRunnerKeyByBearer: (...args: unknown[]) =>
          mockFindActiveAgentRunnerKeyByBearer(...args),
      },
      user: {
        ...actual.queries.user,
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
        getUsersByIds: vi.fn(async () => []),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        listMemberUserIds: vi.fn(async () => ["human_1"]),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        getChannelType: (...args: unknown[]) => mockGetChannelType(...args),
        getMessageSurfaceAccessContext: (...args: unknown[]) =>
          mockGetMessageSurfaceAccessContext(...args),
        listChannelMemberIds: vi.fn(async () => ["human_1"]),
        filterChannelVisibleUserIds: vi.fn(async (_db: unknown, _cid: unknown, ids: string[]) => new Set(ids)),
      },
      communityMessage: {
        ...actual.queries.communityMessage,
        getMessage: (...args: unknown[]) => mockGetMessage(...args),
      },
      communityReaction: {
        ...actual.queries.communityReaction,
        listMessageReactions: (...args: unknown[]) => mockListReactions(...args),
        addReaction: (...args: unknown[]) => mockAddReaction(...args),
        removeReaction: (...args: unknown[]) => mockRemoveReaction(...args),
      },
      communityMessageMark: {
        ...actual.queries.communityMessageMark,
        listMessageMarks: (...args: unknown[]) => mockListMarks(...args),
        setMessageMark: (...args: unknown[]) => mockSetMark(...args),
        removeMessageMark: (...args: unknown[]) => mockRemoveMark(...args),
      },
      communityBotWebhook: {
        ...actual.queries.communityBotWebhook,
        getBotImReplyRef: (...args: unknown[]) => mockGetBotImReplyRef(...args),
        getBotWebhookById: (...args: unknown[]) => mockGetBotWebhookById(...args),
        createBotWebhookDelivery: (...args: unknown[]) => mockRecordBotWebhookDelivery(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "msg-props-test-secret"

async function encryptCredsForTest(secret: string, payload: unknown): Promise<string> {
  const keyBytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`alook:bot-webhook-secret:v1:${secret}`),
  )
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["encrypt"])
  const iv = new Uint8Array(12).fill(7)
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      new TextEncoder().encode(JSON.stringify(payload)),
    ),
  )
  const toHex = (bytes: Uint8Array) =>
    Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  return `v1:${toHex(iv)}:${toHex(ciphertext)}`
}

const req = createRouteRequester(app, SECRET, {
  token: "tok_props",
  makeEnv: () => makeApiEnv(SECRET, { overrides: { ENCRYPTION_KEY: "test-encryption-key-material" } }),
})

describe("community/messages marks, reactions, properties, and external-send routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth())
    mockGetUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
  })

  it("enforces bot 401 on GET /reactions and opaque 404 on PUT/DELETE /reactions/:emoji (RedTeam P1-3)", async () => {
    const getRes = await req.bot("GET", "/api/community/messages/msg_1/reactions")
    expect(getRes.status).toBe(401)
    await expect(getRes.json()).resolves.toEqual({ error: "human session required" })

    const putRes = await req.bot("PUT", "/api/community/messages/msg_1/reactions/%F0%9F%91%8D", {
      body: { message: "/srv#1234/ch#1" },
    })
    expect(putRes.status).toBe(404)
    await expect(putRes.json()).resolves.toEqual({ error: "not found" })

    const delRes = await req.bot("DELETE", "/api/community/messages/msg_1/reactions/%F0%9F%91%8D")
    expect(delRes.status).toBe(404)
    await expect(delRes.json()).resolves.toEqual({ error: "not found" })
  })

  it("single-decodes %25 without throwing 500 and rejects malformed percent sequences with 400 on PUT and DELETE /reactions/:emoji", async () => {
    mockGetMessage.mockResolvedValue({ id: "msg_1", channelId: "ch_1", deletedAt: null })
    mockGetChannelType.mockResolvedValue("text")
    mockGetMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    mockAddReaction.mockImplementation(async (_db: unknown, args: { emoji: string }) => ({
      messageId: "msg_1",
      userId: "human_1",
      emoji: args.emoji,
    }))
    mockRemoveReaction.mockResolvedValue(true)

    const putPercent = await req.human("PUT", "/api/community/messages/msg_1/reactions/%25")
    expect(putPercent.status).toBe(200)
    expect(mockAddReaction).toHaveBeenCalledWith(expect.anything(), {
      messageId: "msg_1",
      userId: "human_1",
      emoji: "%",
    })

    const delPercent = await req.human("DELETE", "/api/community/messages/msg_1/reactions/%25")
    expect(delPercent.status).toBe(204)
    expect(mockRemoveReaction).toHaveBeenCalledWith(expect.anything(), {
      messageId: "msg_1",
      userId: "human_1",
      emoji: "%",
    })

    const putDoubleEncoded = await req.human(
      "PUT",
      "/api/community/messages/msg_1/reactions/%25F0%259F%2591%258D",
    )
    expect(putDoubleEncoded.status).toBe(200)
    expect(mockAddReaction).toHaveBeenLastCalledWith(expect.anything(), {
      messageId: "msg_1",
      userId: "human_1",
      emoji: "%F0%9F%91%8D",
    })

    for (const malformed of ["%E0%A4%A", "%"]) {
      for (const method of ["PUT", "DELETE"] as const) {
        const badRes = await req.human(method, `/api/community/messages/msg_1/reactions/${malformed}`)
        expect(badRes.status).toBe(400)
        await expect(badRes.json()).resolves.toMatchObject({
          error: { code: "invalid_input", message: "invalid emoji", retryable: false },
        })
      }
    }
  })

  it("rejects human with 403 before JSON parse on bot-only /properties and /external-send", async () => {
    const propPut = await req.human("PUT", "/api/community/messages/msg_1/properties", {
      headers: { "Content-Type": "application/json" },
      rawBody: "{bad-json",
    })
    expect(propPut.status).toBe(403)

    const propGet = await req.human("GET", "/api/community/messages/msg_1/properties")
    expect(propGet.status).toBe(403)

    const extSend = await req.human("POST", "/api/community/messages/external-send", {
      headers: { "Content-Type": "application/json" },
      rawBody: "{bad-json",
    })
    expect(extSend.status).toBe(403)
  })

  it("decrypts ENCRYPTION_KEY credentials and dispatches Telegram reply on POST /messages/external-send", async () => {
    const enc = await encryptCredsForTest("test-encryption-key-material", {
      platform: "telegram",
      botToken: "123456:TEST_TOKEN",
    })
    mockGetBotImReplyRef.mockResolvedValue({
      id: "ref_1",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      triggerId: "trig_1",
      platform: "telegram",
      targetJson: JSON.stringify({ platform: "telegram", chatId: "999", messageId: "42" }),
      expiresAtMs: Date.now() + 60_000,
    })
    mockGetBotWebhookById.mockResolvedValue({ id: "trig_1", enabled: true, outboundCredsEnc: enc })
    mockRecordBotWebhookDelivery.mockResolvedValue(undefined)

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ ok: true, result: { message_id: 77 } }),
    )
    try {
      const res = await req.bot("POST", "/api/community/messages/external-send", {
        body: { externalRef: "ext_tg_ref_1", text: "Hello Telegram" },
      })
      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toMatchObject({ state: "sent", platform: "telegram" })
      expect(fetchSpy).toHaveBeenCalledOnce()
      expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("api.telegram.org/bot123456%3ATEST_TOKEN/sendMessage")
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("returns 410 for expired external reply ref and 409 for paused trigger", async () => {
    mockGetBotImReplyRef.mockResolvedValueOnce({
      id: "ref_old",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      triggerId: "trig_1",
      platform: "telegram",
      targetJson: "{}",
      expiresAtMs: Date.now() - 1000,
    })
    const expiredRes = await req.bot("POST", "/api/community/messages/external-send", {
      body: { externalRef: "ext_tg_ref_old", text: "hi" },
    })
    expect(expiredRes.status).toBe(410)

    mockGetBotImReplyRef.mockResolvedValueOnce({
      id: "ref_paused",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      triggerId: "trig_1",
      platform: "telegram",
      targetJson: "{}",
      expiresAtMs: Date.now() + 60_000,
    })
    mockGetBotWebhookById.mockResolvedValueOnce({ id: "trig_1", enabled: false, outboundCredsEnc: null })
    const pausedRes = await req.bot("POST", "/api/community/messages/external-send", {
      body: { externalRef: "ext_tg_ref_paused", text: "hi" },
    })
    expect(pausedRes.status).toBe(409)
  })
})
