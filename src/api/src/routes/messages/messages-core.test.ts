import { createHmac } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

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
const mockDeleteMessageAttachmentsAndReturnKeys = vi.fn()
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
        listChannelMemberIds: vi.fn(async () => ["human_1"]),
        filterChannelVisibleUserIds: vi.fn(async (_db: unknown, _cid: unknown, ids: string[]) => new Set(ids)),
      },
      communityMessageDelete: {
        ...actual.queries.communityMessageDelete,
        softDeleteMessage: (...args: unknown[]) => mockSoftDeleteMessageResult(...args),
      },
      communityMessage: {
        ...actual.queries.communityMessage,
        getMessage: (...args: unknown[]) => mockGetMessage(...args),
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
        deleteMessageAttachmentsAndReturnKeys: (...args: unknown[]) =>
          mockDeleteMessageAttachmentsAndReturnKeys(...args),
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

function makeCookie(token = "tok_msg"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function humanHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    Cookie: makeCookie(),
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    ...extra,
  }
}

function makeSurfaceContext(overrides: Record<string, unknown> = {}) {
  return {
    channel: {
      id: "ch_1",
      serverId: "srv_1",
      name: "general",
      type: "text",
      topic: "",
      position: 0,
      categoryId: null,
      creatorId: "human_1",
      parentChannelId: null,
      parentMessageId: null,
      archived: false,
      lastMessageAt: null,
      messageCount: 0,
      botDefaultPermission: "write",
      postingPolicy: "everyone",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    hasAnchorAccess: true,
    anchorCategoryPrivate: false,
    parentExists: false,
    parentServerId: null,
    parentCreatorId: null,
    parentPostingPolicy: null,
    parentBotDefaultPermission: null,
    serverMemberId: "human_1",
    serverMemberRole: "member",
    isBot: false,
    permissionOverride: null,
    isAllowedPoster: false,
    dmOtherUserId: null,
    dmBlocked: false,
    dmAreFriends: false,
    ...overrides,
  }
}

function makeEnv(r2Delete = vi.fn(async () => undefined)): ApiEnv {
  return {
    DB: {} as D1Database,
    COMMUNITY_MEDIA: { delete: r2Delete } as unknown as R2Bucket,
    WS_DO_WORKER: { fetch: vi.fn(async () => Response.json({ ok: true, sent: 1 })) } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
}

describe("community/messages core, channel messages, batch, and forward routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "human_1",
      email: "human@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "owner_1",
      machineId: "m_1",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: true },
    })
    mockGetUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
  })

  it("rejects bot on DELETE /api/community/messages/:id with 401 human session required", async () => {
    const res = await app.request(
      "https://alook.ai/api/community/messages/msg_1",
      {
        method: "DELETE",
        headers: { Authorization: "Bearer crk_bot_tok" },
      },
      makeEnv(),
    )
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
    mockGetMessageSurfaceAccessContext.mockResolvedValue(makeSurfaceContext())
    mockSoftDeleteMessageResult.mockResolvedValue({
      deleted: true,
      orphanedR2Keys: ["att/msg_1/file.png"],
      readStateRevisions: [],
      deletedThreadId: null,
    })

    const r2Delete = vi.fn(async () => undefined)
    const waitUntilPromises: Array<Promise<unknown>> = []
    const res = await app.request(
      "https://alook.ai/api/community/messages/msg_1",
      {
        method: "DELETE",
        headers: humanHeaders(),
      },
      makeEnv(r2Delete),
      {
        waitUntil: (p: Promise<unknown>) => {
          waitUntilPromises.push(p)
        },
        passThroughOnException: () => undefined,
      } as unknown as ExecutionContext,
    )
    await Promise.all(waitUntilPromises)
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
    mockGetMessageSurfaceAccessContext.mockResolvedValue(makeSurfaceContext())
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
      (input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
          const body = typeof init?.body === "string" ? init.body : ""
          broadcastPayloads.push({ url, body })
          releaseBroadcasts.push(() => resolve(Response.json({ ok: true, sent: 1 })))
        }),
    )
    const waitUntilPromises: Array<Promise<unknown>> = []
    const env = {
      ...makeEnv(),
      WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher,
    } as ApiEnv

    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const settled = await Promise.race([
        Promise.resolve(
          app.request(
            "https://alook.ai/api/community/messages/msg_root",
            {
              method: "DELETE",
              headers: humanHeaders(),
            },
            env,
            {
              waitUntil: (p: Promise<unknown>) => {
                waitUntilPromises.push(p)
              },
              passThroughOnException: () => undefined,
            } as unknown as ExecutionContext,
          ),
        ).then((res) => ({ kind: "response" as const, res })),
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

    const humanRes = await app.request(
      "https://alook.ai/api/community/channels/ch_1/messages",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ content: "hi" }),
      },
      makeEnv(),
    )
    expect(humanRes.status).toBe(201)
    expect(mockHandleHumanSend).toHaveBeenCalledOnce()

    const botRes = await app.request(
      "https://alook.ai/api/community/channels/resolve/messages",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer crk_bot_tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ channel: "/srv#0001/general", content: { text: "hello" } }),
      },
      makeEnv(),
    )
    expect(botRes.status).toBe(200)
    expect(mockHandleBotSend).toHaveBeenCalledOnce()
  })

  it("serves GET /api/community/channels/:id/messages/tags for forum channels", async () => {
    mockResolveChannelAccessContext.mockResolvedValue({
      channel: {
        id: "forum_1",
        serverId: "srv_1",
        name: "ideas",
        type: "forum",
        categoryId: null,
        creatorId: "human_1",
        parentChannelId: null,
        parentMessageId: null,
        botDefaultPermission: "write",
        postingPolicy: "everyone",
      },
      anchor: {
        id: "forum_1",
        serverId: "srv_1",
        name: "ideas",
        type: "forum",
        categoryId: null,
        creatorId: "human_1",
        parentChannelId: null,
        parentMessageId: null,
        botDefaultPermission: "write",
        postingPolicy: "everyone",
      },
      role: "member",
      isCreator: false,
      isPrivate: false,
      isChannelMember: true,
    })
    mockListDistinctTagsForChannel.mockResolvedValue(["bug"])

    const res = await app.request(
      "https://alook.ai/api/community/channels/forum_1/messages/tags",
      { headers: humanHeaders() },
      makeEnv(),
    )
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ tags: ["bug"] })
  })

  it("rejects unauthenticated bot Bearer request on human-only POST /api/community/messages/forward before JSON parse", async () => {
    const res = await app.request(
      "https://alook.ai/api/community/messages/forward",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer crk_bot_tok",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: "{malformed",
      },
      makeEnv(),
    )
    expect(res.status).toBe(401)
  })

  it("validates pure-read POST /api/community/messages/batch and /messages/tags/batch", async () => {
    const badBatch = await app.request(
      "https://alook.ai/api/community/messages/batch",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ ids: ["m1"] }),
      },
      makeEnv(),
    )
    expect(badBatch.status).toBe(400)

    mockGetMessageSurfaceAccessContext.mockResolvedValue(makeSurfaceContext())
    mockGetMessagesByIdsInScope.mockResolvedValue([{ id: "m1" }])
    mockListTagsForMessages.mockResolvedValue({ m1: ["bug"] })

    const okTags = await app.request(
      "https://alook.ai/api/community/messages/tags/batch",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ channelId: "ch_1", messageIds: ["m1"] }),
      },
      makeEnv(),
    )
    expect(okTags.status).toBe(200)
    await expect(okTags.json()).resolves.toEqual({ tags: { m1: ["bug"] } })
  })
})
