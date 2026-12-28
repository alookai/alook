import { mockMessagingKernelFromLegacyQueries } from "../../../test/messaging-kernel-v2/legacy-route-mock"
import { getChannelCaps } from "@alook/shared/messaging-kernel"
import { DECISION_CARD_MESSAGE_TYPE, LOCAL_MACHINE_ID_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeChannelSurfaceContext,
  makeExecutionCtx,
  makeHumanSession,
  makeRunnerKeyAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

const mockResolveAndAuthorize = vi.fn()

const q = vi.hoisted(() => ({
  session: { getSessionWithUserByToken: vi.fn() },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
    getMachineByIdForUser: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
    getUserByNameAndDiscriminator: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
    listActiveBotUserIdsForMachine: vi.fn(async () => []),
  },
  communityDm: { getDMBetween: vi.fn() },
  communityFriendship: { getFriendshipBetween: vi.fn() },
  communityMember: {
    getMember: vi.fn(),
    listMemberUserIds: vi.fn(async () => ["bot_1", "human_1"]),
  },
  communityMembersResolver: {
    resolveChannelContentRecipientUserIds: vi.fn(async () => ["bot_1", "human_1"]),
  },
  communityChannel: {
    getChannel: vi.fn(),
    resolveChannelAccessContext: vi.fn(),
    resolveChannelByNameForMember: vi.fn(),
    getChannelPermission: vi.fn(async () => null),
    getMessageSurfaceAccessContext: vi.fn(),
    isChannelPrivate: vi.fn(async () => false),
    listChannelMemberIds: vi.fn(async () => ["bot_1", "human_1"]),
    filterChannelVisibleUserIds: vi.fn(async (_db: unknown, _cid: unknown, ids: string[]) => new Set(ids)),
  },
  communityServer: {
    getServer: vi.fn(),
    resolveServerByNameForMember: vi.fn(),
  },
  communityMessage: {
    createMessage: vi.fn(),
    getMessage: vi.fn(),
    getMessageByAuthorAndNonce: vi.fn(),
    getMessagesBySeqsInScope: vi.fn(),
    getMessagesByIdsInScope: vi.fn(),
  },
  communityAttachment: {
    listByMessageIds: vi.fn(),
    listBotAttachableAttachmentsByIds: vi.fn(),
  },
  communityPage: {
    listByMessageIds: vi.fn(),
    listBotPublishableHouseholdResources: vi.fn(),
    pageBindingStatement: vi.fn(),
  },
  communityAgentInbox: {
    getLatestSeqForScope: vi.fn(async () => 0),
    hasDeliverableUnreadForAgentScope: vi.fn(async () => false),
    toAgentMessage: vi.fn(),
  },
  communityReadState: {
    getEffectiveWatermarkSeq: vi.fn(async () => 0),
    bumpReadCursor: vi.fn(async () => ({ updated: true })),
  },
  communityThread: {
    addThreadParticipant: vi.fn(async () => false),
    listThreadParticipantUserIds: vi.fn(async () => []),
  },
  communityUserProfile: {
    resolveHiddenBotIds: vi.fn(async () => new Set<string>()),
  },
  communityFunnelAnalytics: {
    recordFirstAgentReplyPersistedStatement: vi.fn(() => ({ funnel: true })),
  },
}))

