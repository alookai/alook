import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeChannelSurfaceContext,
  makeExecutionCtx,
  makeHumanSession,
  makeRunnerKeyAuth,
} from "../route-test-helpers"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockGetMessage = vi.fn()
const mockGetMessageSurfaceAccessContext = vi.fn()
const mockGetMessagesByIdsInScope = vi.fn()
const mockListTagsForMessages = vi.fn()
const mockListDistinctTagsForChannel = vi.fn()
const mockGetChannel = vi.fn()
const mockGetMember = vi.fn()
const mockResolveChannelAccessContext = vi.fn()
const mockSoftDeleteMessageResult = vi.fn()
const mockSoftDeleteMessage = vi.fn()
const mockCreateMessage = vi.fn()
const mockGetMessageByAuthorAndNonce = vi.fn()
const mockListAttachmentsByMessageIds = vi.fn()
const mockDeleteMessageAttachmentsAndReturnKeys = vi.fn()
const mockListPagesByMessageIds = vi.fn()
const mockPageBindingStatement = vi.fn()
const mockIsChannelPrivate = vi.fn()
const mockGetServer = vi.fn()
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
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        getMember: (...args: unknown[]) => mockGetMember(...args),
        listMemberUserIds: vi.fn(async () => ["human_1"]),
      },
      communityMembersResolver: {
        ...actual.queries.communityMembersResolver,
        resolveChannelContentRecipientUserIds: vi.fn(async () => ["human_1"]),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        getChannel: (...args: unknown[]) => mockGetChannel(...args),
        resolveChannelAccessContext: (...args: unknown[]) =>
          mockResolveChannelAccessContext(...args),
        getChannelPermission: vi.fn(async () => null),
        getMessageSurfaceAccessContext: (...args: unknown[]) =>
          mockGetMessageSurfaceAccessContext(...args),
        getDirectChildThreadsByIds: vi.fn(async () => []),
        isChannelPrivate: (...args: unknown[]) => mockIsChannelPrivate(...args),
        listChannelMemberIds: vi.fn(async () => ["human_1"]),
        filterChannelVisibleUserIds: vi.fn(async (_db: unknown, _cid: unknown, ids: string[]) => new Set(ids)),
      },
      communityServer: {
        ...actual.queries.communityServer,
        getServer: (...args: unknown[]) => mockGetServer(...args),
      },
      productAnalytics: {
        ...actual.queries.productAnalytics,
        recordProductFunnelEventStatement: vi.fn(() => ({ kind: "funnel-stmt" })),
      },
      communityMessageDelete: {
        ...actual.queries.communityMessageDelete,
        softDeleteMessage: (...args: unknown[]) => mockSoftDeleteMessageResult(...args),
      },
      communityMessage: {
        ...actual.queries.communityMessage,
        createMessage: (...args: unknown[]) => mockCreateMessage(...args),
        getMessage: (...args: unknown[]) => mockGetMessage(...args),
        getMessageByAuthorAndNonce: (...args: unknown[]) => mockGetMessageByAuthorAndNonce(...args),
        getMessagesByIdsInScope: (...args: unknown[]) => mockGetMessagesByIdsInScope(...args),
        getFirstMessageResourcesByChannelIds: vi.fn(async () => []),
        softDeleteMessage: (...args: unknown[]) => mockSoftDeleteMessage(...args),
      },
      communityMessageTag: {
        ...actual.queries.communityMessageTag,
        listDistinctTagsForChannel: (...args: unknown[]) => mockListDistinctTagsForChannel(...args),
        listTagsForMessages: (...args: unknown[]) => mockListTagsForMessages(...args),
      },
      communityAttachment: {
        ...actual.queries.communityAttachment,
        listByMessageIds: (...args: unknown[]) => mockListAttachmentsByMessageIds(...args),
        deleteMessageAttachmentsAndReturnKeys: (...args: unknown[]) =>
          mockDeleteMessageAttachmentsAndReturnKeys(...args),
      },
      communityPage: {
        ...actual.queries.communityPage,
        listByMessageIds: (...args: unknown[]) => mockListPagesByMessageIds(...args),
        pageBindingStatement: (...args: unknown[]) => mockPageBindingStatement(...args),
      },
      communityThread: {
        ...actual.queries.communityThread,
        getThreadByParentMessageId: vi.fn(async () => null),
      },
    },
  }
})

