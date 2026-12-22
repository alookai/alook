import { mockMessagingKernelFromLegacyQueries } from "../../../test/messaging-kernel-v2/legacy-route-mock"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeChannelSurfaceContext,
  makeHumanSession,
  makeRunnerKeyAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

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

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
    getUsersByIds: vi.fn(async () => []),
    getUsersByHandlesInternal: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
  },
  communityBotTask: {
    appendBotTaskEvent: vi.fn(),
  },
  communityMember: {
    listMemberUserIds: vi.fn(async () => ["human_1"]),
    getMembersByUserIds: vi.fn(async () => []),
  },
  communityFriendship: {
    checkFriendshipRelationsBatch: vi.fn(async () => ({ acceptedTargetIds: new Set<string>(), blockedTargetIds: new Set<string>(), usersById: new Map() })),
  },
  communityChannel: {
    getChannel: vi.fn(),
    getChannelType: vi.fn(),
    getThreadChannelByParentMessage: vi.fn(),
    getMessageSurfaceAccessContext: vi.fn(),
    listChannelMemberIds: vi.fn(async () => ["human_1"]),
    filterChannelVisibleUserIds: vi.fn(),
  },
  communityMessage: {
    getMessage: vi.fn(),
  },
  communityReaction: {
    listMessageReactions: vi.fn(),
    addReaction: vi.fn(),
    removeReaction: vi.fn(),
  },
  communityMessageMark: {
    listMessageMarks: vi.fn(),
    setMessageMark: vi.fn(),
    removeMessageMark: vi.fn(),
    getMessageMark: vi.fn(),
    markMessage: vi.fn(),
    unmarkMessage: vi.fn(),
    listFollowingMarksForUserInChannel: vi.fn(),
    listOtherBotMarks: vi.fn(),
  },
  communityBotFollow: {
    hasBotChannelFollow: vi.fn(),
    buildSetBotChannelFollowStatement: vi.fn(),
    buildClearBotChannelFollowStatement: vi.fn(),
    getFollowingBotPublicProfile: vi.fn(),
  },
  communityBotWebhook: {
    getBotImReplyRef: vi.fn(),
    getBotWebhookById: vi.fn(),
    createBotWebhookDelivery: vi.fn(),
  },
  communityAttachment: {
    getOwnedAttachmentById: vi.fn(),
    getReadableAttachmentById: vi.fn(),
    getBotAttachableAttachmentById: vi.fn(),
  },
}))

