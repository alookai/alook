import { createHmac } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockGetMember = vi.fn()
const mockGetServer = vi.fn()
const mockListMemberUserIds = vi.fn()
const mockListMemberUserIdsPage = vi.fn()
const mockGetServerPresenceRoster = vi.fn()
const mockResolveChannelAccessContext = vi.fn()
const mockGetDMPeer = vi.fn()
const mockIsBlocked = vi.fn()
const mockResolveChannelContentRecipientUserIds = vi.fn()
const mockCreateChannel = vi.fn()
const mockGetChannel = vi.fn()
const mockGetMessageSurfaceAccessContext = vi.fn()
const mockGetDirectChildThreadsByIds = vi.fn()
const mockGetMessage = vi.fn()
const mockUpsertReadState = vi.fn()
const mockGetReadStateRevision = vi.fn()
const mockListParticipantsForChannels = vi.fn()
const mockClaimIdempotencyKey = vi.fn()
const mockCompleteIdempotencyKey = vi.fn()
const mockCountServerChannels = vi.fn()
const mockCheckRateLimit = vi.fn()

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db", select: vi.fn() })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db", select: vi.fn() })),
}))

vi.mock("../../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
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
      communityServer: {
        ...actual.queries.communityServer,
        getServer: (...args: unknown[]) => mockGetServer(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        getMember: (...args: unknown[]) => mockGetMember(...args),
        listMemberUserIds: (...args: unknown[]) => mockListMemberUserIds(...args),
        listMemberUserIdsPage: (...args: unknown[]) => mockListMemberUserIdsPage(...args),
      },
      communityMembersResolver: {
        ...actual.queries.communityMembersResolver,
        getServerPresenceRoster: (...args: unknown[]) => mockGetServerPresenceRoster(...args),
        resolveChannelContentRecipientUserIds: (...args: unknown[]) =>
          mockResolveChannelContentRecipientUserIds(...args),
      },
      communityDm: {
        ...actual.queries.communityDm,
        getDMPeer: (...args: unknown[]) => mockGetDMPeer(...args),
      },
      communityFriendship: {
        ...actual.queries.communityFriendship,
        isBlocked: (...args: unknown[]) => mockIsBlocked(...args),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        createChannel: (...args: unknown[]) => mockCreateChannel(...args),
        getChannel: (...args: unknown[]) => mockGetChannel(...args),
        resolveChannelAccessContext: (...args: unknown[]) =>
          mockResolveChannelAccessContext(...args),
        countServerChannels: (...args: unknown[]) => mockCountServerChannels(...args),
        getMessageSurfaceAccessContext: (...args: unknown[]) =>
          mockGetMessageSurfaceAccessContext(...args),
        getDirectChildThreadsByIds: (...args: unknown[]) => mockGetDirectChildThreadsByIds(...args),
        listChannelMemberIds: vi.fn(async () => []),
        filterChannelVisibleUserIds: vi.fn(async (_db: unknown, _cid: unknown, ids: string[]) => new Set(ids)),
      },
      communityMessage: {
        ...actual.queries.communityMessage,
        getMessage: (...args: unknown[]) => mockGetMessage(...args),
        getIssuedSeq: vi.fn(async () => 0),
        getMessageByAuthorAndNonce: vi.fn(async () => null),
      },
      communityReadState: {
        ...actual.queries.communityReadState,
        upsertReadState: (...args: unknown[]) => mockUpsertReadState(...args),
        getReadStateRevision: (...args: unknown[]) => mockGetReadStateRevision(...args),
      },
      communityThread: {
        ...actual.queries.communityThread,
        listParticipantsForChannels: (...args: unknown[]) =>
          mockListParticipantsForChannels(...args),
      },
      reliability: {
        ...actual.queries.reliability,
        claimIdempotencyKey: (...args: unknown[]) => mockClaimIdempotencyKey(...args),
        completeIdempotencyKey: (...args: unknown[]) => mockCompleteIdempotencyKey(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "channels-core-test-secret"

function makeCookie(token = "tok_ch_core"): string {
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

function makeEnv(wsFetch?: ReturnType<typeof vi.fn>): ApiEnv {
  return {
    DB: {} as D1Database,
    COMMUNITY_MEDIA: { delete: vi.fn(async () => undefined) } as unknown as R2Bucket,
    WS_DO_WORKER: {
      fetch: wsFetch ?? vi.fn(async (req: string | Request) => {
        const url = new URL(typeof req === "string" ? req : req.url)
        if (url.pathname === "/presence/server") {
          return Response.json({ online: ["human_1", "human_2"] })
        }
        if (url.pathname === "/presence/users") {
          return Response.json({ online: ["human_1"], offline: ["human_2"] })
        }
        return Response.json({ ok: true, sent: 1 })
      }),
    } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
}

describe("community/channels core & presence routes", () => {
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
    mockClaimIdempotencyKey.mockResolvedValue({ state: "claimed" })
    mockCompleteIdempotencyKey.mockResolvedValue(undefined)
    mockCountServerChannels.mockResolvedValue(1)
  })

  it("rejects bot on POST /api/community/channels with 403 before JSON parsing", async () => {
    const res = await app.request(
      "https://alook.ai/api/community/channels",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer crk_bot_tok",
          "Content-Type": "application/json",
        },
        body: "{not-valid-json",
      },
      makeEnv(),
    )
    expect(res.status).toBe(403)
  })

  it("creates a server channel on POST /api/community/channels with 201", async () => {
    mockGetServer.mockResolvedValue({
      id: "srv_1",
      name: "Lab",
      ownerId: "human_1",
      policy: {},
    })
    mockGetMember.mockResolvedValue({ userId: "human_1", role: "owner", serverId: "srv_1" })
    mockCreateChannel.mockResolvedValue({
      id: "ch_new",
      serverId: "srv_1",
      name: "announcements",
      type: "text",
      topic: "",
      position: 1,
      categoryId: null,
      parentChannelId: null,
      parentMessageId: null,
      creatorId: "human_1",
      archived: false,
      lastMessageAt: null,
      messageCount: 0,
      botDefaultPermission: "write",
      postingPolicy: "everyone",
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    mockListMemberUserIds.mockResolvedValue(["human_1"])

    const res = await app.request(
      "https://alook.ai/api/community/channels",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ type: "text", serverId: "srv_1", name: "Announcements" }),
      },
      makeEnv(),
    )
    expect(res.status).toBe(201)
    const body = (await res.json()) as { channel: { id: string; name: string } }
    expect(body.channel.id).toBe("ch_new")
  })

  it("enforces 404 before 400 invalid body on PUT /api/community/channels/:id/read", async () => {
    mockGetMessageSurfaceAccessContext.mockResolvedValue(null)
    mockGetMessage.mockResolvedValue(null)

    const notFoundRes = await app.request(
      "https://alook.ai/api/community/channels/ch_missing/read",
      {
        method: "PUT",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ wrongField: 123 }),
      },
      makeEnv(),
    )
    expect(notFoundRes.status).toBe(404)

    mockGetMessageSurfaceAccessContext.mockResolvedValue(makeSurfaceContext())
    const invalidBodyRes = await app.request(
      "https://alook.ai/api/community/channels/ch_1/read",
      {
        method: "PUT",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ extra: true }),
      },
      makeEnv(),
    )
    expect(invalidBodyRes.status).toBe(400)

    mockGetMessage.mockResolvedValue(null)
    const missingMsgRes = await app.request(
      "https://alook.ai/api/community/channels/ch_1/read",
      {
        method: "PUT",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ lastReadMessageId: "msg_missing" }),
      },
      makeEnv(),
    )
    expect(missingMsgRes.status).toBe(404)

    // work_thread non-owner gets opaque 404 before body validation
    mockGetMessageSurfaceAccessContext.mockResolvedValueOnce({
      ...makeSurfaceContext(),
      channel: {
        ...makeSurfaceContext().channel,
        id: "wt_1",
        serverId: null,
        type: "work_thread",
        creatorId: "other_owner",
      },
    })
    const nonOwnerWorkRead = await app.request(
      "https://alook.ai/api/community/channels/wt_1/read",
      {
        method: "PUT",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ lastReadMessageId: "msg_wt_1" }),
      },
      makeEnv(),
    )
    expect(nonOwnerWorkRead.status).toBe(404)

    // work_thread owner passes access check (reaches message lookup / 404 when message missing, not blocked by owner check)
    mockGetMessageSurfaceAccessContext.mockResolvedValueOnce({
      ...makeSurfaceContext(),
      channel: {
        ...makeSurfaceContext().channel,
        id: "wt_1",
        serverId: null,
        type: "work_thread",
        creatorId: "human_1",
      },
    })
    mockGetMessage.mockResolvedValueOnce(null)
    const ownerWorkReadMissingMsg = await app.request(
      "https://alook.ai/api/community/channels/wt_1/read",
      {
        method: "PUT",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ lastReadMessageId: "msg_missing_wt" }),
      },
      makeEnv(),
    )
    expect(ownerWorkReadMissingMsg.status).toBe(404)
    await expect(ownerWorkReadMissingMsg.json()).resolves.toMatchObject({
      error: { message: "message not found" },
    })
  })

  it("serves GET /api/community/servers/:id/presence via single-DO /presence/server and returns 503 with Retry-After on D1 failure", async () => {
    const wsFetch = vi.fn(async (req: string | Request, init?: RequestInit) => {
      const url = new URL(typeof req === "string" ? req : req.url)
      expect(url.pathname).toBe("/presence/server")
      const rawBody = typeof req === "string" ? String(init?.body ?? "") : await req.text()
      expect(JSON.parse(rawBody)).toEqual({ serverId: "srv_1" })
      return Response.json({ onlineUserIds: ["human_1"] })
    })
    mockGetServerPresenceRoster.mockResolvedValue({
      humanUserIds: ["human_1", "human_2"],
      onlineBotUserIds: ["bot_online"],
      offlineBotUserIds: ["bot_offline"],
      truncated: false,
    })

    const okRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/presence",
      { headers: humanHeaders() },
      makeEnv(wsFetch),
    )
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toMatchObject({
      online: ["bot_online", "human_1"],
      offline: ["bot_offline", "human_2"],
      truncated: false,
    })

    mockGetServerPresenceRoster.mockRejectedValueOnce(new Error("D1_OVERLOADED"))
    const errRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/presence",
      { headers: humanHeaders() },
      makeEnv(wsFetch),
    )
    expect(errRes.status).toBe(503)
    expect(errRes.headers.get("Retry-After")).toBe("1")
  })

  it("serves GET /api/community/channels/:id/presence and blocks DM presence when blocked", async () => {
    mockResolveChannelAccessContext.mockResolvedValue({
      channel: { id: "dm_1", serverId: null, name: null, type: "dm" },
      anchor: { id: "dm_1", serverId: null, name: null, type: "dm" },
      role: "member",
      isCreator: false,
      isPrivate: true,
      isChannelMember: true,
    })
    mockGetDMPeer.mockResolvedValue({ otherUserId: "human_2" })
    mockIsBlocked.mockResolvedValue(true)

    const blockedRes = await app.request(
      "https://alook.ai/api/community/channels/dm_1/presence",
      { headers: humanHeaders() },
      makeEnv(),
    )
    expect(blockedRes.status).toBe(403)

    mockResolveChannelAccessContext.mockResolvedValue({
      channel: { id: "ch_1", serverId: "srv_1", name: "general", type: "text" },
      anchor: { id: "ch_1", serverId: "srv_1", name: "general", type: "text" },
      role: "member",
      isCreator: false,
      isPrivate: false,
      isChannelMember: true,
    })
    mockResolveChannelContentRecipientUserIds.mockResolvedValue(["human_1", "human_2"])

    const okRes = await app.request(
      "https://alook.ai/api/community/channels/ch_1/presence",
      { headers: humanHeaders() },
      makeEnv(),
    )
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toMatchObject({ online: ["human_1"], offline: ["human_2"] })
  })

  it("serves POST /api/community/channels/participants/batch as a pure read and validates payload", async () => {
    const badRes = await app.request(
      "https://alook.ai/api/community/channels/participants/batch",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ channelIds: ["thr_1"] }),
      },
      makeEnv(),
    )
    expect(badRes.status).toBe(400)

    mockGetMessageSurfaceAccessContext.mockResolvedValue(makeSurfaceContext())
    mockGetDirectChildThreadsByIds.mockResolvedValue([{ id: "thr_1", parentChannelId: "ch_1" }])
    mockListParticipantsForChannels.mockResolvedValue({
      thr_1: [{ userId: "human_1", name: "Alice" }],
    })

    const okRes = await app.request(
      "https://alook.ai/api/community/channels/participants/batch",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ parentChannelId: "ch_1", channelIds: ["thr_1"] }),
      },
      makeEnv(),
    )
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toEqual({
      participants: { thr_1: [{ userId: "human_1", name: "Alice" }] },
    })
  })

  it("blocks direct message send, forward, and generic PATCH on work_thread channels and enforces owner-only access", async () => {
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    mockGetMessageSurfaceAccessContext.mockResolvedValueOnce({
      ...makeSurfaceContext(),
      channel: {
        ...makeSurfaceContext().channel,
        id: "wt_1",
        serverId: null,
        type: "work_thread",
        creatorId: "other_user",
      },
    })
    const nonOwnerSend = await app.request(
      "https://alook.ai/api/community/channels/wt_1/messages",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ content: "sneak" }),
      },
      makeEnv(),
    )
    expect(nonOwnerSend.status).toBe(404)

    mockGetMessageSurfaceAccessContext.mockResolvedValueOnce({
      ...makeSurfaceContext(),
      channel: {
        ...makeSurfaceContext().channel,
        id: "wt_1",
        serverId: null,
        type: "work_thread",
        creatorId: "human_1",
      },
    })
    const directSend = await app.request(
      "https://alook.ai/api/community/channels/wt_1/messages",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ content: "hello" }),
      },
      makeEnv(),
    )
    expect(directSend.status).toBe(400)
    await expect(directSend.json()).resolves.toMatchObject({
      error: { message: "use /api/work/threads/[id]/send for work threads" },
    })

    mockGetMessageSurfaceAccessContext.mockResolvedValueOnce(makeSurfaceContext())
    const reservedNonce = await app.request(
      "https://alook.ai/api/community/channels/ch_1/messages",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ content: "hello", nonce: "srv:fake" }),
      },
      makeEnv(),
    )
    expect(reservedNonce.status).toBe(400)
    await expect(reservedNonce.json()).resolves.toMatchObject({
      error: { message: "invalid clientNonce" },
    })

    mockResolveChannelAccessContext.mockResolvedValueOnce({
      channel: {
        id: "wt_1",
        serverId: null,
        name: "My thread",
        type: "work_thread",
        creatorId: "human_1",
        parentChannelId: null,
      },
      anchor: {
        id: "wt_1",
        serverId: null,
        name: "My thread",
        type: "work_thread",
        creatorId: "human_1",
        categoryId: null,
      },
      role: "owner",
      isCreator: true,
      isPrivate: true,
      isChannelMember: true,
    })
    const patchWorkThread = await app.request(
      "https://alook.ai/api/community/channels/wt_1",
      {
        method: "PATCH",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ name: "Renamed" }),
      },
      makeEnv(),
    )
    expect(patchWorkThread.status).toBe(400)
    await expect(patchWorkThread.json()).resolves.toMatchObject({
      error: { message: "use /api/work/threads/[id] to update a work thread" },
    })

    mockGetMessageSurfaceAccessContext
      .mockResolvedValueOnce(makeSurfaceContext())
      .mockResolvedValueOnce({
        ...makeSurfaceContext(),
        channel: {
          ...makeSurfaceContext().channel,
          id: "wt_1",
          serverId: null,
          type: "work_thread",
          creatorId: "human_1",
        },
      })
    const forwardToWork = await app.request(
      "https://alook.ai/api/community/messages/forward",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          sourceChannelId: "ch_1",
          targetChannelId: "wt_1",
          messageIds: ["msg_1"],
        }),
      },
      makeEnv(),
    )
    expect(forwardToWork.status).toBe(400)
    await expect(forwardToWork.json()).resolves.toMatchObject({
      error: {
        message:
          "cannot forward directly into a forum or work thread; choose a channel, thread, or direct message",
      },
    })
  })
})
