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
const mockGetChannel = vi.fn()
const mockGetChannelType = vi.fn()
const mockGetThreadChannelByParentMessage = vi.fn()
const mockFilterChannelVisibleUserIds = vi.fn()
const mockGetMessageSurfaceAccessContext = vi.fn()
const mockListReactions = vi.fn()
const mockAddReaction = vi.fn()
const mockRemoveReaction = vi.fn()
const mockListMarks = vi.fn()
const mockSetMark = vi.fn()
const mockRemoveMark = vi.fn()
const mockGetMessageMark = vi.fn()
const mockMarkMessage = vi.fn()
const mockUnmarkMessage = vi.fn()
const mockListFollowingMarksForUserInChannel = vi.fn()
const mockListOtherBotMarks = vi.fn()
const mockHasBotChannelFollow = vi.fn()
const mockBuildSetBotChannelFollowStatement = vi.fn()
const mockBuildClearBotChannelFollowStatement = vi.fn()
const mockGetFollowingBotPublicProfile = vi.fn()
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
        getChannel: (...args: unknown[]) => mockGetChannel(...args),
        getChannelType: (...args: unknown[]) => mockGetChannelType(...args),
        getThreadChannelByParentMessage: (...args: unknown[]) =>
          mockGetThreadChannelByParentMessage(...args),
        getMessageSurfaceAccessContext: (...args: unknown[]) =>
          mockGetMessageSurfaceAccessContext(...args),
        listChannelMemberIds: vi.fn(async () => ["human_1"]),
        filterChannelVisibleUserIds: (...args: unknown[]) => mockFilterChannelVisibleUserIds(...args),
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
        getMessageMark: (...args: unknown[]) => mockGetMessageMark(...args),
        markMessage: (...args: unknown[]) => mockMarkMessage(...args),
        unmarkMessage: (...args: unknown[]) => mockUnmarkMessage(...args),
        listFollowingMarksForUserInChannel: (...args: unknown[]) =>
          mockListFollowingMarksForUserInChannel(...args),
        listOtherBotMarks: (...args: unknown[]) => mockListOtherBotMarks(...args),
      },
      communityBotFollow: {
        ...actual.queries.communityBotFollow,
        hasBotChannelFollow: (...args: unknown[]) => mockHasBotChannelFollow(...args),
        buildSetBotChannelFollowStatement: (...args: unknown[]) =>
          mockBuildSetBotChannelFollowStatement(...args),
        buildClearBotChannelFollowStatement: (...args: unknown[]) =>
          mockBuildClearBotChannelFollowStatement(...args),
        getFollowingBotPublicProfile: (...args: unknown[]) =>
          mockGetFollowingBotPublicProfile(...args),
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
    mockFilterChannelVisibleUserIds.mockImplementation(async (_db: unknown, _cid: unknown, ids: string[]) => new Set(ids))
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

describe("community/messages projected side-thread BOT_FOLLOW_UPDATE fanout", () => {
  const setupMarkEnv = () => {
    const wsPayloads: Array<Record<string, unknown>> = []
    const wsFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.body) wsPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return Response.json({ ok: true, sent: 1 })
    })
    const env = makeApiEnv(SECRET, {
      wsFetch,
      overrides: { ENCRYPTION_KEY: "test-encryption-key-material" },
    })
    const followEvents = () =>
      wsPayloads.flatMap((payload) => {
        const event = (payload.event ?? payload) as Record<string, unknown>
        return event.type === "community:bot_follow.update" ? [event] : []
      })
    return { env, followEvents }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth())
    mockGetUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, ownerUserId: "owner_1", deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    mockListOtherBotMarks.mockResolvedValue(new Map())
    mockBuildSetBotChannelFollowStatement.mockResolvedValue(undefined)
    mockBuildClearBotChannelFollowStatement.mockResolvedValue(undefined)
    mockGetFollowingBotPublicProfile.mockResolvedValue({
      id: "bot_1",
      name: "Helper",
      discriminator: "0001",
      image: null,
      avatarVersion: 0,
    })
    mockFilterChannelVisibleUserIds.mockImplementation(async (_db: unknown, _cid: unknown, ids: string[]) => new Set(ids))
  })

  it("emits following on projected side thread and reuses single profile lookup across parent + thread", async () => {
    const { env, followEvents } = setupMarkEnv()
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true,
      channelId: "ch_1",
      messageId: "msg_root",
      channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
    })
    mockGetMessageMark
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "mk_1", note: null, following: true, updatedAt: "2026-12-21T10:00:00.000Z" })
    mockMarkMessage.mockResolvedValueOnce({ following: 1, updatedAt: "2026-12-21T10:00:00.000Z" })
    mockListFollowingMarksForUserInChannel.mockResolvedValueOnce([
      { messageId: "msg_root", channelId: "ch_1", seq: 10, createdAt: "2026-12-21T10:00:00.000Z" },
    ])
    mockHasBotChannelFollow.mockResolvedValueOnce(false).mockResolvedValueOnce(false)
    mockGetThreadChannelByParentMessage.mockResolvedValueOnce({ id: "thr_1", serverId: "srv_1", archived: 0 })

    const res = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env,
      body: { channel: "/team#1234/general", seq: 10, property: { type: "mark", value: true, follow: true } },
    })
    expect(res.status).toBe(200)
    await vi.waitFor(() => {
      expect(followEvents().some((e) => e.channelId === "thr_1" && e.state === "following")).toBe(true)
    })
    expect(mockFilterChannelVisibleUserIds).toHaveBeenCalledWith(expect.anything(), "thr_1", ["bot_1", "owner_1"])
    expect(mockGetFollowingBotPublicProfile).toHaveBeenCalledTimes(1)
  })

  it("suppresses projected broadcasts on both following and unfollowed when owner cannot read the side thread", async () => {
    const { env, followEvents } = setupMarkEnv()
    mockFilterChannelVisibleUserIds.mockResolvedValue(new Set(["bot_1"]))

    // following -> owner excluded (e.g. non-member group_dm or allow_bot_in_private_without_owner)
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true,
      channelId: "gdm_other",
      messageId: "op_other",
      channel: { id: "gdm_other", type: "group_dm", serverId: null, parentChannelId: null, parentMessageId: null },
    })
    mockGetMessageMark
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "mk_o", note: null, following: true, updatedAt: "2026-12-21T10:00:00.000Z" })
    mockMarkMessage.mockResolvedValueOnce({ following: 1, updatedAt: "2026-12-21T10:00:00.000Z" })
    mockListFollowingMarksForUserInChannel.mockResolvedValueOnce([
      { messageId: "op_other", channelId: "gdm_other", seq: 1, createdAt: "2026-12-21T10:00:00.000Z" },
    ])
    mockHasBotChannelFollow.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    mockGetThreadChannelByParentMessage.mockResolvedValueOnce({ id: "th_other", serverId: null, archived: 0 })

    expect(
      (await req.bot("PUT", "/api/community/messages/resolve/properties", {
        env,
        body: { channel: "/.group/gdm_other", seq: 1, property: { type: "mark", value: true, follow: true } },
      })).status,
    ).toBe(200)

    // unfollowed -> owner excluded
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true,
      channelId: "gdm_other",
      messageId: "op_other",
      channel: { id: "gdm_other", type: "group_dm", serverId: null, parentChannelId: null, parentMessageId: null },
    })
    mockUnmarkMessage.mockResolvedValueOnce({ id: "mk_o", following: 1 })
    mockListFollowingMarksForUserInChannel.mockResolvedValueOnce([])
    mockHasBotChannelFollow.mockResolvedValueOnce(false).mockResolvedValueOnce(false)
    mockGetThreadChannelByParentMessage.mockResolvedValueOnce({ id: "th_other", serverId: null, archived: 0 })

    expect(
      (await req.bot("DELETE", "/api/community/messages/resolve/properties", {
        env,
        body: { channel: "/.group/gdm_other", seq: 1, property: { type: "mark", value: true } },
      })).status,
    ).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(followEvents().some((e) => e.channelId === "th_other")).toBe(false)
  })

  it("aborts projected following or unfollowed on concurrent mark races, and skips archived threads", async () => {
    const { env, followEvents } = setupMarkEnv()
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true,
      channelId: "ch_1",
      messageId: "msg_race",
      channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
    })
    mockGetMessageMark.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    mockMarkMessage.mockResolvedValueOnce({ following: 1, updatedAt: "2026-12-21T10:00:00.000Z" })
    mockListFollowingMarksForUserInChannel.mockResolvedValueOnce([
      { messageId: "msg_race", channelId: "ch_1", seq: 12, createdAt: "2026-12-21T10:00:00.000Z" },
    ])
    mockHasBotChannelFollow.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    mockGetThreadChannelByParentMessage.mockResolvedValueOnce({ id: "thr_race", serverId: "srv_1", archived: 0 })

    expect(
      (await req.bot("PUT", "/api/community/messages/resolve/properties", {
        env,
        body: { channel: "/team#1234/general", seq: 12, property: { type: "mark", value: true, follow: true } },
      })).status,
    ).toBe(200)

    // Reverse race: lagging DELETE sees a newer concurrent PUT follow=true in getMessageMark -> must NOT emit stale unfollowed.
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true,
      channelId: "ch_1",
      messageId: "msg_rev_race",
      channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
    })
    mockUnmarkMessage.mockResolvedValueOnce({ id: "mk_rev", following: 1 })
    mockListFollowingMarksForUserInChannel.mockResolvedValueOnce([
      { messageId: "msg_rev_race", channelId: "ch_1", seq: 13, createdAt: "2026-12-21T10:01:00.000Z" },
    ])
    mockHasBotChannelFollow.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    mockGetThreadChannelByParentMessage.mockResolvedValueOnce({ id: "thr_rev_race", serverId: "srv_1", archived: 0 })
    mockGetMessageMark.mockResolvedValueOnce({ id: "mk_rev", note: null, following: true, updatedAt: "2026-12-21T10:01:00.000Z" })
    expect(
      (await req.bot("DELETE", "/api/community/messages/resolve/properties", {
        env,
        body: { channel: "/team#1234/general", seq: 13, property: { type: "mark", value: true } },
      })).status,
    ).toBe(200)

    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true,
      channelId: "ch_1",
      messageId: "msg_arch",
      channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
    })
    mockGetMessageMark.mockResolvedValueOnce(null)
    mockMarkMessage.mockResolvedValueOnce({ following: 1, updatedAt: "2026-12-21T10:02:00.000Z" })
    mockListFollowingMarksForUserInChannel.mockResolvedValueOnce([
      { messageId: "msg_arch", channelId: "ch_1", seq: 11, createdAt: "2026-12-21T10:02:00.000Z" },
    ])
    mockHasBotChannelFollow.mockResolvedValueOnce(true)
    mockGetThreadChannelByParentMessage.mockResolvedValueOnce({ id: "thr_arch", serverId: "srv_1", archived: 1 })
    expect(
      (await req.bot("PUT", "/api/community/messages/resolve/properties", {
        env,
        body: { channel: "/team#1234/general", seq: 11, property: { type: "mark", value: true, follow: true } },
      })).status,
    ).toBe(200)

    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(followEvents()).toEqual([])
  })

  it("emits unfollowed on parent unmark only without direct thread follow, and preserves thread follow on direct/parent overlap", async () => {
    const { env, followEvents } = setupMarkEnv()

    // Parent unmark without direct thread follow -> emits unfollowed for thr_1.
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true,
      channelId: "ch_1",
      messageId: "msg_root",
      channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
    })
    mockUnmarkMessage.mockResolvedValueOnce({ id: "mk_1", following: 1 })
    mockListFollowingMarksForUserInChannel.mockResolvedValueOnce([])
    mockHasBotChannelFollow.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    mockGetThreadChannelByParentMessage.mockResolvedValueOnce({ id: "thr_1", serverId: "srv_1", archived: 0 })
    expect(
      (await req.bot("DELETE", "/api/community/messages/resolve/properties", {
        env,
        body: { channel: "/team#1234/general", seq: 10, property: { type: "mark", value: true } },
      })).status,
    ).toBe(200)
    await vi.waitFor(() => {
      expect(followEvents().some((e) => e.channelId === "thr_1" && e.state === "unfollowed")).toBe(true)
    })

    // Parent follow=false WITH direct thread follow -> suppresses thr_1 unfollowed.
    const countBefore = followEvents().length
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true,
      channelId: "ch_1",
      messageId: "msg_root",
      channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
    })
    mockGetMessageMark.mockResolvedValueOnce({ id: "mk_1", note: null, following: true, updatedAt: "2026-12-21T10:00:00.000Z" })
    mockMarkMessage.mockResolvedValueOnce({ following: 0, updatedAt: "2026-12-21T10:01:00.000Z" })
    mockListFollowingMarksForUserInChannel.mockResolvedValueOnce([])
    mockHasBotChannelFollow.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    mockGetThreadChannelByParentMessage.mockResolvedValueOnce({ id: "thr_1", serverId: "srv_1", archived: 0 })
    expect(
      (await req.bot("PUT", "/api/community/messages/resolve/properties", {
        env,
        body: { channel: "/team#1234/general", seq: 10, property: { type: "mark", value: true, follow: false } },
      })).status,
    ).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(followEvents().slice(countBefore)).toEqual([])
  })

  it("suppresses direct thread unfollowed while parent message mark stays following, emits when cleared, and preserves forum opener routing", async () => {
    const { env, followEvents } = setupMarkEnv()

    // Direct thread unmark suppressed when parent message mark still has following=true.
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true,
      channelId: "thr_1",
      messageId: "msg_reply_1",
      channel: { id: "thr_1", type: "thread", serverId: "srv_1", parentChannelId: "ch_1", parentMessageId: "msg_root" },
    })
    mockGetChannelType.mockResolvedValueOnce("text")
    mockUnmarkMessage.mockResolvedValueOnce({ id: "mk_reply", following: 1 })
    mockListFollowingMarksForUserInChannel.mockResolvedValueOnce([])
    mockHasBotChannelFollow.mockResolvedValueOnce(true)
    mockGetMessageMark.mockResolvedValueOnce({ id: "mk_root", note: null, following: true, updatedAt: "2026-12-21T10:00:00.000Z" })
    expect(
      (await req.bot("DELETE", "/api/community/messages/resolve/properties", {
        env,
        body: { channel: "/team#1234/general/#10", seq: 1, property: { type: "mark", value: true } },
      })).status,
    ).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(followEvents()).toEqual([])

    // Direct thread unmark emits unfollowed when parent message mark is not following.
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true,
      channelId: "thr_1",
      messageId: "msg_reply_2",
      channel: { id: "thr_1", type: "thread", serverId: "srv_1", parentChannelId: "ch_1", parentMessageId: "msg_root" },
    })
    mockGetChannelType.mockResolvedValueOnce("text")
    mockUnmarkMessage.mockResolvedValueOnce({ id: "mk_reply_2", following: 1 })
    mockListFollowingMarksForUserInChannel.mockResolvedValueOnce([])
    mockHasBotChannelFollow.mockResolvedValueOnce(true)
    mockGetMessageMark.mockResolvedValueOnce(null)
    expect(
      (await req.bot("DELETE", "/api/community/messages/resolve/properties", {
        env,
        body: { channel: "/team#1234/general/#10", seq: 2, property: { type: "mark", value: true } },
      })).status,
    ).toBe(200)
    await vi.waitFor(() => {
      expect(followEvents().some((e) => e.channelId === "thr_1" && e.state === "unfollowed")).toBe(true)
    })

    // Forum opener mark+follow routes directly to forum post channel without duplicate projected events.
    const beforeForum = followEvents().length
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true,
      channelId: "ch_forum",
      messageId: "msg_forum_op",
      channel: { id: "ch_forum", type: "forum", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
    })
    mockGetThreadChannelByParentMessage.mockResolvedValueOnce({ id: "post_1", serverId: "srv_1", archived: 0 })
    mockGetMessageMark.mockResolvedValueOnce(null)
    mockMarkMessage.mockResolvedValueOnce({ following: 1, updatedAt: "2026-12-21T10:05:00.000Z" })
    mockListFollowingMarksForUserInChannel.mockResolvedValueOnce([
      { messageId: "msg_forum_op", channelId: "ch_forum", seq: 5, createdAt: "2026-12-21T10:05:00.000Z" },
    ])
    mockHasBotChannelFollow.mockResolvedValueOnce(false)
    expect(
      (await req.bot("PUT", "/api/community/messages/resolve/properties", {
        env,
        body: { channel: "/team#1234/ideas", seq: 5, property: { type: "mark", value: true, follow: true } },
      })).status,
    ).toBe(200)
    await vi.waitFor(() => {
      expect(followEvents().slice(beforeForum)).toHaveLength(1)
    })
    expect(followEvents().slice(beforeForum)[0]).toMatchObject({ channelId: "post_1", state: "following" })
  })
})