vi.mock("@alook/shared/messaging-kernel", () => mockMessagingKernelFromLegacyQueries(q))
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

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
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth())
    q.user.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    q.communityChannel.filterChannelVisibleUserIds.mockImplementation(
      async (_db: unknown, _cid: unknown, ids: string[]) => new Set(ids),
    )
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
    q.communityMessage.getMessage.mockResolvedValue({ id: "msg_1", channelId: "ch_1", deletedAt: null })
    q.communityChannel.getChannelType.mockResolvedValue("text")
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    q.communityReaction.addReaction.mockImplementation(async (_db: unknown, args: { emoji: string }) => ({
      messageId: "msg_1",
      userId: "human_1",
      emoji: args.emoji,
    }))
    q.communityReaction.removeReaction.mockResolvedValue(true)

    const putPercent = await req.human("PUT", "/api/community/messages/msg_1/reactions/%25")
    expect(putPercent.status).toBe(200)
    expect(q.communityReaction.addReaction).toHaveBeenCalledWith(expect.anything(), {
      messageId: "msg_1",
      userId: "human_1",
      emoji: "%",
    })

    const delPercent = await req.human("DELETE", "/api/community/messages/msg_1/reactions/%25")
    expect(delPercent.status).toBe(204)
    expect(q.communityReaction.removeReaction).toHaveBeenCalledWith(expect.anything(), {
      messageId: "msg_1",
      userId: "human_1",
      emoji: "%",
    })

    const putDoubleEncoded = await req.human(
      "PUT",
      "/api/community/messages/msg_1/reactions/%25F0%259F%2591%258D",
    )
    expect(putDoubleEncoded.status).toBe(200)
    expect(q.communityReaction.addReaction).toHaveBeenLastCalledWith(expect.anything(), {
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
    q.communityBotWebhook.getBotImReplyRef.mockResolvedValue({
      id: "ref_1",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      triggerId: "trig_1",
      platform: "telegram",
      targetJson: JSON.stringify({ platform: "telegram", chatId: "999", messageId: "42" }),
      expiresAtMs: Date.now() + 60_000,
    })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValue({ id: "trig_1", enabled: true, outboundCredsEnc: enc })
    q.communityBotWebhook.createBotWebhookDelivery.mockResolvedValue(undefined)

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
    q.communityBotWebhook.getBotImReplyRef.mockResolvedValueOnce({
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

    q.communityBotWebhook.getBotImReplyRef.mockResolvedValueOnce({
      id: "ref_paused",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      triggerId: "trig_1",
      platform: "telegram",
      targetJson: "{}",
      expiresAtMs: Date.now() + 60_000,
    })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce({ id: "trig_1", enabled: false, outboundCredsEnc: null })
    const pausedRes = await req.bot("POST", "/api/community/messages/external-send", {
      body: { externalRef: "ext_tg_ref_paused", text: "hi" },
    })
    expect(pausedRes.status).toBe(409)
  })

  it("enforces bot self-ownership and uploadScope='bot' on POST /messages/external-send attachments", async () => {
    const enc = await encryptCredsForTest("test-encryption-key-material", {
      platform: "telegram",
      botToken: "123456:TEST_TOKEN",
    })
    const setupReplyRef = () => {
      q.communityBotWebhook.getBotImReplyRef.mockResolvedValueOnce({
        id: "ref_att",
        ownerUserId: "owner_1",
        botUserId: "bot_1",
        triggerId: "trig_1",
        platform: "telegram",
        targetJson: JSON.stringify({ platform: "telegram", chatId: "999", messageId: "42" }),
        expiresAtMs: Date.now() + 60_000,
      })
      q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce({
        id: "trig_1",
        enabled: true,
        outboundCredsEnc: enc,
      })
    }
    const mediaMap = new Map<string, Uint8Array>([
      ["attachments/sha256/botfile", new TextEncoder().encode("safe bot report")],
      ["attachments/sha256/dmfile", new TextEncoder().encode("private owner secret")],
    ])
    const env = makeApiEnv(SECRET, {
      overrides: {
        ENCRYPTION_KEY: "test-encryption-key-material",
        COMMUNITY_MEDIA: {
          get: vi.fn(async (key: string) => {
            const bytes = mediaMap.get(key)
            if (!bytes) return null
            return {
              arrayBuffer: async () => bytes.slice().buffer,
              httpMetadata: { contentType: "text/plain" },
            }
          }),
        } as unknown as R2Bucket,
      },
    })

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ ok: true, result: { message_id: 88 } }),
    )
    try {
      // 1:1 DM attachment readable by bot MUST NOT be forwarded outward (getBotAttachableAttachmentById returns null)
      setupReplyRef()
      q.communityAttachment.getBotAttachableAttachmentById.mockResolvedValueOnce(null)
      q.communityAttachment.getReadableAttachmentById.mockResolvedValueOnce({
        id: "att_human_dm",
        uploaderId: "owner_1",
        r2Key: "attachments/sha256/dmfile",
        filename: "taxes.txt",
        contentType: "text/plain",
        size: 20,
        uploadScope: "human",
      })
      const humanDenied = await req.bot("POST", "/api/community/messages/external-send", {
        env,
        body: { externalRef: "ext_tg_ref_1", text: "here", attachments: ["att_human_dm"] },
      })
      expect(humanDenied.status).toBe(403)
      await expect(humanDenied.json()).resolves.toMatchObject({
        code: "ATTACHMENT_FORWARD_FORBIDDEN",
        hint: expect.stringContaining("1:1 DM attachments cannot be forwarded outward"),
      })
      expect(q.communityAttachment.getBotAttachableAttachmentById).toHaveBeenLastCalledWith(
        expect.anything(),
        "att_human_dm",
        "bot_1",
        { ownUploadScope: "bot" },
      )
      expect(q.communityAttachment.getReadableAttachmentById).not.toHaveBeenCalled()
      expect(fetchSpy).not.toHaveBeenCalled()

      // 'remote_clone' attachment is rejected even if returned
      setupReplyRef()
      q.communityAttachment.getBotAttachableAttachmentById.mockResolvedValueOnce({
        id: "att_remote_clone",
        uploaderId: "bot_1",
        r2Key: "attachments/sha256/dmfile",
        filename: "secret.txt",
        contentType: "text/plain",
        size: 20,
        uploadScope: "remote_clone",
      })
      const remoteRes = await req.bot("POST", "/api/community/messages/external-send", {
        env,
        body: { externalRef: "ext_tg_ref_1", text: "leak", attachments: ["att_remote_clone"] },
      })
      expect(remoteRes.status).toBe(403)
      await expect(remoteRes.json()).resolves.toMatchObject({
        code: "ATTACHMENT_FORWARD_FORBIDDEN",
      })
      expect(fetchSpy).not.toHaveBeenCalled()

      // Server-channel human attachment (returned by getBotAttachableAttachmentById) succeeds
      setupReplyRef()
      q.communityBotWebhook.createBotWebhookDelivery.mockResolvedValueOnce(undefined)
      q.communityAttachment.getBotAttachableAttachmentById.mockResolvedValueOnce({
        id: "att_server_human",
        uploaderId: "owner_1",
        r2Key: "attachments/sha256/botfile",
        filename: "channel-report.txt",
        contentType: "text/plain",
        size: 15,
        uploadScope: "human",
      })
      const serverAllowed = await req.bot("POST", "/api/community/messages/external-send", {
        env,
        body: { externalRef: "ext_tg_ref_1", text: "from server", attachments: ["att_server_human"] },
      })
      expect(serverAllowed.status).toBe(200)

      // Bot's own 'bot'-scoped attachment succeeds
      setupReplyRef()
      q.communityBotWebhook.createBotWebhookDelivery.mockResolvedValueOnce(undefined)
      q.communityAttachment.getBotAttachableAttachmentById.mockResolvedValueOnce({
        id: "att_bot_ok",
        uploaderId: "bot_1",
        r2Key: "attachments/sha256/botfile",
        filename: "report.txt",
        contentType: "text/plain",
        size: 15,
        uploadScope: "bot",
      })
      const okRes = await req.bot("POST", "/api/community/messages/external-send", {
        env,
        body: { externalRef: "ext_tg_ref_1", text: "report", attachments: ["att_bot_ok"] },
      })
      expect(okRes.status).toBe(200)
      await expect(okRes.json()).resolves.toMatchObject({ state: "sent", attachmentCount: 1 })
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    } finally {
      fetchSpy.mockRestore()
    }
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
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth())
    q.user.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, ownerUserId: "owner_1", deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    q.communityMessageMark.listOtherBotMarks.mockResolvedValue(new Map())
    q.communityBotFollow.buildSetBotChannelFollowStatement.mockResolvedValue(undefined)
    q.communityBotFollow.buildClearBotChannelFollowStatement.mockResolvedValue(undefined)
    q.communityBotFollow.getFollowingBotPublicProfile.mockResolvedValue({
      id: "bot_1",
      name: "Helper",
      discriminator: "0001",
      image: null,
      avatarVersion: 0,
    })
    q.communityChannel.filterChannelVisibleUserIds.mockImplementation(
      async (_db: unknown, _cid: unknown, ids: string[]) => new Set(ids),
    )
  })

  it("emits following on projected side thread and reuses single profile lookup across parent + thread", async () => {
    const { env, followEvents } = setupMarkEnv()
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true,
      channelId: "ch_1",
      messageId: "msg_root",
      channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
    })
    q.communityMessageMark.getMessageMark
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "mk_1", note: null, following: true, updatedAt: "2026-12-21T10:00:00.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, updatedAt: "2026-12-21T10:00:00.000Z" })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([
      { messageId: "msg_root", channelId: "ch_1", seq: 10, createdAt: "2026-12-21T10:00:00.000Z" },
    ])
    q.communityBotFollow.hasBotChannelFollow.mockResolvedValueOnce(false).mockResolvedValueOnce(false)
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValueOnce({ id: "thr_1", serverId: "srv_1", archived: 0 })

    const res = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env,
      body: { channel: "/team#1234/general", seq: 10, property: { type: "mark", value: true, follow: true } },
    })
    expect(res.status).toBe(200)
    await vi.waitFor(() => {
      expect(followEvents().some((e) => e.channelId === "thr_1" && e.state === "following")).toBe(true)
    })
    expect(q.communityChannel.filterChannelVisibleUserIds).toHaveBeenCalledWith(expect.anything(), "thr_1", ["bot_1", "owner_1"])
    expect(q.communityBotFollow.getFollowingBotPublicProfile).toHaveBeenCalledTimes(1)
  })

  it("suppresses projected broadcasts on both following and unfollowed when owner cannot read the side thread", async () => {
    const { env, followEvents } = setupMarkEnv()
    q.communityChannel.filterChannelVisibleUserIds.mockResolvedValue(new Set(["bot_1"]))

    // following -> owner excluded (e.g. non-member group_dm or allow_bot_in_private_without_owner)
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true,
      channelId: "gdm_other",
      messageId: "op_other",
      channel: { id: "gdm_other", type: "group_dm", serverId: null, parentChannelId: null, parentMessageId: null },
    })
    q.communityMessageMark.getMessageMark
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "mk_o", note: null, following: true, updatedAt: "2026-12-21T10:00:00.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, updatedAt: "2026-12-21T10:00:00.000Z" })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([
      { messageId: "op_other", channelId: "gdm_other", seq: 1, createdAt: "2026-12-21T10:00:00.000Z" },
    ])
    q.communityBotFollow.hasBotChannelFollow.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValueOnce({ id: "th_other", serverId: null, archived: 0 })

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
    q.communityMessageMark.unmarkMessage.mockResolvedValueOnce({ id: "mk_o", following: 1 })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([])
    q.communityBotFollow.hasBotChannelFollow.mockResolvedValueOnce(false).mockResolvedValueOnce(false)
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValueOnce({ id: "th_other", serverId: null, archived: 0 })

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
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, updatedAt: "2026-12-21T10:00:00.000Z" })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([
      { messageId: "msg_race", channelId: "ch_1", seq: 12, createdAt: "2026-12-21T10:00:00.000Z" },
    ])
    q.communityBotFollow.hasBotChannelFollow.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValueOnce({ id: "thr_race", serverId: "srv_1", archived: 0 })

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
    q.communityMessageMark.unmarkMessage.mockResolvedValueOnce({ id: "mk_rev", following: 1 })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([
      { messageId: "msg_rev_race", channelId: "ch_1", seq: 13, createdAt: "2026-12-21T10:01:00.000Z" },
    ])
    q.communityBotFollow.hasBotChannelFollow.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValueOnce({ id: "thr_rev_race", serverId: "srv_1", archived: 0 })
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_rev", note: null, following: true, updatedAt: "2026-12-21T10:01:00.000Z" })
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
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null)
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, updatedAt: "2026-12-21T10:02:00.000Z" })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([
      { messageId: "msg_arch", channelId: "ch_1", seq: 11, createdAt: "2026-12-21T10:02:00.000Z" },
    ])
    q.communityBotFollow.hasBotChannelFollow.mockResolvedValueOnce(true)
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValueOnce({ id: "thr_arch", serverId: "srv_1", archived: 1 })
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
    q.communityMessageMark.unmarkMessage.mockResolvedValueOnce({ id: "mk_1", following: 1 })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([])
    q.communityBotFollow.hasBotChannelFollow.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValueOnce({ id: "thr_1", serverId: "srv_1", archived: 0 })
    expect(
      (await req.bot("DELETE", "/api/community/messages/resolve/properties", {
        env,
        body: { channel: "/team#1234/general", seq: 10, property: { type: "mark", value: true } },
      })).status,
    ).toBe(200)
    await vi.waitFor(() => {
      expect(followEvents().some((e) => e.channelId === "thr_1" && e.state === "unfollowed")).toBe(true)
    })

    // Parent blocked=true (pausing follow) WITH direct thread follow -> suppresses thr_1 unfollowed.
    const countBefore = followEvents().length
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true,
      channelId: "ch_1",
      messageId: "msg_root",
      channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
    })
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: null, following: true, updatedAt: "2026-12-21T10:00:00.000Z" })
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{ id: "u_gus", name: "gus", discriminator: "1813", ownerUserId: null }])
    q.communityChannel.filterChannelVisibleUserIds.mockResolvedValueOnce(new Set(["u_gus"]))
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 0, blocked: 1, blockedBy: '["u_gus"]', updatedAt: "2026-12-21T10:01:00.000Z" })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([])
    q.communityBotFollow.hasBotChannelFollow.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValueOnce({ id: "thr_1", serverId: "srv_1", archived: 0 })
    expect(
      (await req.bot("PUT", "/api/community/messages/resolve/properties", {
        env,
        body: { channel: "/team#1234/general", seq: 10, property: { type: "mark", value: true, blocked: true, blockedBy: ["@gus#1813"] } },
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
    q.communityChannel.getChannelType.mockResolvedValueOnce("text")
    q.communityMessageMark.unmarkMessage.mockResolvedValueOnce({ id: "mk_reply", following: 1 })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([])
    q.communityBotFollow.hasBotChannelFollow.mockResolvedValueOnce(true)
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_root", note: null, following: true, updatedAt: "2026-12-21T10:00:00.000Z" })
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
    q.communityChannel.getChannelType.mockResolvedValueOnce("text")
    q.communityMessageMark.unmarkMessage.mockResolvedValueOnce({ id: "mk_reply_2", following: 1 })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([])
    q.communityBotFollow.hasBotChannelFollow.mockResolvedValueOnce(true)
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null)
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
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValueOnce({ id: "post_1", serverId: "srv_1", archived: 0 })
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null)
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, updatedAt: "2026-12-21T10:05:00.000Z" })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([
      { messageId: "msg_forum_op", channelId: "ch_forum", seq: 5, createdAt: "2026-12-21T10:05:00.000Z" },
    ])
    q.communityBotFollow.hasBotChannelFollow.mockResolvedValueOnce(false)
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
