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
    await expect(getRes.json()).resolves.toEqual({
      error: "human session required",
      code: "human_session_required",
    })

    const putRes = await req.bot("PUT", "/api/community/messages/msg_1/reactions/%F0%9F%91%8D", {
      body: { message: "/srv#1234/ch#1" },
    })
    expect(putRes.status).toBe(404)
    await expect(putRes.json()).resolves.toEqual({ error: "not found", code: "not_found" })

    const delRes = await req.bot("DELETE", "/api/community/messages/msg_1/reactions/%F0%9F%91%8D")
    expect(delRes.status).toBe(404)
    await expect(delRes.json()).resolves.toEqual({ error: "not found", code: "not_found" })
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

  it("rejects malformed property payloads on PUT /messages/resolve/properties", async () => {
    const { env } = setupMarkEnv()
    const cases: Array<{ property: unknown; expectedError: string; expectedCode: string }> = [
      { property: "not-an-object", expectedError: "property must be an object", expectedCode: "invalid_property" },
      {
        property: { type: "unknown", value: true },
        expectedError: "unknown property type",
        expectedCode: "unknown_property_type",
      },
      {
        property: { type: "emoji", value: "👍", extra: 1 },
        expectedError: "invalid property fields",
        expectedCode: "invalid_property_fields",
      },
    ]
    for (const { property, expectedError, expectedCode } of cases) {
      mockResolveMessageRefForBot.mockResolvedValueOnce({
        ok: true,
        channelId: "ch_1",
        messageId: "msg_1",
        channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
      })
      const res = await req.bot("PUT", "/api/community/messages/resolve/properties", {
        env,
        body: { channel: "/team#1234/general", seq: 1, property },
      })
      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toEqual({ error: expectedError, code: expectedCode })
    }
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

  it("bound-parallelizes external-send attachment fetch & Slack/Feishu uploads with exact order, error precedence, and error-branch coverage", async () => {
    const { sendFeishuAttachments, sendSlackAttachments } = await import("../../services/bot-external-send")
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))
    const makeAtt = (filename: string, contentType = "text/plain") => ({
      bytes: new Uint8Array([1, 2, 3]), filename, contentType, size: 3,
    })
    const callSlack = (atts: ReturnType<typeof makeAtt>[], fetchImpl: typeof fetch, text = "ordered") =>
      sendSlackAttachments("xoxb-1", { platform: "slack", channel: "C1" }, text, atts, fetchImpl)
    const callFeishu = (atts: ReturnType<typeof makeAtt>[], fetchImpl: typeof fetch, text = "hello") =>
      sendFeishuAttachments({}, "trig_1", "cn", "app_1", "sec_1", { platform: "feishu", chatId: "oc_1" }, text, atts, fetchImpl)

    // 1. /external-send: Index 0 fails 403 slowly while Index 1 fails 502 quickly -> Index 0's 403 wins
    const credsEnc = await encryptCredsForTest("test-encryption-key-material", { platform: "slack", botToken: "xoxb-test" })
    q.communityBotWebhook.getBotImReplyRef.mockResolvedValueOnce({
      ref: "ext_sl_ref_1", ownerUserId: "human_1", triggerId: "wh_sl_1", platform: "slack",
      targetJson: JSON.stringify({ platform: "slack", channel: "C123" }), expiresAtMs: Date.now() + 60_000,
    })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce({
      id: "wh_sl_1", ownerUserId: "human_1", enabled: true, provider: "slack", config: {}, outboundCredsEnc: credsEnc,
    })
    q.communityBotWebhook.createBotWebhookDelivery.mockResolvedValueOnce({ inserted: true })
    q.communityAttachment.getBotAttachableAttachmentById.mockImplementation(async (_db: unknown, id: string) => {
      await delay(id === "att_0" ? 30 : 5)
      if (id === "att_0") return null
      return { id, r2Key: `r2/${id}`, filename: `${id}.txt`, contentType: "text/plain", size: 4, uploadScope: "bot" }
    })
    const errEnv = makeApiEnv(SECRET, {
      overrides: { ENCRYPTION_KEY: "test-encryption-key-material", COMMUNITY_MEDIA: { get: async () => null } as unknown as R2Bucket },
    })
    const errRes = await req.bot("POST", "/api/community/messages/external-send", {
      env: errEnv,
      body: { externalRef: "ext_sl_ref_1", text: "hi", attachments: ["att_0", "att_1"] },
    })
    expect(errRes.status).toBe(403)
    expect(await errRes.json()).toMatchObject({ code: "ATTACHMENT_FORWARD_FORBIDDEN" })

    // 2. Slack multi-attachment upload order + out-of-order failure precedence + transfer/scope/throw error branches
    const slackUploadOrder: string[] = []
    let slackActive = 0
    let slackPeak = 0
    const slackOk = await callSlack([makeAtt("a.txt"), makeAtt("b.txt"), makeAtt("c.txt")], vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url)
      if (s.includes("getUploadURLExternal")) {
        slackActive += 1
        slackPeak = Math.max(slackPeak, slackActive)
        const name = new URLSearchParams(String(init?.body ?? "")).get("filename") ?? ""
        await delay(name === "a.txt" ? 30 : name === "b.txt" ? 15 : 5)
        slackActive -= 1
        return Response.json({ ok: true, upload_url: `https://files.slack.com/${name}`, file_id: `F_${name}` })
      }
      if (s.includes("files.slack.com/")) return new Response("ok", { status: 200 })
      const files = (JSON.parse(String(init?.body ?? "{}")) as { files: Array<{ id: string; title: string }> }).files
      slackUploadOrder.push(...files.map((f) => f.title))
      return Response.json({ ok: true, files })
    }) as unknown as typeof fetch)
    expect(slackOk).toEqual({ ok: true, messageId: "F_a.txt" })
    expect(slackPeak).toBeGreaterThan(1)
    expect(slackUploadOrder).toEqual(["a.txt", "b.txt", "c.txt"])

    let completeCalled = false
    const slackFailRes = await callSlack([makeAtt("a.txt"), makeAtt("b.txt"), makeAtt("c.txt")], vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("completeUploadExternal")) {
        completeCalled = true
        return Response.json({ ok: true })
      }
      const name = new URLSearchParams(String(init?.body ?? "")).get("filename") ?? ""
      await delay(name === "a.txt" ? 30 : 5)
      return Response.json({ ok: false, error: name === "a.txt" ? "missing_scope" : "err_1" })
    }) as unknown as typeof fetch)
    expect(slackFailRes).toEqual({ ok: false, error: "Slack missing_scope (ensure files:write scope is granted)" })
    expect(completeCalled).toBe(false)

    // Slack upload_url transfer non-ok + fetch throw: attachment-only fails, text + failed file falls back to chat.postMessage
    expect(await callSlack([makeAtt("x.txt")], vi.fn(async (url: string | URL | Request) =>
      String(url).includes("getUploadURLExternal")
        ? Response.json({ ok: true, upload_url: "https://files.slack.com/x", file_id: "F_x" })
        : new Response("fail", { status: 500 }),
    ) as unknown as typeof fetch, "")).toEqual({ ok: false, error: "Slack upload_url transfer failed (500)" })
    const slackThrowFetch = vi.fn(async () => {
      throw new Error("slack net down")
    }) as unknown as typeof fetch
    expect(await callSlack([makeAtt("x.txt")], slackThrowFetch, "")).toEqual({
      ok: false,
      error: "slack net down",
    })
    const slackFallbackFetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url)
      if (s.includes("getUploadURLExternal")) {
        return Response.json({
          ok: true,
          upload_url: "https://files.slack.com/x",
          file_id: "F_x",
        })
      }
      if (s.includes("chat.postMessage")) {
        return Response.json({ ok: true, ts: "1700.fallback" })
      }
      return new Response("fail", { status: 500 })
    }) as unknown as typeof fetch
    expect(await callSlack([makeAtt("x.txt")], slackFallbackFetch, "ordered")).toEqual({
      ok: true,
      messageId: "1700.fallback",
      attachmentCount: 0,
      failedAttachments: [
        {
          index: 0,
          filename: "x.txt",
          code: "upload_failed",
          reason: "Slack upload_url transfer failed (500)",
        },
      ],
    })

    // 3. Feishu pipelined upload (image + opus + mp4 + file types), mid-pipeline cancel, send fail & throw
    const feishuSent: string[] = []
    let fsActive = 0
    let fsPeak = 0
    const feishuOk = await callFeishu(
      [makeAtt("pic.png", "image/png"), makeAtt("voice.opus", "audio/ogg"), makeAtt("clip.mp4", "video/mp4"), makeAtt("doc.txt", "text/plain")],
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const s = String(url)
        if (s.includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: "t_1", expire: 7200 })
        if (s.includes("/im/v1/images") || s.includes("/im/v1/files")) {
          fsActive += 1
          fsPeak = Math.max(fsPeak, fsActive)
          const isImg = s.includes("/images")
          const name = isImg ? "pic.png" : String((init?.body as FormData).get("file_name") ?? "")
          await delay(isImg ? 30 : name === "voice.opus" ? 15 : 5)
          fsActive -= 1
          return Response.json({ code: 0, data: isImg ? { image_key: "ik_pic" } : { file_key: `fk_${name}` } })
        }
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { msg_type: string; content: string }
        const inner = JSON.parse(parsed.content) as { text?: string; file_key?: string; image_key?: string }
        feishuSent.push(`${parsed.msg_type}:${inner.text ?? inner.image_key ?? inner.file_key}`)
        return Response.json({ code: 0, data: { message_id: `om_${feishuSent.length}` } })
      }) as unknown as typeof fetch,
    )
    expect(feishuOk).toEqual({ ok: true, messageId: "om_5" })
    expect(fsPeak).toBeGreaterThan(1)
    expect(feishuSent).toEqual(["text:hello", "image:ik_pic", "audio:fk_voice.opus", "media:fk_clip.mp4", "file:fk_doc.txt"])

    // Fatal Feishu permission error (403 / 99991672) short-circuits remaining pipeline uploads
    const fsUploaded: string[] = []
    const fsFailRes = await callFeishu(
      ["f0.txt", "f1.txt", "f2.txt", "f3.txt", "f4.txt", "f5.txt"].map((n) => makeAtt(n)),
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: "t_2", expire: 7200 })
        const name = String((init?.body as FormData).get("file_name") ?? "")
        fsUploaded.push(name)
        if (name === "f0.txt") return Response.json({ code: 99991672, msg: "f0 forbidden" }, { status: 403 })
        await delay(25)
        return Response.json({ code: 0, data: { file_key: `fk_${name}` } })
      }) as unknown as typeof fetch,
      "",
    )
    expect(fsFailRes).toEqual({ ok: false, error: "f0 forbidden" })
    expect(fsUploaded).not.toContain("f4.txt")
    expect(fsUploaded).not.toContain("f5.txt")

    // Feishu upload throw + send failure + send throw
    expect(await callFeishu([makeAtt("t.txt")], vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: "t_3", expire: 7200 })
      throw new Error("feishu upload net err")
    }) as unknown as typeof fetch, "")).toEqual({ ok: false, error: "feishu upload net err" })

    expect(await callFeishu([makeAtt("s.txt")], vi.fn(async (url: string | URL | Request) => {
      const s = String(url)
      if (s.includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: "t_4", expire: 7200 })
      if (s.includes("/im/v1/files")) return Response.json({ code: 0, data: { file_key: "fk_s" } })
      throw new Error("feishu send net err")
    }) as unknown as typeof fetch, "")).toEqual({ ok: false, error: "feishu send net err" })

    expect(await callFeishu([makeAtt("s2.txt")], vi.fn(async (url: string | URL | Request) => {
      const s = String(url)
      if (s.includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: "t_5", expire: 7200 })
      if (s.includes("/im/v1/files")) return Response.json({ code: 0, data: { file_key: "fk_s2" } })
      return Response.json({ code: 400, msg: "send rejected" }, { status: 400 })
    }) as unknown as typeof fetch, "")).toEqual({ ok: false, error: "send rejected" })
  })

  it("blocks /external-send with 403 when target sender is no longer allowed by trigger access policy", async () => {
    const credsEnc = await encryptCredsForTest("test-encryption-key-material", {
      platform: "slack",
      botToken: "xoxb-test",
    })
    q.communityBotWebhook.getBotImReplyRef.mockResolvedValueOnce({
      ref: "ext_sl_revoked",
      ownerUserId: "human_1",
      triggerId: "wh_sl_1",
      platform: "slack",
      targetJson: JSON.stringify({
        platform: "slack",
        channel: "D123",
        senderId: "U_REVOKED",
        senderUsername: "revoked_user",
      }),
      expiresAtMs: Date.now() + 60_000,
    })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce({
      id: "wh_sl_1",
      ownerUserId: "human_1",
      enabled: true,
      provider: "slack",
      config: { accessPolicy: "allowlist", allowedSenders: ["U_OWNER"], requireMentionInGroups: true },
      outboundCredsEnc: credsEnc,
    })
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    try {
      const env = makeApiEnv(SECRET, { overrides: { ENCRYPTION_KEY: "test-encryption-key-material" } })
      const res = await req.bot("POST", "/api/community/messages/external-send", {
        env,
        body: { externalRef: "ext_sl_revoked", text: "sensitive reply" },
      })
      expect(res.status).toBe(403)
      await expect(res.json()).resolves.toMatchObject({
        error: "IM recipient is no longer allowed by access policy",
      })
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("returns 200 with actual attachmentCount, redacted failedAttachments, lastError summary, and 0-PII WAE telemetry on partial /external-send", async () => {
    const credsEnc = await encryptCredsForTest("test-encryption-key-material", {
      platform: "slack",
      botToken: "xoxb-secret-token-999",
    })
    const waePoints: Array<{ blobs?: string[]; doubles?: number[] }> = []
    const env = makeApiEnv(SECRET, {
      overrides: {
        ENCRYPTION_KEY: "test-encryption-key-material",
        ANALYTICS: {
          writeDataPoint: (point: { blobs?: string[]; doubles?: number[] }) => {
            waePoints.push(point)
          },
        } as unknown as AnalyticsEngineDataset,
        COMMUNITY_MEDIA: {
          get: async (key: string) => ({
            arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
            httpMetadata: { contentType: key.endsWith("att_a") ? "text/plain" : "application/pdf" },
          }),
        } as unknown as R2Bucket,
      },
    })

    const mockRefAndTrigger = () => {
      q.communityBotWebhook.getBotImReplyRef.mockResolvedValueOnce({
        ref: "ext_sl_partial",
        ownerUserId: "human_1",
        triggerId: "wh_sl_1",
        platform: "slack",
        targetJson: JSON.stringify({ platform: "slack", channel: "C123" }),
        expiresAtMs: Date.now() + 60_000,
      })
      q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce({
        id: "wh_sl_1",
        ownerUserId: "human_1",
        enabled: true,
        provider: "slack",
        config: {},
        outboundCredsEnc: credsEnc,
      })
      q.communityBotWebhook.createBotWebhookDelivery.mockResolvedValueOnce({ inserted: true })
    }

    q.communityAttachment.getBotAttachableAttachmentById.mockImplementation(async (_db: unknown, id: string) => ({
      id,
      r2Key: `r2/${id}`,
      filename: id === "att_a" ? "ok.txt" : "big.pdf",
      contentType: id === "att_a" ? "text/plain" : "application/pdf",
      size: 3,
      uploadScope: "bot",
    }))

    // 1. Partial delivery -> 200, attachmentCount: 1, failedAttachments, lastError summary, 0-PII telemetry
    mockRefAndTrigger()
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      async (input: string | URL | Request, init?: RequestInit) => {
        const s = String(input)
        if (s.includes("getUploadURLExternal")) {
          const name = new URLSearchParams(String(init?.body ?? "")).get("filename") ?? ""
          if (name === "big.pdf") return Response.json({ ok: false, error: "file_too_large" })
          return Response.json({ ok: true, upload_url: "https://files.slack.com/ok", file_id: "F_ok" })
        }
        if (s.includes("files.slack.com/")) return new Response("ok", { status: 200 })
        return Response.json({ ok: true, files: [{ id: "F_ok" }] })
      },
    )
    try {
      const res = await req.bot("POST", "/api/community/messages/external-send", {
        env,
        body: { externalRef: "ext_sl_partial", text: "Partial body", attachments: ["att_a", "att_b"] },
      })
      expect(res.status).toBe(200)
      const json = (await res.json()) as Record<string, unknown>
      expect(json).toEqual({
        state: "sent",
        externalRef: "ext_sl_partial",
        platform: "slack",
        messageId: "F_ok",
        attachmentCount: 1,
        failedAttachments: [
          {
            index: 1,
            filename: "big.pdf",
            code: "file_too_large",
            reason: "Slack files.getUploadURLExternal failed: file_too_large",
          },
        ],
      })
      expect(q.communityBotWebhook.createBotWebhookDelivery).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          status: "dispatched",
          lastError: "partial_attachments_failed: 1/2",
        }),
      )
      // Verify 0-PII telemetry: im.external_send (attachments_partial) + im.external_send_attachment (file_too_large)
      const serialized = JSON.stringify(waePoints)
      expect(serialized).toContain("im.external_send")
      expect(serialized).toContain("attachments_partial")
      expect(serialized).toContain("im.external_send_attachment")
      expect(serialized).toContain("file_too_large")
      expect(serialized).not.toContain("big.pdf")
      expect(serialized).not.toContain("xoxb-secret-token-999")
      expect(serialized).not.toContain("Partial body")

      // 2. Total failure (0-text + all attachments fail) -> 502 + im.external_send error telemetry
      waePoints.length = 0
      mockRefAndTrigger()
      fetchSpy.mockImplementation(async () => Response.json({ ok: false, error: "missing_scope" }))
      const failRes = await req.bot("POST", "/api/community/messages/external-send", {
        env,
        body: { externalRef: "ext_sl_partial", text: "", attachments: ["att_b"] },
      })
      expect(failRes.status).toBe(502)
      const failSerialized = JSON.stringify(waePoints)
      expect(failSerialized).toContain("im.external_send")
      expect(failSerialized).toContain("attachments_failed")
      expect(failSerialized).toContain("missing_scope")

      // 3. Non-fatal all-attachments-failed with 0 text -> all_attachments_failed telemetry code
      waePoints.length = 0
      mockRefAndTrigger()
      fetchSpy.mockImplementation(async () => Response.json({ ok: false, error: "file_too_large" }))
      const allFailRes = await req.bot("POST", "/api/community/messages/external-send", {
        env,
        body: { externalRef: "ext_sl_partial", text: "", attachments: ["att_b"] },
      })
      expect(allFailRes.status).toBe(502)
      expect(JSON.stringify(waePoints)).toContain("all_attachments_failed")
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("emits canonical domain codes across marks, reactions, properties, and external-send guard branches", async () => {
    // marks-and-reactions.ts: PUT /marks missing channelId, access error, deleted target
    const markNoCh = await req.human("PUT", "/api/community/messages/msg_1/marks", { body: {} })
    expect(markNoCh.status).toBe(400)
    await expect(markNoCh.json()).resolves.toMatchObject({ error: { domainCode: "missing_channel_id" } })

    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(null)
    const markNoAccess = await req.human("PUT", "/api/community/messages/msg_1/marks", {
      body: { channelId: "ch_missing" },
    })
    expect(markNoAccess.status).toBe(404)
    await expect(markNoAccess.json()).resolves.toMatchObject({ error: { domainCode: "channel_not_found" } })

    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(makeChannelSurfaceContext())
    q.communityMessage.getMessage.mockResolvedValueOnce(null)
    const markNoMsg = await req.human("PUT", "/api/community/messages/msg_1/marks", {
      body: { channelId: "ch_1" },
    })
    expect(markNoMsg.status).toBe(404)
    await expect(markNoMsg.json()).resolves.toMatchObject({ error: { domainCode: "message_not_found" } })

    // GET /reactions: empty emoji, invalid cursor, missing message
    const emptyEmoji = await req.human("GET", "/api/community/messages/msg_1/reactions?emoji=%20")
    expect(emptyEmoji.status).toBe(400)
    await expect(emptyEmoji.json()).resolves.toMatchObject({ error: { domainCode: "invalid_emoji" } })

    const badCursor = await req.human("GET", "/api/community/messages/msg_1/reactions?emoji=ok&cursor=bad")
    expect(badCursor.status).toBe(400)
    await expect(badCursor.json()).resolves.toMatchObject({ error: { domainCode: "invalid_cursor" } })

    q.communityMessage.getMessage.mockResolvedValueOnce(null)
    const reactNoMsg = await req.human("GET", "/api/community/messages/msg_1/reactions")
    expect(reactNoMsg.status).toBe(404)
    await expect(reactNoMsg.json()).resolves.toMatchObject({ error: { domainCode: "message_not_found" } })

    const putResolve = await req.human("PUT", "/api/community/messages/resolve/reactions/ok")
    expect(putResolve.status).toBe(400)
    await expect(putResolve.json()).resolves.toMatchObject({ error: { domainCode: "missing_params" } })

    q.communityMessage.getMessage.mockResolvedValueOnce(null)
    const putReactMiss = await req.human("PUT", "/api/community/messages/msg_1/reactions/ok")
    expect(putReactMiss.status).toBe(404)
    await expect(putReactMiss.json()).resolves.toMatchObject({ error: { domainCode: "message_not_found" } })

    q.communityMessage.getMessage.mockResolvedValueOnce(null)
    const delReactMiss = await req.human("DELETE", "/api/community/messages/msg_1/reactions/ok")
    expect(delReactMiss.status).toBe(404)
    await expect(delReactMiss.json()).resolves.toMatchObject({ error: { domainCode: "message_not_found" } })

    // properties.ts: human GET 403, bot GET non-resolve 404, target failure, read-only tag/mark, invalid mark note/flag
    const propHuman = await req.human("GET", "/api/community/messages/resolve/properties")
    expect(propHuman.status).toBe(403)
    await expect(propHuman.json()).resolves.toMatchObject({ error: { domainCode: "bot_only_endpoint" } })

    const propBadId = await req.bot("GET", "/api/community/messages/not_resolve/properties")
    expect(propBadId.status).toBe(404)
    await expect(propBadId.json()).resolves.toMatchObject({ code: "not_found" })

    mockResolveMessageRefForBot.mockResolvedValueOnce({ ok: false, status: 404, error: "not found" })
    const propMiss = await req.bot("GET", "/api/community/messages/resolve/properties?ref=/s%231/c&seq=1")
    expect(propMiss.status).toBe(404)
    await expect(propMiss.json()).resolves.toMatchObject({ code: "message_not_found" })

    const { env } = setupMarkEnv()
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true,
      channelId: "ch_1",
      messageId: "msg_1",
      canWrite: false,
      writeBlockedReason: "server_read_only",
      channel: { id: "ch_1", type: "forum", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
    })
    const tagReadOnly = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env,
      body: { channel: "/s#1/f", seq: 1, property: { type: "tag", value: ["bug"] } },
    })
    expect(tagReadOnly.status).toBe(403)
    await expect(tagReadOnly.json()).resolves.toMatchObject({ code: "channel_read_only" })

    for (const badProp of [
      { type: "mark", value: false },
      { type: "mark", value: true, note: 123 },
      { type: "mark", value: true, note: "x".repeat(20_000) },
      { type: "mark", value: true, hold: "yes" },
    ]) {
      mockResolveMessageRefForBot.mockResolvedValueOnce({
        ok: true,
        channelId: "ch_1",
        messageId: "msg_1",
        channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
      })
      const res = await req.bot("PUT", "/api/community/messages/resolve/properties", {
        env,
        body: { channel: "/s#1/g", seq: 1, property: badProp },
      })
      expect(res.status).toBe(400)
    }

    // external-send.ts: unknown ref, wechat/gmail daemon required, oversized attachment 413
    const extUnknown = await req.bot("POST", "/api/community/messages/external-send", {
      env,
      body: { externalRef: "ext_unknown_1", text: "hi" },
    })
    expect(extUnknown.status).toBe(400)
    await expect(extUnknown.json()).resolves.toMatchObject({ code: "unknown_external_ref" })

    for (const daemonRef of ["ext_wx_123", "ext_gm_123"]) {
      const res = await req.bot("POST", "/api/community/messages/external-send", {
        env,
        body: { externalRef: daemonRef, text: "hi" },
      })
      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toMatchObject({ code: "external_reply_daemon_required" })
    }

    // external-send.ts: attachment exceeds max size (row.size + bytes) + platform mismatch
    const encTg = await encryptCredsForTest(SECRET, { platform: "telegram", botToken: "tok_tg" })
    q.communityBotWebhook.getBotImReplyRef.mockResolvedValueOnce({
      externalRef: "ext_tg_big",
      ownerUserId: "human_1",
      botUserId: "bot_1",
      triggerId: "tr_1",
      platform: "telegram",
      targetJson: JSON.stringify({ platform: "telegram", chatId: "123" }),
      expiresAtMs: Date.now() + 60_000,
    })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce({
      id: "tr_1",
      ownerUserId: "human_1",
      botUserId: "bot_1",
      provider: "telegram",
      enabled: true,
      outboundCredsEnc: encTg,
      config: { accessPolicy: "open", allowedSenders: [] },
    })
    q.communityAttachment.getBotAttachableAttachmentById.mockResolvedValueOnce({
      id: "att_huge",
      filename: "huge.bin",
      contentType: "application/octet-stream",
      size: 60 * 1024 * 1024,
      r2Key: "att/huge",
      uploadScope: "bot",
    })
    const bigAttRes = await req.bot("POST", "/api/community/messages/external-send", {
      env: { ...env, ENCRYPTION_KEY: SECRET, COMMUNITY_MEDIA: { get: vi.fn() } as unknown as R2Bucket },
      body: { externalRef: "ext_tg_big", text: "hi", attachments: ["att_huge"] },
    })
    expect(bigAttRes.status).toBe(413)
    await expect(bigAttRes.json()).resolves.toMatchObject({ code: "attachment_too_large" })

    q.communityBotWebhook.getBotImReplyRef.mockResolvedValueOnce({
      externalRef: "ext_tg_mismatch",
      ownerUserId: "human_1",
      botUserId: "bot_1",
      triggerId: "tr_1",
      platform: "telegram",
      targetJson: JSON.stringify({ platform: "slack", channelId: "C1" }),
      expiresAtMs: Date.now() + 60_000,
    })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce({
      id: "tr_1",
      ownerUserId: "human_1",
      botUserId: "bot_1",
      provider: "telegram",
      enabled: true,
      outboundCredsEnc: encTg,
      config: { accessPolicy: "open", allowedSenders: [] },
    })
    const mismatchRes = await req.bot("POST", "/api/community/messages/external-send", {
      env: { ...env, ENCRYPTION_KEY: SECRET },
      body: { externalRef: "ext_tg_mismatch", text: "hi" },
    })
    expect(mismatchRes.status).toBe(400)
    await expect(mismatchRes.json()).resolves.toMatchObject({ code: "external_reply_platform_mismatch" })

    // properties.ts: extra key -> 400 invalid_property_request
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true,
      channelId: "ch_1",
      messageId: "msg_1",
      channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
    })
    const extraKeyRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env,
      body: { channel: "/s#1/c", seq: 1, property: { type: "mark", value: true }, extra: 1 },
    })
    expect(extraKeyRes.status).toBe(400)
    await expect(extraKeyRes.json()).resolves.toMatchObject({ code: "invalid_property_request" })

    // external-send.ts: actual R2 bytes exceed MAX_ATTACHMENT_SIZE_BYTES -> 413 attachment_too_large
    q.communityBotWebhook.getBotImReplyRef.mockResolvedValueOnce({
      externalRef: "ext_tg_big2",
      ownerUserId: "human_1",
      botUserId: "bot_1",
      triggerId: "tr_1",
      platform: "telegram",
      targetJson: JSON.stringify({ platform: "telegram", chatId: "123" }),
      expiresAtMs: Date.now() + 60_000,
    })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce({
      id: "tr_1",
      ownerUserId: "human_1",
      botUserId: "bot_1",
      provider: "telegram",
      enabled: true,
      outboundCredsEnc: encTg,
      config: { accessPolicy: "open", allowedSenders: [] },
    })
    q.communityAttachment.getBotAttachableAttachmentById.mockResolvedValueOnce({
      id: "att_huge2",
      filename: "huge2.bin",
      contentType: "application/octet-stream",
      size: 100,
      r2Key: "att/huge2",
      uploadScope: "bot",
    })
    const bigBytesRes = await req.bot("POST", "/api/community/messages/external-send", {
      env: {
        ...env,
        ENCRYPTION_KEY: SECRET,
        COMMUNITY_MEDIA: {
          get: vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(26 * 1024 * 1024) })),
        } as unknown as R2Bucket,
      },
      body: { externalRef: "ext_tg_big2", text: "hi", attachments: ["att_huge2"] },
    })
    expect(bigBytesRes.status).toBe(413)
    await expect(bigBytesRes.json()).resolves.toMatchObject({ code: "attachment_too_large" })
  })
})
