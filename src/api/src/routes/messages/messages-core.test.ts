import { mockMessagingKernelFromLegacyQueries } from "../../../test/messaging-kernel-v2/legacy-route-mock"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, WS_EVENTS } from "@alook/shared"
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

const mockHandleHumanSend = vi.fn()
const mockHandleBotSend = vi.fn()

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db", select: vi.fn() })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db", select: vi.fn() })),
}))

vi.mock("../../services/message-send", async () => {
  const actual = await vi.importActual<typeof import("../../services/message-send")>(
    "../../services/message-send",
  )
  return {
    ...actual,
    handleHumanSend: (...args: unknown[]) => mockHandleHumanSend(...args),
    handleBotSend: (...args: unknown[]) => mockHandleBotSend(...args),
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
  },
  communityBot: {
    getBotBinding: vi.fn(),
  },
  communityMember: {
    getMember: vi.fn(),
    listMemberUserIds: vi.fn(async () => ["human_1"]),
  },
  communityMembersResolver: {
    resolveChannelContentRecipientUserIds: vi.fn(async () => ["human_1"]),
  },
  communityChannel: {
    getChannel: vi.fn(),
    resolveChannelAccessContext: vi.fn(),
    resolveChannelByNameForMember: vi.fn(),
    getChannelPermission: vi.fn(async () => null),
    getMessageSurfaceAccessContext: vi.fn(),
    getDirectChildThreadsByIds: vi.fn(async () => []),
    getThreadChannelByParentMessage: vi.fn(),
    isChannelPrivate: vi.fn(),
    listChannelMemberIds: vi.fn(async () => ["human_1"]),
    filterChannelVisibleUserIds: vi.fn(async (_db: unknown, _cid: unknown, ids: string[]) => new Set(ids)),
  },
  communityServer: {
    getServer: vi.fn(),
    resolveServerByNameForMember: vi.fn(),
  },
  communityForumPostDelete: {
    deleteForumPost: vi.fn(),
  },
  communityMessageDelete: {
    softDeleteMessage: vi.fn(),
  },
  communityMessage: {
    createMessage: vi.fn(),
    getMessage: vi.fn(),
    getMessageByAuthorAndNonce: vi.fn(),
    getMessagesByIdsInScope: vi.fn(),
    getFirstMessageResourcesByChannelIds: vi.fn(async () => []),
    softDeleteMessage: vi.fn(),
  },
  communityMessageTag: {
    listDistinctTagsForChannel: vi.fn(),
    listTagsForMessages: vi.fn(),
  },
  communityAttachment: {
    listByMessageIds: vi.fn(),
    deleteMessageAttachmentsAndReturnKeys: vi.fn(),
  },
  communityPage: {
    listByMessageIds: vi.fn(),
    getReadableResource: vi.fn(),
    canHumanSharePageToChannel: vi.fn(),
    getBotPublishableHouseholdResource: vi.fn(),
    pageBindingStatement: vi.fn(),
  },
  communityThread: {
    getThreadByParentMessageId: vi.fn(async () => null),
  },
  communityUserProfile: {
    resolveHiddenBotIds: vi.fn(async () => new Set<string>()),
  },
}))

vi.mock("@alook/shared/messaging-kernel", () => mockMessagingKernelFromLegacyQueries(q))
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

import { preparePagePublication } from "@alook/shared/page-publish"
import { app } from "../../app"
import { createCommunityMessage } from "../../services/message-create"
import { stripViewerHiddenEmbeds } from "../../services/message-payload"
import { handleBotSend } from "../../services/message-send-bot"

const SECRET = "messages-core-test-secret"

function makeEnv(options: {
  r2Delete?: ReturnType<typeof vi.fn>
  wsFetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
} = {}) {
  return makeApiEnv(SECRET, {
    wsFetch:
      options.wsFetch ??
      vi.fn(async () => Response.json({ ok: true, sent: 1, allowed: true, retryAfterSec: 0 })),
    overrides: options.r2Delete
      ? { COMMUNITY_MEDIA: { delete: options.r2Delete } as unknown as R2Bucket }
      : undefined,
  })
}

const req = createRouteRequester(app, SECRET, { token: "tok_msg", makeEnv: () => makeEnv() })