vi.mock("@alook/shared/messaging-kernel", async () => {
  const mocked = await mockMessagingKernelFromLegacyQueries(q)
  return {
    ...mocked,
    resolveAndAuthorize: (...args: unknown[]) => mockResolveAndAuthorize(...args),
  }
})
vi.mock("@alook/shared/db", async () => {
  const mocked = await mockSharedDbQueries(q)
  return {
    ...mocked,
    queries: {
      ...mocked.queries,
      communityPage: {
        ...mocked.queries.communityPage,
        BOT_PAGE_PUBLISH_FORBIDDEN_ERROR: "DM pages cannot be published to external channels",
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "forward-bot-test-secret"

function makeEnv(rateAllowed = true) {
  return makeApiEnv(SECRET, {
    wsFetch: vi.fn(async () =>
      Response.json({ ok: true, sent: 1, allowed: rateAllowed, retryAfterSec: rateAllowed ? 0 : 12 }),
    ),
  })
}

const req = createRouteRequester(app, SECRET, { token: "tok_fwd", makeEnv: () => makeEnv() })

function makeKernelHead(overrides: Record<string, unknown>) {
  return {
    id: "ch_src",
    serverId: "srv_1",
    categoryId: null,
    parentChannelId: null,
    parentMessageId: null,
    creatorId: "human_1",
    name: "general",
    type: "text" as const,
    topic: "",
    position: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    isPrivate: false,
    archived: false,
    lastSeq: 0,
    lastVisibleSeq: 0,
    lastMessageAt: null,
    messageCount: 0,
    postingPolicy: "everyone",
    botDefaultPermission: "write",
    defaultNotificationLevel: null,
    parentDefaultNotificationLevel: null,
    serverDefaultLevel: null,
    ...overrides,
  }
}

function okKernel(
  headOverrides: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  const channel = makeKernelHead(headOverrides)
  const isPrivate = Boolean(channel.isPrivate)
  return {
    ok: true as const,
    resolved: {
      channel,
      caps: getChannelCaps(channel.type, isPrivate),
      canRead: true,
      canWrite: true,
      canManage: false,
      isBot: true,
      isHiddenBot: false,
      isUnattendedPrivateBot: false,
      dmOtherUserId: null,
      dmBlocked: false,
      dmAreFriends: false,
      serverRole: "member",
      ...extra,
    },
  }
}

function stubCreatedMessage(overrides: Record<string, unknown> = {}) {
  q.communityMessage.createMessage.mockImplementation(async (_db: unknown, data: Record<string, unknown>) => {
    const extraFactory = data.extraStatementsForMessage as ((id: string) => unknown[]) | undefined
    return {
      id: "msg_fwd_bot_1",
      channelId: data.channelId,
      authorId: data.authorId,
      content: data.content,
      type: "default",
      seq: 9,
      replyToId: null,
      embeds: data.embeds,
      mentions: null,
      createdAt: "2026-12-28T10:00:00.000Z",
      editedAt: null,
      deletedAt: null,
      pinned: false,
      attachments: [],
      authorProfile: {
        name: "Maia",
        email: "maia@bot.local",
        image: null,
        avatarVersion: 0,
        isBot: true,
        resourceProfile: {
          id: "bot_1",
          name: "Maia",
          discriminator: "6751",
          avatar: "M",
          image: null,
          avatarVersion: 0,
          isBot: true,
          ownerUserId: "human_1",
        },
      },
      extraBoundStatements: extraFactory ? extraFactory("msg_fwd_bot_1") : [],
      ...overrides,
    }
  })
}

function stubChannelResolver(map: Record<string, ReturnType<typeof okKernel>>) {
  q.communityServer.getServer.mockResolvedValue({ id: "srv_1", name: "studio", discriminator: "0042" })
  mockResolveAndAuthorize.mockImplementation(async (_db: unknown, input: { kind: string; ref?: string }) => {
    if (input.kind === "ref" && input.ref && map[input.ref]) {
      return map[input.ref]
    }
    return { ok: false, status: 404, code: "not_found", error: "channel not found" }
  })
}

describe("POST /api/community/messages/forward (bot native forwarding)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth())
    q.user.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    q.communityChannel.isChannelPrivate.mockResolvedValue(false)
    q.communityMessage.getMessageByAuthorAndNonce.mockResolvedValue(null)
    q.communityAttachment.listByMessageIds.mockResolvedValue([])
    q.communityPage.listByMessageIds.mockResolvedValue([])
    q.communityAgentInbox.getLatestSeqForScope.mockResolvedValue(0)
    q.communityAgentInbox.hasDeliverableUnreadForAgentScope.mockResolvedValue(false)
    q.communityReadState.getEffectiveWatermarkSeq.mockResolvedValue(0)
    q.communityAgentInbox.toAgentMessage.mockImplementation(
      async (_db: unknown, row: { seq: number; content: string }) => ({
        seq: `#${row.seq}`,
        channel: "/studio#0042/digest",
        sender: "@Maia#6751",
        content: { text: row.content },
        time: "2026-12-28T10:00:00.000Z",
      }),
    )
    q.communityPage.pageBindingStatement.mockImplementation(
      (
        _db: unknown,
        data: {
          id: string
          messageId: string
          authorId: string
          botPublishTargetChannelId?: string
        },
      ) => ({
        bound: data,
      }),
    )
    stubCreatedMessage()
  })

  it("forwards channel messages with comment, attachments, and Pages via bot delivery", async () => {
    stubChannelResolver({
      "/studio#0042/general": okKernel(
        { id: "ch_src", name: "general", serverId: "srv_1" },
        { canonicalRef: "/studio#0042/general" },
      ),
      "/studio#0042/digest": okKernel(
        { id: "ch_dst", name: "digest", serverId: "srv_1" },
        { canonicalRef: "/studio#0042/digest" },
      ),
    })
    q.communityMessage.getMessagesBySeqsInScope.mockResolvedValueOnce([
      {
        id: "m_src_2",
        channelId: "ch_src",
        authorId: "human_1",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "Second update",
        type: "default",
        seq: 2,
        embeds: null,
        deletedAt: null,
        createdAt: "2026-12-28T09:02:00.000Z",
      },
      {
        id: "m_src_1",
        channelId: "ch_src",
        authorId: "human_1",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "First update",
        type: "default",
        seq: 1,
        embeds: [{ kind: "alook_page", id: "page_doc_1", type: "docs", title: "Spec", excerpt: "Summary" }],
        deletedAt: null,
        createdAt: "2026-12-28T09:01:00.000Z",
      },
    ])
    q.communityAttachment.listByMessageIds.mockResolvedValueOnce([
      { id: "att_pub_1", messageId: "m_src_1", filename: "notes.md", contentType: "text/markdown", size: 128 },
    ])
    q.communityPage.listByMessageIds.mockResolvedValueOnce([
      { id: "page_doc_1", messageId: "m_src_1", type: "docs", title: "Spec" },
    ])
    q.communityAttachment.listBotAttachableAttachmentsByIds.mockResolvedValueOnce([
      { id: "att_pub_1", uploadScope: "human" },
    ])
    q.communityPage.listBotPublishableHouseholdResources.mockResolvedValueOnce([
      { page: { id: "page_doc_1", type: "docs", title: "Spec" }, canPublish: true },
    ])

    const exec = makeExecutionCtx()
    const res = await req.bot("POST", "/api/community/messages/forward", {
      headers: { [LOCAL_MACHINE_ID_HEADER]: "m_1" },
      body: {
        target: "/studio#0042/digest",
        messageRefs: ["/studio#0042/general#2", "/studio#0042/general#1"],
        comment: "Digest from general",
        nonce: "nonce_bot_fwd_1",
        ackCursors: [{ channel: "/studio#0042/digest", channelId: "ch_dst", seq: 4 }],
      },
      execCtx: exec.ctx,
    })
    await exec.flush()

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      state: "sent",
      message: { channel: "/studio#0042/digest", seq: "#9" },
      ackApplied: [{ channel: "/studio#0042/digest", channelId: "ch_dst", seq: 4 }],
    })
    expect(q.communityMessage.getMessagesBySeqsInScope).toHaveBeenCalledWith(
      expect.anything(),
      [1, 2],
      { channelId: "ch_src" },
    )
    expect(q.communityAttachment.listBotAttachableAttachmentsByIds).toHaveBeenCalledWith(
      expect.anything(),
      ["att_pub_1"],
      "bot_1",
      { targetChannelId: "ch_dst" },
    )
    expect(q.communityPage.listBotPublishableHouseholdResources).toHaveBeenCalledWith(
      expect.anything(),
      { pageIds: ["page_doc_1"], botId: "bot_1", targetChannelId: "ch_dst" },
    )
    expect(q.communityPage.pageBindingStatement).toHaveBeenCalledWith(expect.anything(), {
      id: "page_doc_1",
      messageId: expect.any(String),
      authorId: "bot_1",
      botPublishTargetChannelId: "ch_dst",
    })
    const createCall = q.communityMessage.createMessage.mock.calls[0]?.[1] as {
      content: string
      attachmentIds?: string[]
      embeds?: string
    }
    expect(createCall.content).toBe("Digest from general")
    expect(createCall.attachmentIds).toEqual(["att_pub_1"])
    const embed = JSON.parse(createCall.embeds ?? "[]")[0]
    expect(embed).toMatchObject({
      kind: "forwarded_message",
      sourceKind: "channel",
      sourceLabel: "#general",
      items: [
        { authorName: "Alice", content: "First update" },
        { authorName: "Alice", content: "Second update" },
      ],
    })
  })

  it("blocks 1:1 DM and DM side-thread outward forwards; allows same-DM, private, and group_dm", async () => {
    const dmParent = makeKernelHead({ id: "dm_1", serverId: null, name: null, type: "dm", isPrivate: true })
    stubChannelResolver({
      "/.dm/alice#0001": okKernel(
        { id: "dm_1", serverId: null, name: null, type: "dm", isPrivate: true },
        { dmOtherUserId: "human_1", dmAreFriends: true, canonicalRef: "/.dm/alice#0001" },
      ),
      "/.dm/alice#0001/#10": okKernel(
        { id: "dm_th_1", serverId: null, parentChannelId: "dm_1", name: "topic", type: "thread", isPrivate: true },
        { parentChannel: dmParent, dmOtherUserId: "human_1", canonicalRef: "/.dm/alice#0001/#10" },
      ),
      "/.group/abcd1234": okKernel(
        { id: "gdm_1", serverId: null, name: "team", type: "group_dm", isPrivate: true },
        { canonicalRef: "/.group/abcd1234" },
      ),
      "/studio#0042/priv": okKernel(
        { id: "ch_priv", serverId: "srv_1", name: "priv", type: "text", isPrivate: true },
        { canonicalRef: "/studio#0042/priv" },
      ),
      "/studio#0042/digest": okKernel(
        { id: "ch_dst", serverId: "srv_1", name: "digest", type: "text" },
        { canonicalRef: "/studio#0042/digest" },
      ),
    })

    // 1. Root 1:1 DM outward -> 403 DM_FORWARD_FORBIDDEN
    const dmOutward = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "/studio#0042/digest", messageRefs: ["/.dm/alice#0001#5"] },
    })
    expect(dmOutward.status).toBe(403)
    await expect(dmOutward.json()).resolves.toMatchObject({
      code: "DM_FORWARD_FORBIDDEN",
      hint: expect.stringContaining("1:1 DM messages cannot be forwarded outward"),
    })

    // 2. 1:1 DM side-thread outward -> 403 DM_FORWARD_FORBIDDEN
    const dmThreadOutward = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "/studio#0042/digest", messageRefs: ["/.dm/alice#0001/#10#2"] },
    })
    expect(dmThreadOutward.status).toBe(403)
    await expect(dmThreadOutward.json()).resolves.toMatchObject({ code: "DM_FORWARD_FORBIDDEN" })
    expect(q.communityMessage.createMessage).not.toHaveBeenCalled()

    // 3. Same-DM forward -> allowed (200)
    q.communityMessage.getMessagesBySeqsInScope.mockResolvedValueOnce([
      {
        id: "m_dm_5",
        channelId: "dm_1",
        authorId: "human_1",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "Keep inside DM",
        type: "default",
        seq: 5,
        embeds: null,
        deletedAt: null,
        createdAt: "2026-12-28T09:05:00.000Z",
      },
    ])
    const sameDmRes = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "/.dm/alice#0001", messageRefs: ["/.dm/alice#0001#5"] },
    })
    expect(sameDmRes.status).toBe(200)

    // 4. group_dm -> channel outward -> allowed (200, sourceKind: group_dm, no sourceLabel)
    q.communityMessage.getMessagesBySeqsInScope.mockResolvedValueOnce([
      {
        id: "m_gdm_2",
        channelId: "gdm_1",
        authorId: "human_1",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "Group decision",
        type: "default",
        seq: 2,
        embeds: null,
        deletedAt: null,
        createdAt: "2026-12-28T09:06:00.000Z",
      },
    ])
    const gdmRes = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "/studio#0042/digest", messageRefs: ["/.group/abcd1234#2"] },
    })
    expect(gdmRes.status).toBe(200)
    const gdmEmbed = JSON.parse(
      (q.communityMessage.createMessage.mock.calls[1]?.[1] as { embeds: string }).embeds,
    )[0]
    expect(gdmEmbed.sourceKind).toBe("group_dm")
    expect(gdmEmbed.sourceLabel).toBeUndefined()
    expect(gdmEmbed.sourceRef).toBeUndefined()

    // 5. Readable private channel -> public channel -> allowed, sourceLabel/sourceRef suppressed
    q.communityChannel.isChannelPrivate.mockResolvedValueOnce(true)
    q.communityMessage.getMessagesBySeqsInScope.mockResolvedValueOnce([
      {
        id: "m_priv_1",
        channelId: "ch_priv",
        authorId: "human_1",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "Private channel summary",
        type: "default",
        seq: 1,
        embeds: null,
        deletedAt: null,
        createdAt: "2026-12-28T09:07:00.000Z",
      },
    ])
    const privRes = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "/studio#0042/digest", messageRefs: ["/studio#0042/priv#1"] },
    })
    expect(privRes.status).toBe(200)
    const privEmbed = JSON.parse(
      (q.communityMessage.createMessage.mock.calls[2]?.[1] as { embeds: string }).embeds,
    )[0]
    expect(privEmbed.sourceKind).toBe("channel")
    expect(privEmbed.sourceLabel).toBeUndefined()
    expect(privEmbed.sourceRef).toBeUndefined()
  })

  it("blocks DM-origin attachment (403) and DM-origin Page (403) smuggling", async () => {
    stubChannelResolver({
      "/studio#0042/general": okKernel({ id: "ch_src", name: "general", serverId: "srv_1" }),
      "/studio#0042/digest": okKernel({ id: "ch_dst", name: "digest", serverId: "srv_1" }),
    })
    q.communityMessage.getMessagesBySeqsInScope.mockResolvedValue([
      {
        id: "m_smuggle",
        channelId: "ch_src",
        authorId: "human_1",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "Look at this",
        type: "default",
        seq: 3,
        embeds: null,
        deletedAt: null,
        createdAt: "2026-12-28T09:03:00.000Z",
      },
    ])

    q.communityAttachment.listByMessageIds.mockResolvedValueOnce([
      {
        id: "att_dm_secret",
        messageId: "m_smuggle",
        filename: "secret.pdf",
        contentType: "application/pdf",
        size: 512,
      },
    ])
    q.communityAttachment.listBotAttachableAttachmentsByIds.mockResolvedValueOnce([])
    const attBlocked = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "/studio#0042/digest", messageRefs: ["/studio#0042/general#3"] },
    })
    expect(attBlocked.status).toBe(403)
    await expect(attBlocked.json()).resolves.toMatchObject({
      code: "ATTACHMENT_FORWARD_FORBIDDEN",
      hint: expect.stringContaining("1:1 DM attachments cannot be forwarded outward"),
    })

    q.communityPage.listByMessageIds.mockResolvedValueOnce([
      { id: "page_dm_secret", messageId: "m_smuggle", type: "docs", title: "Private DM Doc" },
    ])
    q.communityPage.listBotPublishableHouseholdResources.mockResolvedValueOnce([
      { page: { id: "page_dm_secret", type: "docs", title: "Private DM Doc" }, canPublish: false },
    ])
    const pageBlocked = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "/studio#0042/digest", messageRefs: ["/studio#0042/general#3"] },
    })
    expect(pageBlocked.status).toBe(403)
    await expect(pageBlocked.json()).resolves.toMatchObject({
      code: "PAGE_FORWARD_FORBIDDEN",
    })
    expect(q.communityMessage.createMessage).not.toHaveBeenCalled()
  })

  it("rejects mixed channels, local refs, seq target, forum, cards, rate limit, and unaligned", async () => {
    const mixed = await req.bot("POST", "/api/community/messages/forward", {
      body: {
        target: "/studio#0042/digest",
        messageRefs: ["/studio#0042/general#1", "/studio#0042/other#2"],
      },
    })
    expect(mixed.status).toBe(400)
    await expect(mixed.json()).resolves.toMatchObject({ code: "mixed_channels" })

    const localRef = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "/.local/clones", messageRefs: ["/studio#0042/general#1"] },
    })
    expect(localRef.status).toBe(400)
    await expect(localRef.json()).resolves.toMatchObject({ code: "local_ref_forbidden" })

    const targetSeq = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "/studio#0042/digest#9", messageRefs: ["/studio#0042/general#1"] },
    })
    expect(targetSeq.status).toBe(400)
    await expect(targetSeq.json()).resolves.toMatchObject({ code: "target_has_seq" })

    stubChannelResolver({
      "/studio#0042/general": okKernel({ id: "ch_src", name: "general", serverId: "srv_1" }),
      "/studio#0042/digest": okKernel({ id: "ch_dst", name: "digest", serverId: "srv_1" }),
      "/studio#0042/ideas": okKernel({ id: "ch_forum", name: "ideas", serverId: "srv_1", type: "forum" }),
    })

    const rateLimited = await req.bot("POST", "/api/community/messages/forward", {
      env: makeEnv(false),
      body: { target: "/studio#0042/digest", messageRefs: ["/studio#0042/general#1"] },
    })
    expect(rateLimited.status).toBe(429)

    q.communityMessage.getMessagesBySeqsInScope.mockResolvedValueOnce([
      {
        id: "m_1",
        channelId: "ch_src",
        authorId: "human_1",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "hello",
        type: "default",
        seq: 1,
        embeds: null,
        deletedAt: null,
        createdAt: "2026-12-28T09:00:00.000Z",
      },
    ])
    const forumRes = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "/studio#0042/ideas", messageRefs: ["/studio#0042/general#1"] },
    })
    expect(forumRes.status).toBe(400)

    q.communityMessage.getMessagesBySeqsInScope.mockResolvedValueOnce([
      {
        id: "m_1",
        channelId: "ch_src",
        authorId: "human_1",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "hello",
        type: "default",
        seq: 1,
        embeds: null,
        deletedAt: null,
        createdAt: "2026-12-28T09:00:00.000Z",
      },
    ])
    q.communityAgentInbox.getLatestSeqForScope.mockResolvedValueOnce(12)
    q.communityReadState.getEffectiveWatermarkSeq.mockResolvedValueOnce(8)
    q.communityAgentInbox.hasDeliverableUnreadForAgentScope.mockResolvedValueOnce(true)
    const blockedRes = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "/studio#0042/digest", messageRefs: ["/studio#0042/general#1"] },
    })
    expect(blockedRes.status).toBe(200)
    await expect(blockedRes.json()).resolves.toEqual({
      state: "blocked",
      reason: "unaligned",
      unreadCount: 4,
      latestSeq: 12,
    })

    q.communityMessage.getMessagesBySeqsInScope.mockResolvedValueOnce([])
    const missingRes = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "/studio#0042/digest", messageRefs: ["/studio#0042/general#99"] },
    })
    expect(missingRes.status).toBe(404)

    q.communityMessage.getMessagesBySeqsInScope.mockResolvedValueOnce([
      {
        id: "m_sys",
        channelId: "ch_src",
        authorId: "human_1",
        authorName: "System",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "joined",
        type: "system",
        seq: 4,
        embeds: null,
        deletedAt: null,
        createdAt: "2026-12-28T09:00:00.000Z",
      },
    ])
    const sysRes = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "/studio#0042/digest", messageRefs: ["/studio#0042/general#4"] },
    })
    expect(sysRes.status).toBe(400)

    // Invalid schema body -> 400
    const badSchema = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "", messageRefs: [] },
    })
    expect(badSchema.status).toBe(400)

    // Unreadable source -> 404; unreadable/read-only target -> 403
    const missingSrc = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "/studio#0042/digest", messageRefs: ["/studio#0042/missing#1"] },
    })
    expect(missingSrc.status).toBe(404)

    mockResolveAndAuthorize.mockImplementationOnce(async () =>
      okKernel({ id: "ch_src", name: "general", serverId: "srv_1" }),
    )
    mockResolveAndAuthorize.mockImplementationOnce(async () =>
      okKernel({ id: "ch_ro", name: "readonly", serverId: "srv_1" }, { canWrite: false }),
    )
    q.communityMessage.getMessagesBySeqsInScope.mockResolvedValueOnce([
      {
        id: "m_1",
        channelId: "ch_src",
        authorId: "human_1",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "hello",
        type: "default",
        seq: 1,
        embeds: null,
        deletedAt: null,
        createdAt: "2026-12-28T09:00:00.000Z",
      },
    ])
    const roTarget = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "/studio#0042/readonly", messageRefs: ["/studio#0042/general#1"] },
    })
    expect(roTarget.status).toBe(403)

    // Server thread source sets sourceKind="thread" and suppresses sourceRef
    stubChannelResolver({
      "/studio#0042/general/#10": okKernel({
        id: "th_srv_1",
        serverId: "srv_1",
        parentChannelId: "ch_src",
        name: "topic",
        type: "thread",
      }),
      "/studio#0042/digest": okKernel({ id: "ch_dst", name: "digest", serverId: "srv_1" }),
    })
    q.communityMessage.getMessagesBySeqsInScope.mockResolvedValueOnce([
      {
        id: "m_th_1",
        channelId: "th_srv_1",
        authorId: "human_1",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "Thread note",
        type: "default",
        seq: 1,
        embeds: null,
        deletedAt: null,
        createdAt: "2026-12-28T09:00:00.000Z",
      },
    ])
    const thRes = await req.bot("POST", "/api/community/messages/forward", {
      body: { target: "/studio#0042/digest", messageRefs: ["/studio#0042/general/#10#1"] },
    })
    expect(thRes.status).toBe(200)
    const thEmbed = JSON.parse(
      (q.communityMessage.createMessage.mock.calls.at(-1)?.[1] as { embeds: string }).embeds,
    )[0]
    expect(thEmbed.sourceKind).toBe("thread")
    expect(thEmbed.sourceRef).toBeUndefined()

    // Human forward error branches (400 invalid schema, 429 rate limit, 404 missing source/target/msg, 400 forum)
    const humanBad = await req.human("POST", "/api/community/messages/forward", { body: {} })
    expect(humanBad.status).toBe(400)

    const humanRate = await req.human("POST", "/api/community/messages/forward", {
      env: makeEnv(false),
      body: { sourceChannelId: "ch_src", targetChannelId: "ch_dst", messageIds: ["m_1"] },
    })
    expect(humanRate.status).toBe(429)

    mockResolveAndAuthorize.mockResolvedValueOnce({
      ok: false,
      status: 404,
      code: "not_found",
      error: "channel not found",
    })
    mockResolveAndAuthorize.mockResolvedValueOnce(okKernel({ id: "ch_dst", name: "digest" }))
    const humanNoSrc = await req.human("POST", "/api/community/messages/forward", {
      body: { sourceChannelId: "ch_missing", targetChannelId: "ch_dst", messageIds: ["m_1"] },
    })
    expect(humanNoSrc.status).toBe(404)

    mockResolveAndAuthorize.mockResolvedValueOnce(okKernel({ id: "ch_src", name: "general" }))
    mockResolveAndAuthorize.mockResolvedValueOnce({
      ok: false,
      status: 404,
      code: "not_found",
      error: "channel not found",
    })
    const humanNoDst = await req.human("POST", "/api/community/messages/forward", {
      body: { sourceChannelId: "ch_src", targetChannelId: "ch_missing", messageIds: ["m_1"] },
    })
    expect(humanNoDst.status).toBe(404)

    mockResolveAndAuthorize.mockResolvedValueOnce(okKernel({ id: "ch_src", name: "general" }))
    mockResolveAndAuthorize.mockResolvedValueOnce(
      okKernel({ id: "ch_forum", name: "ideas", type: "forum" }),
    )
    q.communityMessage.getMessagesByIdsInScope.mockResolvedValueOnce([
      {
        id: "m_1",
        channelId: "ch_src",
        authorId: "human_1",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "hello",
        type: "default",
        seq: 1,
        embeds: null,
        deletedAt: null,
        createdAt: "2026-12-28T09:00:00.000Z",
      },
    ])
    const humanForum = await req.human("POST", "/api/community/messages/forward", {
      body: { sourceChannelId: "ch_src", targetChannelId: "ch_forum", messageIds: ["m_1"] },
    })
    expect(humanForum.status).toBe(400)

    mockResolveAndAuthorize.mockResolvedValueOnce(okKernel({ id: "ch_src", name: "general" }))
    mockResolveAndAuthorize.mockResolvedValueOnce(okKernel({ id: "ch_dst", name: "digest" }))
    q.communityMessage.getMessagesByIdsInScope.mockResolvedValueOnce([])
    const humanNoMsg = await req.human("POST", "/api/community/messages/forward", {
      body: { sourceChannelId: "ch_src", targetChannelId: "ch_dst", messageIds: ["m_missing"] },
    })
    expect(humanNoMsg.status).toBe(404)
  })

  it("drops overflow (>10) attachments from forwardEmbed items and blocks bot_memory_update cards", async () => {
    stubChannelResolver({
      "/studio#0042/general": okKernel({ id: "ch_src", name: "general", serverId: "srv_1" }),
      "/studio#0042/digest": okKernel({ id: "ch_dst", name: "digest", serverId: "srv_1" }),
    })

    // P1-1: 10 attachments on msg 1 + 11th overflow attachment on msg 2
    q.communityMessage.getMessagesBySeqsInScope.mockResolvedValueOnce([
      {
        id: "m_att_1",
        channelId: "ch_src",
        authorId: "human_1",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "First batch",
        type: "default",
        seq: 1,
        embeds: null,
        deletedAt: null,
        createdAt: "2026-12-28T09:00:00.000Z",
      },
      {
        id: "m_att_2",
        channelId: "ch_src",
        authorId: "human_1",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "Overflow item",
        type: "default",
        seq: 2,
        embeds: null,
        deletedAt: null,
        createdAt: "2026-12-28T09:01:00.000Z",
      },
    ])
    const tenClean = Array.from({ length: 10 }, (_, idx) => ({
      id: `att_${idx + 1}`,
      messageId: "m_att_1",
      filename: `file_${idx + 1}.txt`,
      contentType: "text/plain",
      size: 64,
    }))
    q.communityAttachment.listByMessageIds.mockResolvedValueOnce([
      ...tenClean,
      {
        id: "att_11_overflow",
        messageId: "m_att_2",
        filename: "secret_11.txt",
        contentType: "text/plain",
        size: 64,
      },
    ])
    q.communityAttachment.listBotAttachableAttachmentsByIds.mockResolvedValueOnce(
      tenClean.map((a) => ({ id: a.id, uploadScope: "human" })),
    )

    const overflowRes = await req.bot("POST", "/api/community/messages/forward", {
      body: {
        target: "/studio#0042/digest",
        messageRefs: ["/studio#0042/general#1", "/studio#0042/general#2"],
      },
    })
    expect(overflowRes.status).toBe(200)
    const createCall = q.communityMessage.createMessage.mock.calls.at(-1)?.[1] as {
      attachmentIds?: string[]
      embeds?: string
    }
    expect(createCall.attachmentIds).toHaveLength(10)
    expect(createCall.attachmentIds).not.toContain("att_11_overflow")
    const parsedEmbed = JSON.parse(createCall.embeds ?? "[]")[0] as {
      items: Array<{ attachments?: Array<{ id: string }> }>
    }
    expect(parsedEmbed.items[0]?.attachments).toHaveLength(10)
    expect(parsedEmbed.items[1]?.attachments).toBeUndefined()

    // P2-1: bot_memory_update card is rejected with 400
    q.communityMessage.getMessagesBySeqsInScope.mockResolvedValueOnce([
      {
        id: "m_mem_card",
        channelId: "ch_src",
        authorId: "bot_1",
        authorName: "Maia",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "Memory updated",
        type: "default",
        seq: 3,
        embeds: [
          {
            kind: "bot_memory_updated",
            version: 1,
            botId: "bot_1",
            eventId: "ev_1",
            occurredAt: "2026-12-28T09:02:00.000Z",
            memoryChanged: true,
            addedLines: 1,
            removedLines: 0,
          },
        ],
        deletedAt: null,
        createdAt: "2026-12-28T09:02:00.000Z",
      },
    ])
    const memCardRes = await req.bot("POST", "/api/community/messages/forward", {
      body: {
        target: "/studio#0042/digest",
        messageRefs: ["/studio#0042/general#3"],
      },
    })
    expect(memCardRes.status).toBe(400)

    // P2-1 (R2): bot_creation_request, server_setup_request, decision_card, friendshipId cards rejected
    const forbiddenCardRows = [
      { id: "m_card_bot", type: "bot_creation_request", friendshipId: null, seq: 4 },
      { id: "m_card_srv", type: "server_setup_request", friendshipId: null, seq: 5 },
      { id: "m_card_dec", type: DECISION_CARD_MESSAGE_TYPE, friendshipId: null, seq: 6 },
      { id: "m_card_fr", type: "default", friendshipId: "fr_1", seq: 7 },
    ]
    for (const card of forbiddenCardRows) {
      q.communityMessage.getMessagesBySeqsInScope.mockResolvedValueOnce([
        {
          id: card.id,
          channelId: "ch_src",
          authorId: "bot_1",
          authorName: "Maia",
          authorImage: null,
          authorAvatarVersion: 0,
          content: "Card",
          type: card.type,
          friendshipId: card.friendshipId,
          seq: card.seq,
          embeds: null,
          deletedAt: null,
          createdAt: "2026-12-28T09:03:00.000Z",
        },
      ])
      const cardRes = await req.bot("POST", "/api/community/messages/forward", {
        body: {
          target: "/studio#0042/digest",
          messageRefs: [`/studio#0042/general#${card.seq}`],
        },
      })
      expect(cardRes.status, card.id).toBe(400)
    }
  })
})