import { app } from "../../app"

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
    mockGetSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth())
    mockGetUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
  })

  it("rejects bot on DELETE /api/community/messages/:id with 401 human session required", async () => {
    const res = await req.bot("DELETE", "/api/community/messages/msg_1")
    expect(res.status).toBe(401)
    await expect(res.json()).resolves.toEqual({ error: "human session required" })
  })

  it("soft-deletes human-authored message and schedules R2 media cleanup", async () => {
    mockGetMessage.mockResolvedValue({
      id: "msg_1",
      channelId: "ch_1",
      authorId: "human_1",
      seq: 3,
      content: "bye",
      type: "default",
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    mockGetMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    mockSoftDeleteMessageResult.mockResolvedValue({
      deleted: true,
      orphanedR2Keys: ["att/msg_1/file.png"],
      readStateRevisions: [],
      deletedThreadId: null,
    })

    const r2Delete = vi.fn(async () => undefined)
    const exec = makeExecutionCtx()
    const res = await req.human("DELETE", "/api/community/messages/msg_1", {
      env: makeEnv({ r2Delete }),
      execCtx: exec.ctx,
    })
    await exec.flush()
    expect(res.status).toBe(204)
    expect(mockSoftDeleteMessageResult).toHaveBeenCalledOnce()
    expect(r2Delete).toHaveBeenCalledWith(["att/msg_1/file.png"])
  })

  it("returns 204 without waiting on pending side-thread cascade broadcast while registering it in waitUntil", async () => {
    mockGetMessage.mockResolvedValue({
      id: "msg_root",
      channelId: "ch_1",
      authorId: "human_1",
      seq: 4,
      content: "root",
      type: "default",
      deletedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    mockGetMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    mockSoftDeleteMessageResult.mockResolvedValue({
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
    mockResolveChannelAccessContext.mockResolvedValue({
      channel: forum,
      anchor: forum,
      role: "member",
      isCreator: false,
      isPrivate: false,
      isChannelMember: true,
    })
    mockListDistinctTagsForChannel.mockResolvedValue(["bug"])

    const res = await req.human("GET", "/api/community/channels/forum_1/messages/tags")
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ tags: ["bug"] })
  })

  it("rejects unauthenticated bot Bearer request on human-only POST /api/community/messages/forward before JSON parse", async () => {
    const res = await req.bot("POST", "/api/community/messages/forward", {
      headers: {
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        "Content-Type": "application/json",
      },
      rawBody: "{malformed",
    })
    expect(res.status).toBe(401)
  })

  it("validates pure-read POST /api/community/messages/batch and /messages/tags/batch", async () => {
    const badBatch = await req.human("POST", "/api/community/messages/batch", { body: { ids: ["m1"] } })
    expect(badBatch.status).toBe(400)

    mockGetMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    mockGetMessagesByIdsInScope.mockResolvedValue([{ id: "m1" }])
    mockListTagsForMessages.mockResolvedValue({ m1: ["bug"] })

    const okTags = await req.human("POST", "/api/community/messages/tags/batch", {
      body: { channelId: "ch_1", messageIds: ["m1"] },
    })
    expect(okTags.status).toBe(200)
    await expect(okTags.json()).resolves.toEqual({ tags: { m1: ["bug"] } })
  })

  it("forwards attachments and live Alook Pages with excerpts, preserves nested excerpts on re-forward, caps bound pages, and maps page-binding conflicts to 400", async () => {
    const targetSurface = makeChannelSurfaceContext({
      channel: { ...makeChannelSurfaceContext().channel, id: "ch_2", name: "digest" },
    })
    mockGetMessageSurfaceAccessContext
      .mockResolvedValueOnce(makeChannelSurfaceContext())
      .mockResolvedValueOnce(targetSurface)
    mockIsChannelPrivate.mockResolvedValue(false)
    mockGetServer.mockResolvedValue({ id: "srv_1", name: "studio", discriminator: "0042" })
    mockGetMessageByAuthorAndNonce.mockResolvedValue(null)
    mockGetMessagesByIdsInScope.mockResolvedValue([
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
    mockListAttachmentsByMessageIds.mockResolvedValue([
      { id: "att_1", messageId: "m_doc", filename: "report.pdf", contentType: "application/pdf", size: 2048, piiFilters: null },
    ])
    mockListPagesByMessageIds.mockResolvedValue([
      { id: "pg_doc", messageId: "m_doc", type: "docs", title: "Spec" },
      { id: "pg_slides", messageId: "m_refwd", type: "slides", title: "Q4 Deck" },
    ])
    mockPageBindingStatement.mockImplementation((_db: unknown, data: { id: string; messageId: string; authorId: string }) => ({
      bound: data,
    }))
    mockCreateMessage.mockImplementation(async (_db: unknown, data: Record<string, unknown>) => {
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
    expect(mockCreateMessage).toHaveBeenCalledTimes(1)
    const createCall = mockCreateMessage.mock.calls[0]?.[1] as { attachmentIds?: string[]; embeds?: string }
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
      expect(mockPageBindingStatement).toHaveBeenCalledWith(expect.anything(), {
        id,
        messageId: expect.any(String),
        authorId: "human_1",
      })
    }

    mockGetMessageSurfaceAccessContext
      .mockResolvedValueOnce(makeChannelSurfaceContext())
      .mockResolvedValueOnce(targetSurface)
    mockCreateMessage.mockRejectedValueOnce(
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
})