describe("community/messages core, channel messages, batch, and forward routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth())
    q.user.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
  })

  it("rejects bot on DELETE /api/community/messages/:id with 401 human session required", async () => {
    const res = await req.bot("DELETE", "/api/community/messages/msg_1")
    expect(res.status).toBe(401)
    await expect(res.json()).resolves.toEqual({
      error: "human session required",
      code: "human_session_required",
    })
  })

  it("soft-deletes human-authored message and schedules R2 media cleanup", async () => {
    q.communityMessage.getMessage.mockResolvedValue({
      id: "msg_1",
      channelId: "ch_1",
      authorId: "human_1",
      seq: 3,
      content: "bye",
      type: "default",
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    q.communityMessageDelete.softDeleteMessage.mockResolvedValue({
      deleted: true,
      deletedAt: "2026-01-01T00:01:00.000Z",
      orphanedR2Keys: ["att/msg_1/file.png"],
      readStateRevisions: [],
      deletedThreadId: null,
      unfollowedBots: [{ botId: "bot_1", ownerUserId: "human_1" }],
      disabledSchedules: [{ ownerUserId: "human_1", eventId: "ev_msg_1" }],
    })

    const wsPayloads: Array<{ url: string; body: Record<string, unknown> }> = []
    const wsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (typeof init?.body === "string") {
        wsPayloads.push({ url, body: JSON.parse(init.body) as Record<string, unknown> })
      }
      return Response.json({ ok: true, sent: 1 })
    })
    const r2Delete = vi.fn(async () => undefined)
    const exec = makeExecutionCtx()
    const res = await req.human("DELETE", "/api/community/messages/msg_1", {
      env: makeEnv({ r2Delete, wsFetch }),
      execCtx: exec.ctx,
    })
    await exec.flush()
    expect(res.status).toBe(204)
    expect(q.communityMessageDelete.softDeleteMessage).toHaveBeenCalledOnce()
    expect(r2Delete).toHaveBeenCalledWith(["att/msg_1/file.png"])
    expect(wsPayloads).toContainEqual({
      url: expect.stringContaining("/owner-schedule/human_1/sync-alarm"),
      body: { ownerUserId: "human_1", eventId: "ev_msg_1", reason: "updated" },
    })
    const followDeliveries = wsPayloads.filter((p) => p.body.type === WS_EVENTS.BOT_FOLLOW_UPDATE)
    expect(followDeliveries).toEqual([
      {
        url: expect.stringContaining("/broadcast/community/user/u:human_1"),
        body: expect.objectContaining({
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: "ch_1",
          serverId: "srv_1",
          botId: "bot_1",
          state: "unfollowed",
          updatedAt: "2026-01-01T00:01:00.000Z",
        }),
      },
    ])

    // Group DM (serverId: null) delete also emits owner-only BOT_FOLLOW_UPDATE with serverId: null
    wsPayloads.length = 0
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_gdm_1",
      channelId: "gdm_1",
      authorId: "human_1",
      seq: 2,
      content: "gdm bye",
      type: "default",
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(
      makeChannelSurfaceContext({
        channel: {
          id: "gdm_1",
          serverId: null,
          categoryId: null,
          name: "Crew",
          type: "group_dm",
          parentChannelId: null,
          parentMessageId: null,
          creatorId: "human_1",
          archived: 0,
          postingPolicy: "everyone",
          botDefaultPermission: "write",
          lastMessageAt: null,
          lastSeq: 2,
          lastVisibleSeq: 2,
          messageCount: 2,
        },
        memberRole: null,
      }),
    )
    q.communityMessageDelete.softDeleteMessage.mockResolvedValueOnce({
      deleted: true,
      deletedAt: "2026-01-01T00:02:00.000Z",
      orphanedR2Keys: [],
      readStateRevisions: [],
      deletedThreadId: null,
      unfollowedBots: [{ botId: "bot_1", ownerUserId: "human_1" }],
    })
    const gdmExec = makeExecutionCtx()
    const gdmRes = await req.human("DELETE", "/api/community/messages/msg_gdm_1", {
      env: makeEnv({ wsFetch }),
      execCtx: gdmExec.ctx,
    })
    await gdmExec.flush()
    expect(gdmRes.status).toBe(204)
    expect(wsPayloads.filter((p) => p.body.type === WS_EVENTS.BOT_FOLLOW_UPDATE)).toEqual([
      {
        url: expect.stringContaining("/broadcast/community/user/u:human_1"),
        body: expect.objectContaining({
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: "gdm_1",
          serverId: null,
          botId: "bot_1",
          state: "unfollowed",
          updatedAt: "2026-01-01T00:02:00.000Z",
        }),
      },
    ])

    // Forum post opener delete passes serverId and syncs disabled schedules via waitUntil
    wsPayloads.length = 0
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_forum_open",
      channelId: "ch_forum",
      authorId: "human_1",
      seq: 3,
      content: "topic",
      type: "default",
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(
      makeChannelSurfaceContext({
        channel: {
          id: "ch_forum",
          serverId: "srv_1",
          categoryId: null,
          name: "forum",
          type: "forum",
          parentChannelId: null,
          parentMessageId: null,
          creatorId: "human_1",
          archived: 0,
          postingPolicy: "everyone",
          botDefaultPermission: "write",
          lastMessageAt: null,
          lastSeq: 3,
          lastVisibleSeq: 3,
          messageCount: 3,
        },
        memberRole: "owner",
      }),
    )
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValueOnce({
      id: "ch_forum_child",
      serverId: "srv_1",
      type: "thread",
      parentChannelId: "ch_forum",
      parentMessageId: "msg_forum_open",
    })
    q.communityMember.getMember.mockResolvedValueOnce({ id: "mem_1", userId: "human_1", role: "owner" })
    q.communityChannel.isChannelPrivate.mockResolvedValueOnce(false)
    q.communityForumPostDelete.deleteForumPost.mockResolvedValueOnce({
      deleted: true,
      readStateRevisions: [],
      disabledSchedules: [{ ownerUserId: "human_1", eventId: "ev_forum_1" }],
    })
    const forumExec = makeExecutionCtx()
    const forumRes = await req.human("DELETE", "/api/community/messages/msg_forum_open", {
      env: makeEnv({ wsFetch }),
      execCtx: forumExec.ctx,
    })
    await forumExec.flush()
    expect(forumRes.status).toBe(204)
    expect(q.communityForumPostDelete.deleteForumPost).toHaveBeenCalledWith(expect.anything(), {
      openerId: "msg_forum_open",
      openerSeq: 3,
      forumChannelId: "ch_forum",
      childChannelId: "ch_forum_child",
      serverId: "srv_1",
    })
    expect(wsPayloads).toContainEqual({
      url: expect.stringContaining("/owner-schedule/human_1/sync-alarm"),
      body: { ownerUserId: "human_1", eventId: "ev_forum_1", reason: "updated" },
    })
  })

  it("returns 204 without waiting on pending side-thread cascade broadcast while registering it in waitUntil", async () => {
    q.communityMessage.getMessage.mockResolvedValue({
      id: "msg_root",
      channelId: "ch_1",
      authorId: "human_1",
      seq: 4,
      content: "root",
      type: "default",
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    q.communityMessageDelete.softDeleteMessage.mockResolvedValue({
      deleted: true,
      deletedAt: "2026-01-01T00:05:00.000Z",
      lastMessageAt: "2026-01-01T00:00:00.000Z",
      wasPinned: false,
      orphanedR2Keys: [],
      readStateRevisions: [],
      deletedThreadId: "th_side_1",
    })

    const releaseBroadcasts: Array<() => void> = []
    const broadcastPayloads: Array<{ url: string; body: string }> = []
    const wsFetch = vi.fn(
      (input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
          const body = typeof init?.body === "string" ? init.body : ""
          broadcastPayloads.push({ url, body })
          releaseBroadcasts.push(() => resolve(Response.json({ ok: true, sent: 1 })))
        }),
    )
    const waitUntilPromises: Array<Promise<unknown>> = []
    const env = makeEnv({ wsFetch })
    const execCtx = {
      waitUntil: (p: Promise<unknown>) => {
        waitUntilPromises.push(p)
      },
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext

    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const settled = await Promise.race([
        Promise.resolve(req.human("DELETE", "/api/community/messages/msg_root", { env, execCtx })).then((res) => ({
          kind: "response" as const,
          res,
        })),
        new Promise<{ kind: "timeout" }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: "timeout" }), 100)
        }),
      ])

      expect(settled.kind).toBe("response")
      if (settled.kind !== "response") return
      expect(settled.res.status).toBe(204)
      expect(waitUntilPromises.length).toBeGreaterThanOrEqual(2)

      await vi.waitFor(() => {
        expect(wsFetch).toHaveBeenCalledTimes(2)
        expect(broadcastPayloads).toHaveLength(2)
      })
      const serialized = JSON.stringify(broadcastPayloads)
      expect(serialized).toContain("community:message.delete")
      expect(serialized).toContain("community:channel.delete")
      expect(serialized).toContain("th_side_1")
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      for (const release of releaseBroadcasts) release()
      await Promise.all(waitUntilPromises)
    }
  })

  it("dispatches POST /api/community/channels/:id/messages to human vs bot send services", async () => {
    mockHandleHumanSend.mockResolvedValue(Response.json({ ok: true, kind: "human" }, { status: 201 }))
    mockHandleBotSend.mockResolvedValue(Response.json({ state: "sent", kind: "bot" }, { status: 200 }))

    const humanRes = await req.human("POST", "/api/community/channels/ch_1/messages", { body: { content: "hi" } })
    expect(humanRes.status).toBe(201)
    expect(mockHandleHumanSend).toHaveBeenCalledOnce()

    const botRes = await req.bot("POST", "/api/community/channels/resolve/messages", {
      body: { channel: "/srv#0001/general", content: { text: "hello" } },
    })
    expect(botRes.status).toBe(200)
    expect(mockHandleBotSend).toHaveBeenCalledOnce()
  })

  it("serves GET /api/community/channels/:id/messages/tags for forum channels", async () => {
    const forum = { ...makeChannelSurfaceContext().channel, id: "forum_1", name: "ideas", type: "forum" }
    q.communityChannel.resolveChannelAccessContext.mockResolvedValue({
      channel: forum,
      anchor: forum,
      role: "member",
      isCreator: false,
      isPrivate: false,
      isChannelMember: true,
    })
    q.communityMessageTag.listDistinctTagsForChannel.mockResolvedValue(["bug"])

    const res = await req.human("GET", "/api/community/channels/forum_1/messages/tags")
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ tags: ["bug"] })
  })

  it("rejects unauth Bearer with 401 before JSON parse and validates auth bot JSON on /forward", async () => {
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValueOnce(null)
    const unauthRes = await req.bot("POST", "/api/community/messages/forward", {
      headers: {
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        "Content-Type": "application/json",
      },
      rawBody: "{malformed",
    })
    expect(unauthRes.status).toBe(401)

    const botMalformedRes = await req.bot("POST", "/api/community/messages/forward", {
      headers: { "Content-Type": "application/json" },
      rawBody: "{malformed",
    })
    expect(botMalformedRes.status).toBe(400)
  })

  it("validates pure-read POST /api/community/messages/batch and /messages/tags/batch", async () => {
    const badBatch = await req.human("POST", "/api/community/messages/batch", { body: { ids: ["m1"] } })
    expect(badBatch.status).toBe(400)

    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    q.communityMessage.getMessagesByIdsInScope.mockResolvedValue([{ id: "m1" }])
    q.communityMessageTag.listTagsForMessages.mockResolvedValue({ m1: ["bug"] })

    const okTags = await req.human("POST", "/api/community/messages/tags/batch", {
      body: { channelId: "ch_1", messageIds: ["m1"] },
    })
    expect(okTags.status).toBe(200)
    await expect(okTags.json()).resolves.toEqual({ tags: { m1: ["bug"] } })

    q.communityMessage.getMessagesByIdsInScope.mockResolvedValueOnce([
      {
        id: "m_own",
        authorId: "human_1",
        authorImage: null,
        authorAvatarVersion: 0,
        authorIsBot: false,
        authorOwnerUserId: null,
        clientNonce: "own-opt-nonce",
      },
      {
        id: "m_own_srv",
        authorId: "human_1",
        authorImage: null,
        authorAvatarVersion: 0,
        authorIsBot: false,
        authorOwnerUserId: null,
        clientNonce: "srv:internal-1",
      },
      {
        id: "m_peer",
        authorId: "human_2",
        authorImage: null,
        authorAvatarVersion: 0,
        authorIsBot: false,
        authorOwnerUserId: null,
        clientNonce: "peer-secret-nonce",
      },
      {
        id: "m_bot",
        authorId: "bot_1",
        authorImage: null,
        authorAvatarVersion: 0,
        authorIsBot: true,
        authorOwnerUserId: "human_2",
        clientNonce: "bot-secret-nonce",
      },
    ])
    const okBatch = await req.human("POST", "/api/community/messages/batch", {
      body: { channelId: "ch_1", ids: ["m_own", "m_own_srv", "m_peer", "m_bot"] },
    })
    expect(okBatch.status).toBe(200)
    const batchJson = (await okBatch.json()) as {
      messages: Array<{ id: string; clientNonce: string | null }>
    }
    expect(batchJson.messages.map((m) => [m.id, m.clientNonce])).toEqual([
      ["m_own", "own-opt-nonce"],
      ["m_own_srv", null],
      ["m_peer", null],
      ["m_bot", null],
    ])
  })

  it("forwards attachments and live Alook Pages with excerpts, preserves nested excerpts on re-forward, caps bound pages, and maps page-binding conflicts to 400", async () => {
    const targetSurface = makeChannelSurfaceContext({
      channel: { ...makeChannelSurfaceContext().channel, id: "ch_2", name: "digest" },
    })
    q.communityChannel.getMessageSurfaceAccessContext
      .mockResolvedValueOnce(makeChannelSurfaceContext())
      .mockResolvedValueOnce(targetSurface)
    q.communityChannel.isChannelPrivate.mockResolvedValue(false)
    q.communityServer.getServer.mockResolvedValue({ id: "srv_1", name: "studio", discriminator: "0042" })
    q.communityMessage.getMessageByAuthorAndNonce.mockResolvedValue(null)
    q.communityMessage.getMessagesByIdsInScope.mockResolvedValue([
      {
        id: "m_doc",
        channelId: "ch_1",
        authorId: "author_a",
        authorName: "Alice",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "",
        type: "default",
        seq: 10,
        createdAt: "2026-12-10T00:00:00.000Z",
        embeds: [
          { kind: "alook_page", id: "pg_doc", type: "docs", title: "Spec", excerpt: "Top-level excerpt" },
          { kind: "alook_page", id: "pg_deleted", type: "page", title: "Deleted Page" },
        ],
      },
      {
        id: "m_refwd",
        channelId: "ch_1",
        authorId: "author_b",
        authorName: "Bob",
        authorImage: null,
        authorAvatarVersion: 0,
        content: "",
        type: "default",
        seq: 11,
        createdAt: "2026-12-10T00:01:00.000Z",
        embeds: [
          {
            kind: "forwarded_message",
            sourceKind: "channel",
            items: [
              {
                authorName: "Claire",
                content: "Deck attached",
                createdAt: "2026-12-09T10:00:00.000Z",
                pages: [
                  { kind: "alook_page", id: "pg_slides", type: "slides", title: "Q4 Deck", excerpt: "Nested excerpt" },
                ],
              },
            ],
          },
        ],
      },
    ])
    q.communityAttachment.listByMessageIds.mockResolvedValue([
      { id: "att_1", messageId: "m_doc", filename: "report.pdf", contentType: "application/pdf", size: 2048, piiFilters: null },
    ])
    q.communityPage.listByMessageIds.mockResolvedValue([
      {
        id: "pg_doc",
        messageId: "m_doc",
        ownerUserId: "human_1",
        publicShareToken: null,
        type: "docs",
        title: "Spec",
      },
      {
        id: "pg_slides",
        messageId: "m_refwd",
        ownerUserId: "author_b",
        publicShareToken: "pub_tok_slides",
        type: "slides",
        title: "Q4 Deck",
      },
    ])
    q.communityPage.pageBindingStatement.mockImplementation((_db: unknown, data: { id: string; messageId: string; authorId: string }) => ({
      bound: data,
    }))
    q.communityMessage.createMessage.mockImplementation(async (_db: unknown, data: Record<string, unknown>) => {
      const extraFactory = data.extraStatementsForMessage as ((id: string) => unknown[]) | undefined
      return {
        id: "msg_fwd_1",
        channelId: data.channelId,
        authorId: data.authorId,
        content: data.content,
        type: "default",
        seq: 1,
        replyToId: null,
        embeds: data.embeds,
        mentions: null,
        createdAt: "2026-12-10T00:02:00.000Z",
        editedAt: null,
        deletedAt: null,
        pinned: false,
        attachments: [
          { id: "att_1", messageId: "msg_fwd_1", filename: "report.pdf", contentType: "application/pdf", size: 2048, r2Key: "attachments/att_1", piiFilters: null },
        ],
        authorProfile: {
          name: "Human",
          image: null,
          avatarVersion: 0,
          isBot: false,
          resourceProfile: { id: "human_1", name: "Human", discriminator: "0001", avatar: "H", image: null, avatarVersion: 0, isBot: false, ownerUserId: null },
        },
        extraBoundStatements: extraFactory ? extraFactory("msg_fwd_1") : [],
      }
    })

    const okRes = await req.human("POST", "/api/community/messages/forward", {
      body: { sourceChannelId: "ch_1", targetChannelId: "ch_2", messageIds: ["m_doc", "m_refwd"], nonce: "nonce_fwd_1" },
    })
    expect(okRes.status).toBe(201)
    expect(q.communityMessage.createMessage).toHaveBeenCalledTimes(1)
    const createCall = q.communityMessage.createMessage.mock.calls[0]?.[1] as { attachmentIds?: string[]; embeds?: string }
    expect(createCall.attachmentIds).toEqual(["att_1"])
    const parsedEmbeds = JSON.parse(createCall.embeds ?? "[]") as Array<{
      items: Array<{ pages?: Array<{ id: string; excerpt?: string }> }>
    }>
    expect(parsedEmbeds[0]?.items[0]?.pages).toEqual([
      { kind: "alook_page", id: "pg_doc", type: "docs", title: "Spec", excerpt: "Top-level excerpt" },
    ])
    expect(parsedEmbeds[0]?.items[1]?.pages).toEqual([
      { kind: "alook_page", id: "pg_slides", type: "slides", title: "Q4 Deck", excerpt: "Nested excerpt" },
    ])
    for (const id of ["pg_doc", "pg_slides"]) {
      expect(q.communityPage.pageBindingStatement).toHaveBeenCalledWith(expect.anything(), {
        id,
        messageId: expect.any(String),
        authorId: "human_1",
        targetChannelId: "ch_2",
      })
    }

    q.communityChannel.getMessageSurfaceAccessContext
      .mockResolvedValueOnce(makeChannelSurfaceContext())
      .mockResolvedValueOnce(targetSurface)
    q.communityMessage.createMessage.mockRejectedValueOnce(
      new Error("D1_ERROR: NOT NULL constraint failed: community_message_page.page_id"),
    )
    const conflictRes = await req.human("POST", "/api/community/messages/forward", {
      body: {
        sourceChannelId: "ch_1",
        targetChannelId: "ch_2",
        messageIds: ["m_doc", "m_refwd"],
        nonce: "nonce_fwd_conflict",
      },
    })
    expect(conflictRes.status).toBe(400)
    await expect(conflictRes.json()).resolves.toMatchObject({
      error: { message: "page not found or not attachable to this target" },
    })
  })

  it("blocks forwarding sensitive email_send_approval and bot_trigger_request cards (P2-2)", async () => {
    const targetSurface = {
      ...makeChannelSurfaceContext(),
      channel: { ...makeChannelSurfaceContext().channel, id: "ch_2", name: "target" },
    }
    q.communityChannel.isChannelPrivate.mockResolvedValue(false)
    q.communityServer.getServer.mockResolvedValue({ id: "srv_1", name: "studio", discriminator: "0042" })
    q.communityMessage.getMessageByAuthorAndNonce.mockResolvedValue(null)
    for (const badMsg of [
      {
        id: "m_email_ap",
        channelId: "ch_1",
        authorId: "bot_1",
        authorName: "Bot",
        authorImage: null,
        authorAvatarVersion: 0,
        type: "default",
        seq: 1,
        content: "Approval needed",
        embeds: [{
          kind: "email_send_approval",
          approvalId: "emap_1",
          triggerId: "tr_1",
          botId: "bot_1",
          accountEmail: "owner@example.test",
          digest: "a".repeat(64),
          status: "pending",
          expiresAt: "2026-12-22T06:00:00.000Z",
          summary: {
            to: ["boss@example.test"],
            cc: [],
            bcc: [],
            subject: "Secret",
            attachmentCount: 0,
            attachments: [],
            snippet: "Hi",
            bodyTruncated: false,
            bodyCharLength: 2,
          },
        }],
        createdAt: "2026-12-22T05:00:00.000Z",
      },
      {
        id: "m_trig_req",
        channelId: "ch_1",
        authorId: "bot_1",
        authorName: "Bot",
        authorImage: null,
        authorAvatarVersion: 0,
        type: "bot_trigger_request",
        seq: 2,
        content: "Trigger request",
        embeds: null,
        createdAt: "2026-12-22T05:00:00.000Z",
      },
    ]) {
      q.communityChannel.getMessageSurfaceAccessContext
        .mockResolvedValueOnce(makeChannelSurfaceContext())
        .mockResolvedValueOnce(targetSurface)
      q.communityMessage.getMessagesByIdsInScope.mockResolvedValueOnce([badMsg])
      const res = await req.human("POST", "/api/community/messages/forward", {
        body: {
          sourceChannelId: "ch_1",
          targetChannelId: "ch_2",
          messageIds: [badMsg.id],
          nonce: `nonce_${badMsg.id}`,
        },
      })
      expect(res.status).toBe(400)
    }
  })

  it("stamps precomputed KPI excerpt from R2 head onto dashboard alook_page embeds", async () => {
    q.communityPage.getBotPublishableHouseholdResource.mockResolvedValueOnce({
      page: { id: "page_dash_embed", type: "dashboard", title: "Revenue Pulse" },
      canPublish: true,
    })
    const head = vi.fn(async (key: string) =>
      key === "docs/page_dash_embed/content.md"
        ? { etag: "etag_1", customMetadata: { excerpt: "MRR: $12.5K ▲+25.0%" } }
        : null,
    )
    const prepared = await preparePagePublication(
      {} as never,
      "bot_1",
      "page_dash_embed",
      "ch_public",
      { COMMUNITY_MEDIA: { head } as unknown as R2Bucket },
    )
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    expect(head).toHaveBeenCalledWith("docs/page_dash_embed/content.md")
    expect(JSON.parse(prepared.embeds)).toEqual([{
      kind: "alook_page",
      id: "page_dash_embed",
      type: "dashboard",
      title: "Revenue Pulse",
      excerpt: "MRR: $12.5K ▲+25.0%",
    }])
  })

  it("threads target.channelId through handleBotSend and returns 403 on DM Page outward publish", async () => {
    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce({
      id: "srv_1",
      name: "studio",
      discriminator: "0001",
    })
    q.communityChannel.resolveChannelByNameForMember.mockResolvedValueOnce({
      id: "ch_public",
      serverId: "srv_1",
      type: "text",
      name: "general",
    })
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(
      makeChannelSurfaceContext({ channel: { id: "ch_public", serverId: "srv_1", type: "text" } }),
    )
    q.communityMessage.getMessageByAuthorAndNonce.mockResolvedValueOnce(null)
    q.communityPage.getBotPublishableHouseholdResource.mockResolvedValueOnce({
      page: { id: "page_dm_only", botId: "bot_1", type: "docs", title: "Private DM Doc" },
      canPublish: false,
    })

    const res = await handleBotSend(
      {
        db: {} as never,
        env: makeEnv(),
        executionCtx: makeExecutionCtx().ctx,
      },
      "bot_1",
      {
        channel: "/studio#0001/general",
        content: { text: "sharing" },
        page: { id: "page_dm_only" },
        nonce: "nonce_dm_page_1",
      },
      { requireAlignment: false },
    )
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      error: "DM pages cannot be published to external channels",
      code: "PAGE_FORWARD_FORBIDDEN",
    })
    expect(q.communityPage.getBotPublishableHouseholdResource).toHaveBeenCalledWith(
      expect.anything(),
      { pageId: "page_dm_only", botId: "bot_1", targetChannelId: "ch_public" },
    )

    // Atomic page conflict in createCommunityMessage returns 403 PAGE_FORWARD_FORBIDDEN for bots
    q.communityMessage.createMessage.mockRejectedValueOnce(
      new Error("NOT NULL constraint failed: community_message_page.page_id"),
    )
    const conflict = await createCommunityMessage(
      { db: {} as never, env: makeEnv(), executionCtx: makeExecutionCtx().ctx },
      {
        authorId: "bot_1",
        authorKind: "bot",
        target: {
          kind: "channel",
          channelId: "ch_public",
          serverId: "srv_1",
        },
        body: { content: "sharing" },
      },
    )
    expect(conflict).toEqual({
      ok: false,
      status: 403,
      code: "PAGE_FORWARD_FORBIDDEN",
      error: "DM pages cannot be published to external channels",
    })
  })

  it("lets humans share a readable Page card in chat (including embed-only), stamps doc excerpt, rejects unreadable/invalid/forum targets", async () => {
    const { handleHumanSend: realHandleHumanSend } = await vi.importActual<
      typeof import("../../services/message-send")
    >("../../services/message-send")
    const head = vi.fn(async () => ({ customMetadata: { excerpt: "Live checklist summary" } }))
    const env = makeEnv()
    ;(env as unknown as { COMMUNITY_MEDIA: { head: typeof head } }).COMMUNITY_MEDIA = { head }
    const deps = { db: {} as never, env, executionCtx: makeExecutionCtx().ctx }

    const baseChannel = makeChannelSurfaceContext().channel
    q.communityChannel.getMessageSurfaceAccessContext.mockReset()
    q.communityChannel.isChannelPrivate.mockResolvedValue(false)
    q.communityServer.getServer.mockResolvedValue({ id: "srv_1", name: "studio", discriminator: "0042" })
    q.communityMessage.getMessageByAuthorAndNonce.mockResolvedValue(null)

    // Invalid page payload -> 400
    const badRes = await realHandleHumanSend(
      deps,
      "human_1",
      { id: "ch_1" },
      { content: "", page: { id: "  " } },
      BUSINESS_SCHEMA_VERSION,
    )
    expect(badRes.status).toBe(400)

    // Forum target -> 400
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(
      makeChannelSurfaceContext({ channel: { ...baseChannel, id: "ch_forum", type: "forum" } }),
    )
    const forumRes = await realHandleHumanSend(
      deps,
      "human_1",
      { id: "ch_forum" },
      { content: "hi", page: { id: "pg_1" } },
      BUSINESS_SCHEMA_VERSION,
    )
    expect(forumRes.status).toBe(400)

    // Unreadable / missing page -> 404
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(
      makeChannelSurfaceContext({ channel: { ...baseChannel, id: "ch_1", type: "text" } }),
    )
    q.communityPage.getReadableResource.mockResolvedValueOnce(null)
    const missingRes = await realHandleHumanSend(
      deps,
      "human_1",
      { id: "ch_1" },
      { content: "", page: { id: "pg_missing" } },
      BUSINESS_SCHEMA_VERSION,
    )
    expect(missingRes.status).toBe(404)

    // Readable private 1:1 DM page owned by another user -> 403 (before R2 HEAD)
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(
      makeChannelSurfaceContext({ channel: { ...baseChannel, id: "ch_1", type: "text" } }),
    )
    q.communityPage.getReadableResource.mockResolvedValueOnce({
      id: "pg_other_priv",
      ownerUserId: "human_other",
      publicShareToken: null,
      type: "docs",
      title: "Private Spec",
    })
    q.communityPage.canHumanSharePageToChannel.mockResolvedValueOnce(false)
    const forbiddenRes = await realHandleHumanSend(
      deps,
      "human_1",
      { id: "ch_1" },
      { content: "", page: { id: "pg_other_priv" } },
      BUSINESS_SCHEMA_VERSION,
    )
    expect(forbiddenRes.status).toBe(403)
    expect(q.communityPage.canHumanSharePageToChannel).toHaveBeenCalledWith(
      expect.anything(),
      "pg_other_priv",
      "human_1",
      "ch_1",
    )
    expect(head).not.toHaveBeenCalled()
    q.communityPage.canHumanSharePageToChannel.mockClear()

    // Readable doc page with empty content -> 201 embed-only message + pageBindingStatement
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(
      makeChannelSurfaceContext({ channel: { ...baseChannel, id: "ch_1", type: "text" } }),
    )
    q.communityPage.getReadableResource.mockResolvedValueOnce({
      id: "pg_doc_1",
      ownerUserId: "human_1",
      publicShareToken: null,
      type: "docs",
      title: "Launch Notes",
    })
    q.communityPage.pageBindingStatement.mockReturnValueOnce({ kind: "page-binding" })
    const expectedPageEmbed = {
      kind: "alook_page",
      id: "pg_doc_1",
      type: "docs",
      title: "Launch Notes",
      excerpt: "Live checklist summary",
    }
    q.communityMessage.createMessage.mockResolvedValueOnce({
      id: "msg_page_1",
      channelId: "ch_1",
      authorId: "human_1",
      seq: 7,
      content: "",
      type: "chat",
      embeds: JSON.stringify([expectedPageEmbed]),
      replyToId: null,
      mentionType: null,
      clientNonce: "nonce_page_share_1",
      createdAt: "2026-12-31T10:00:00Z",
      editedAt: null,
      deletedAt: null,
      authorProfile: {
        name: "Gus",
        image: null,
        avatarVersion: 0,
        isBot: false,
        resourceProfile: {
          id: "human_1",
          name: "Gus",
          discriminator: "1813",
          avatar: "G",
          image: null,
          avatarVersion: 0,
          isBot: false,
          ownerUserId: null,
        },
      },
    })

    const okRes = await realHandleHumanSend(
      deps,
      "human_1",
      { id: "ch_1" },
      { content: "", page: { id: "pg_doc_1" }, nonce: "nonce_page_share_1" },
      BUSINESS_SCHEMA_VERSION,
    )
    expect(okRes.status).toBe(201)
    expect(q.communityPage.canHumanSharePageToChannel).not.toHaveBeenCalled()
    expect(head).toHaveBeenCalledWith("docs/pg_doc_1/content.md")
    expect(q.communityPage.pageBindingStatement).toHaveBeenCalledWith(expect.anything(), {
      id: "pg_doc_1",
      messageId: expect.any(String),
      authorId: "human_1",
      targetChannelId: "ch_1",
    })
    const createCall = q.communityMessage.createMessage.mock.calls.at(-1)?.[1] as { embeds?: string }
    expect(JSON.parse(createCall.embeds ?? "[]")).toEqual([
      { kind: "alook_page", id: "pg_doc_1", type: "docs", title: "Launch Notes", excerpt: "Live checklist summary" },
    ])
  })

  it("validates page bounds, rate-limits before D1/R2, fails open on R2 errors, and pairs with ownerMessageAuth", async () => {
    const { handleHumanSend: realHandleHumanSend } = await vi.importActual<
      typeof import("../../services/message-send")
    >("../../services/message-send")
    const baseChannel = makeChannelSurfaceContext().channel
    q.communityChannel.getMessageSurfaceAccessContext.mockReset()
    q.communityChannel.isChannelPrivate.mockResolvedValue(false)
    q.communityServer.getServer.mockResolvedValue({ id: "srv_1", name: "studio", discriminator: "0042" })
    q.communityMessage.getMessageByAuthorAndNonce.mockResolvedValue(null)

    const head = vi.fn(async () => ({ customMetadata: { excerpt: "unused" } }))
    const normalEnv = makeEnv()
    ;(normalEnv as unknown as { COMMUNITY_MEDIA: { head: typeof head } }).COMMUNITY_MEDIA = { head }
    const deps = { db: {} as never, env: normalEnv, executionCtx: makeExecutionCtx().ctx }

    // Non-object, array, and >128-char page IDs all return 400
    for (const invalidPage of ["pg_str", ["pg_arr"], { id: "a".repeat(129) }]) {
      const res = await realHandleHumanSend(
        deps,
        "human_1",
        { id: "ch_1" },
        { content: "", page: invalidPage },
        BUSINESS_SCHEMA_VERSION,
      )
      expect(res.status).toBe(400)
    }

    // 429 rate-limit must short-circuit before D1 getReadableResource and R2 head
    const limitedEnv = makeEnv({
      wsFetch: vi.fn(async () => Response.json({ allowed: false, retryAfterSec: 30 })),
    })
    ;(limitedEnv as unknown as { COMMUNITY_MEDIA: { head: typeof head } }).COMMUNITY_MEDIA = { head }
    const limitedDeps = { db: {} as never, env: limitedEnv, executionCtx: makeExecutionCtx().ctx }
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(
      makeChannelSurfaceContext({ channel: { ...baseChannel, id: "ch_1", type: "text" } }),
    )
    const limitedRes = await realHandleHumanSend(
      limitedDeps,
      "human_1",
      { id: "ch_1" },
      { content: "", page: { id: "pg_rate_1" } },
      BUSINESS_SCHEMA_VERSION,
    )
    expect(limitedRes.status).toBe(429)
    expect(q.communityPage.getReadableResource).not.toHaveBeenCalled()
    expect(head).not.toHaveBeenCalled()

    const makeCreatedRow = (id: string, embeds: unknown[]) => ({
      id,
      channelId: "ch_1",
      authorId: "human_1",
      seq: 8,
      content: "",
      type: "chat",
      embeds: JSON.stringify(embeds),
      replyToId: null,
      mentionType: null,
      clientNonce: null,
      createdAt: "2026-12-31T10:00:00Z",
      editedAt: null,
      deletedAt: null,
      authorProfile: {
        name: "Gus",
        image: null,
        avatarVersion: 0,
        isBot: false,
        resourceProfile: {
          id: "human_1",
          name: "Gus",
          discriminator: "1813",
          avatar: "G",
          image: null,
          avatarVersion: 0,
          isBot: false,
          ownerUserId: null,
        },
      },
    })

    // HTML page skips R2 HEAD and pairs cleanly with ownerMessageAuth
    const validAuth = {
      envelope: {
        v: 1 as const,
        alg: "ed25519" as const,
        keyId: "C".repeat(22),
        pubKey: "A".repeat(43),
        ownerUserId: "human_1",
        scope: "bot:message" as const,
        nonce: "D".repeat(24),
        iat: 1_700_000_000_000,
        payloadHash: "a".repeat(64),
        sig: "B".repeat(86),
      },
      clientMsgId: "cm_page_auth_1",
    }
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(
      makeChannelSurfaceContext({ channel: { ...baseChannel, id: "ch_1", type: "text" } }),
    )
    q.communityPage.getReadableResource.mockResolvedValueOnce({
      id: "pg_html_1",
      ownerUserId: "human_1",
      publicShareToken: null,
      type: "page",
      title: "Interactive Poll",
    })
    q.communityPage.pageBindingStatement.mockReturnValueOnce({ kind: "page-binding" })
    q.communityMessage.createMessage.mockResolvedValueOnce(
      makeCreatedRow("msg_html_auth", [
        { kind: "alook_page", id: "pg_html_1", type: "page", title: "Interactive Poll" },
        { kind: "owner_message_auth", v: 1, ...validAuth },
      ]),
    )
    const htmlRes = await realHandleHumanSend(
      deps,
      "human_1",
      { id: "ch_1" },
      { content: "", page: { id: "pg_html_1" }, ownerMessageAuth: validAuth },
      BUSINESS_SCHEMA_VERSION,
    )
    expect(htmlRes.status).toBe(201)
    expect(head).not.toHaveBeenCalled()
    const htmlCreateCall = q.communityMessage.createMessage.mock.calls.at(-1)?.[1] as { embeds?: string }
    const persistedHtmlEmbeds = JSON.parse(htmlCreateCall.embeds ?? "[]") as unknown[]
    expect(persistedHtmlEmbeds).toHaveLength(2)
    expect(stripViewerHiddenEmbeds(persistedHtmlEmbeds, true)).toEqual([
      { kind: "alook_page", id: "pg_html_1", type: "page", title: "Interactive Poll" },
    ])

    // Doc-backed page fails open when R2 HEAD throws
    head.mockRejectedValueOnce(new Error("R2 transient outage"))
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(
      makeChannelSurfaceContext({ channel: { ...baseChannel, id: "ch_1", type: "text" } }),
    )
    q.communityPage.getReadableResource.mockResolvedValueOnce({
      id: "pg_doc_r2_err",
      ownerUserId: "human_other",
      publicShareToken: "pub_tok_1",
      type: "docs",
      title: "Resilient Doc",
    })
    q.communityPage.pageBindingStatement.mockReturnValueOnce({ kind: "page-binding" })
    q.communityMessage.createMessage.mockResolvedValueOnce(
      makeCreatedRow("msg_doc_r2_err", [
        { kind: "alook_page", id: "pg_doc_r2_err", type: "docs", title: "Resilient Doc" },
      ]),
    )
    const r2ErrRes = await realHandleHumanSend(
      deps,
      "human_1",
      { id: "ch_1" },
      { content: "", page: { id: "pg_doc_r2_err" } },
      BUSINESS_SCHEMA_VERSION,
    )
    expect(r2ErrRes.status).toBe(201)
    expect(head).toHaveBeenCalledWith("docs/pg_doc_r2_err/content.md")
    const r2CreateCall = q.communityMessage.createMessage.mock.calls.at(-1)?.[1] as { embeds?: string }
    expect(JSON.parse(r2CreateCall.embeds ?? "[]")).toEqual([
      { kind: "alook_page", id: "pg_doc_r2_err", type: "docs", title: "Resilient Doc" },
    ])
  })

  it("emits canonical domain codes across message item, batch, and send guard branches", async () => {
    // batch.ts: >100 ids, missing channelId, access denied, thread_not_found
    const tooMany = await req.human("POST", "/api/community/messages/batch", {
      body: { channelId: "ch_1", ids: Array.from({ length: 101 }, (_, i) => `m_${i}`) },
    })
    expect(tooMany.status).toBe(400)
    await expect(tooMany.json()).resolves.toMatchObject({ error: { domainCode: "batch_too_many_ids" } })

    const noCh = await req.human("POST", "/api/community/messages/batch", { body: { ids: [] } })
    expect(noCh.status).toBe(400)
    await expect(noCh.json()).resolves.toMatchObject({ error: { domainCode: "missing_channel_id" } })

    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(null)
    const batchDenied = await req.human("POST", "/api/community/messages/batch", {
      body: { channelId: "ch_missing", ids: [] },
    })
    expect(batchDenied.status).toBe(404)
    await expect(batchDenied.json()).resolves.toMatchObject({ error: { domainCode: "channel_not_found" } })

    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(makeChannelSurfaceContext())
    q.communityChannel.getDirectChildThreadsByIds.mockResolvedValueOnce([])
    const threadMissing = await req.human("POST", "/api/community/messages/batch", {
      body: { channelId: "ch_1", firstInChannelIds: ["th_missing"] },
    })
    expect(threadMissing.status).toBe(404)
    await expect(threadMissing.json()).resolves.toMatchObject({ error: { domainCode: "thread_not_found" } })

    const tagsTooMany = await req.human("POST", "/api/community/messages/tags/batch", {
      body: { channelId: "ch_1", messageIds: Array.from({ length: 101 }, (_, i) => `m_${i}`) },
    })
    expect(tagsTooMany.status).toBe(400)
    await expect(tagsTooMany.json()).resolves.toMatchObject({ error: { domainCode: "batch_too_many_ids" } })

    const tagsNoCh = await req.human("POST", "/api/community/messages/tags/batch", { body: { messageIds: [] } })
    expect(tagsNoCh.status).toBe(400)
    await expect(tagsNoCh.json()).resolves.toMatchObject({ error: { domainCode: "missing_channel_id" } })

    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(null)
    const tagsDenied = await req.human("POST", "/api/community/messages/tags/batch", {
      body: { channelId: "ch_missing", messageIds: [] },
    })
    expect(tagsDenied.status).toBe(404)
    await expect(tagsDenied.json()).resolves.toMatchObject({ error: { domainCode: "channel_not_found" } })

    // item.ts: human GET /resolve, missing msg, access denied
    const resResolve = await req.human("GET", "/api/community/messages/resolve")
    expect(resResolve.status).toBe(400)
    await expect(resResolve.json()).resolves.toMatchObject({ error: { domainCode: "missing_message_id" } })

    q.communityMessage.getMessage.mockResolvedValueOnce(null)
    const resMissing = await req.human("GET", "/api/community/messages/msg_missing")
    expect(resMissing.status).toBe(404)
    await expect(resMissing.json()).resolves.toMatchObject({ error: { domainCode: "message_not_found" } })

    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_1", channelId: "ch_1", authorId: "human_1", seq: 1, content: "hi", type: "default", deletedAt: null,
    })
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(null)
    const resNoAccess = await req.human("GET", "/api/community/messages/msg_1")
    expect(resNoAccess.status).toBe(404)
    await expect(resNoAccess.json()).resolves.toMatchObject({ error: { domainCode: "message_not_found" } })

    // item.ts: bot resolve invalid ref/seq/0/deleted
    const botNoRef = await req.bot("GET", "/api/community/messages/resolve?seq=1")
    expect(botNoRef.status).toBe(400)
    await expect(botNoRef.json()).resolves.toMatchObject({ code: "channel_ref_required" })

    const botBadSeq = await req.bot("GET", "/api/community/messages/resolve?ref=/srv%231234/ch&seq=abc")
    expect(botBadSeq.status).toBe(400)
    await expect(botBadSeq.json()).resolves.toMatchObject({ code: "invalid_seq" })

    const botBigSeq = await req.bot(
      "GET",
      "/api/community/messages/resolve?ref=/srv%231234/ch&seq=999999999999999999999",
    )
    expect(botBigSeq.status).toBe(400)
    await expect(botBigSeq.json()).resolves.toMatchObject({ code: "invalid_seq" })

    const botSeq0 = await req.bot("GET", "/api/community/messages/resolve?ref=/srv%231234/ch&seq=0")
    expect(botSeq0.status).toBe(404)
    await expect(botSeq0.json()).resolves.toMatchObject({ code: "message_not_found" })

    // item.ts: DELETE guards (resolve, missing, access denied, forum opener, system, forbidden)
    const delResolve = await req.human("DELETE", "/api/community/messages/resolve")
    expect(delResolve.status).toBe(400)
    await expect(delResolve.json()).resolves.toMatchObject({ error: { domainCode: "missing_message_id" } })

    q.communityMessage.getMessage.mockResolvedValueOnce(null)
    const delMissing = await req.human("DELETE", "/api/community/messages/msg_none")
    expect(delMissing.status).toBe(404)

    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_1",
      channelId: "ch_1",
      authorId: "human_1",
      seq: 1,
      content: "hi",
      type: "default",
      deletedAt: null,
    })
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(null)
    const delNoAccess = await req.human("DELETE", "/api/community/messages/msg_1")
    expect(delNoAccess.status).toBe(404)

    const forumCtx = makeChannelSurfaceContext({
      channel: { id: "ch_forum", type: "forum", serverId: "srv_1", archived: 0, readOnly: 0 },
    })
    const forumMsg = (authorId: string) => ({
      id: "msg_forum",
      channelId: "ch_forum",
      authorId,
      seq: 1,
      content: "post",
      type: "default",
      deletedAt: null,
    })

    q.communityMessage.getMessage.mockResolvedValueOnce(forumMsg("human_1"))
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(forumCtx)
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValueOnce(null)
    const delNoChild = await req.human("DELETE", "/api/community/messages/msg_forum")
    expect(delNoChild.status).toBe(409)
    await expect(delNoChild.json()).resolves.toMatchObject({ error: { domainCode: "forum_opener_required" } })

    q.communityMessage.getMessage.mockResolvedValueOnce(forumMsg("other_1"))
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(forumCtx)
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValueOnce({
      id: "th_1", type: "thread", parentChannelId: "ch_forum", parentMessageId: "msg_forum", serverId: "srv_1",
    })
    q.communityMember.getMember.mockResolvedValueOnce(null)
    const delNoMember = await req.human("DELETE", "/api/community/messages/msg_forum")
    expect(delNoMember.status).toBe(403)

    q.communityMessage.getMessage.mockResolvedValueOnce(forumMsg("other_1"))
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(forumCtx)
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValueOnce({
      id: "th_1", type: "thread", parentChannelId: "ch_forum", parentMessageId: "msg_forum", serverId: "srv_1",
    })
    q.communityMember.getMember.mockResolvedValueOnce({ role: "member" })
    const delForumForbidden = await req.human("DELETE", "/api/community/messages/msg_forum")
    expect(delForumForbidden.status).toBe(403)
    await expect(delForumForbidden.json()).resolves.toMatchObject({ error: { domainCode: "message_delete_forbidden" } })

    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_sys",
      channelId: "ch_1",
      authorId: "human_1",
      seq: 1,
      content: "joined",
      type: "system",
      deletedAt: null,
    })
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(makeChannelSurfaceContext())
    const delSys = await req.human("DELETE", "/api/community/messages/msg_sys")
    expect(delSys.status).toBe(409)
    await expect(delSys.json()).resolves.toMatchObject({ error: { domainCode: "system_message_delete_forbidden" } })

    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_other",
      channelId: "ch_1",
      authorId: "other_user",
      seq: 1,
      content: "hi",
      type: "default",
      deletedAt: null,
    })
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(makeChannelSurfaceContext())
    q.user.getUserInternal.mockResolvedValueOnce({ id: "other_user", isBot: false, ownerUserId: null })
    q.communityMember.getMember.mockResolvedValueOnce({ role: "member" })
    q.communityChannel.isChannelPrivate.mockResolvedValueOnce(false)
    const delForbidden = await req.human("DELETE", "/api/community/messages/msg_other")
    expect(delForbidden.status).toBe(403)
    await expect(delForbidden.json()).resolves.toMatchObject({ error: { domainCode: "message_delete_forbidden" } })

    // item.ts: PUT/DELETE /tags error branches
    q.communityMessage.getMessage.mockResolvedValueOnce(null)
    const putTagMissing = await req.human("PUT", "/api/community/messages/msg_none/tags", { body: { tags: ["bug"] } })
    expect(putTagMissing.status).toBe(404)
    await expect(putTagMissing.json()).resolves.toMatchObject({ error: { domainCode: "message_not_found" } })

    q.communityMessage.getMessage.mockResolvedValueOnce(null)
    const delTagMissing = await req.human("DELETE", "/api/community/messages/msg_none/tags/bug")
    expect(delTagMissing.status).toBe(404)
    await expect(delTagMissing.json()).resolves.toMatchObject({ error: { domainCode: "message_not_found" } })

    // item.ts: bot resolve target error & missing seq message
    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce([])
    const botTargetMiss = await req.bot("GET", "/api/community/messages/resolve?ref=/srv%231234/ch&seq=1")
    expect(botTargetMiss.status).toBe(404)
    await expect(botTargetMiss.json()).resolves.toMatchObject({ code: "channel_not_found" })

    // message-send.ts & message-send-bot.ts: sendHumanForwardedMessage srv: nonce + handleBotSend srv: nonce
    const { sendHumanForwardedMessage } = await import("../../services/message-send")
    const { handleBotSend } = await import("../../services/message-send-bot")
    const fwdSrvNonce = await sendHumanForwardedMessage(
      { db: {} as never, env: makeEnv() },
      {
        authorId: "human_1",
        target: { kind: "channel", channelId: "ch_1", serverId: "srv_1" },
        content: "hi",
        embeds: "[]",
        clientNonce: "srv:reserved",
        contract: BUSINESS_SCHEMA_VERSION,
      },
    )
    expect(fwdSrvNonce.status).toBe(400)
    await expect(fwdSrvNonce.json()).resolves.toMatchObject({ code: "invalid_client_nonce" })

    const botPayloadBad = await handleBotSend({ db: {} as never, env: makeEnv() }, "bot_1", {})
    expect(botPayloadBad.status).toBe(400)
    await expect(botPayloadBad.json()).resolves.toMatchObject({ code: "invalid_payload" })

    const { sendBotForwardedMessage } = await import("../../services/message-send-bot")
    const botSrvNonce = await sendBotForwardedMessage(
      { db: {} as never, env: makeEnv() },
      "bot_1",
      {
        targetRef: "/srv#1234/ch",
        content: "hi",
        embeds: "[]",
        nonce: "srv:reserved",
        resolvedTarget: {
          canonicalRef: "/srv#1234/ch",
          target: { kind: "channel", channelId: "ch_1", serverId: "srv_1" },
          access: makeChannelSurfaceContext(),
        } as never,
      },
    )
    expect(botSrvNonce.status).toBe(400)
    await expect(botSrvNonce.json()).resolves.toMatchObject({ code: "invalid_client_nonce" })

    const { handleHumanSend } = await vi.importActual<typeof import("../../services/message-send")>(
      "../../services/message-send",
    )
    q.communityChannel.getMessageSurfaceAccessContext.mockResolvedValueOnce(
      makeChannelSurfaceContext({
        channel: { id: "ch_forum", type: "forum", serverId: "srv_1", archived: 0, readOnly: 0 },
      }),
    )
    const forumReplyNonce = await handleHumanSend(
      { db: {} as never, env: makeEnv() },
      "human_1",
      { id: "ch_forum" },
      { content: "Post", initialReply: { nonce: "srv:bad", content: "hi" } },
      BUSINESS_SCHEMA_VERSION,
    )
    expect(forumReplyNonce.status).toBe(400)
    await expect(forumReplyNonce.json()).resolves.toMatchObject({ code: "invalid_client_nonce" })
  })
})
