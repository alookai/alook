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
const mockUpdateChannel = vi.fn()
const mockGetChannel = vi.fn()
const mockIsChannelPrivate = vi.fn()
const mockResolveTargetForMember = vi.fn()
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
const mockAdvanceChannelDefaultNotif = vi.fn()

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db", select: vi.fn() })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db", select: vi.fn() })),
}))

vi.mock("../../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))

vi.mock("../../services/resolve-ref", async () => {
  const actual = await vi.importActual<typeof import("../../services/resolve-ref")>(
    "../../services/resolve-ref",
  )
  return {
    ...actual,
    resolveTargetForMember: (...args: unknown[]) => mockResolveTargetForMember(...args),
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
      communityWorkThread: {
        ...actual.queries.communityWorkThread,
        isActiveOwnerBot: vi.fn().mockResolvedValue(false),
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
        updateChannel: (...args: unknown[]) => mockUpdateChannel(...args),
        getChannel: (...args: unknown[]) => mockGetChannel(...args),
        isChannelPrivate: (...args: unknown[]) => mockIsChannelPrivate(...args),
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
      communityNotificationSetting: {
        ...actual.queries.communityNotificationSetting,
        advanceReadStateRevisionsForChannelDefaultNotificationChange: (...args: unknown[]) =>
          mockAdvanceChannelDefaultNotif(...args),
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
    mockIsChannelPrivate.mockResolvedValue(false)
    mockAdvanceChannelDefaultNotif.mockResolvedValue([])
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
    mockListParticipantsForChannels.mockResolvedValue([
      {
        channelId: "thr_1",
        userId: "human_1",
        userName: "Alice",
        userImage: null,
        userAvatarVersion: 0,
        discriminator: "0001",
        addedAt: "2026-01-01T00:00:00.000Z",
      },
    ])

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
      participants: [
        {
          channelId: "thr_1",
          userId: "human_1",
          userName: "Alice",
          userImage: null,
          userAvatarVersion: 0,
          discriminator: "0001",
          addedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    })
  })

  it("blocks direct message send, forward, and generic PATCH on work_thread channels and enforces owner-only access", async () => {
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    mockGetMessageSurfaceAccessContext.mockResolvedValueOnce({
      ...makeSurfaceContext(),
      hasAnchorAccess: false,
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

  it("allows bots to rename text and group_dm side threads with natural titles and broadcasts CHILD_CHANNEL_UPDATE", async () => {
    const wsFetch = vi.fn(async () => Response.json({ ok: true, sent: 1 }))
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_1" })
    mockResolveChannelAccessContext.mockResolvedValueOnce({
      channel: {
        id: "thr_1",
        serverId: "srv_1",
        name: "Initial excerpt",
        type: "thread",
        parentChannelId: "ch_text",
        parentMessageId: "msg_10",
        creatorId: "bot_1",
        archived: 0,
      },
      anchor: {
        id: "ch_text",
        serverId: "srv_1",
        name: "general",
        type: "text",
        categoryId: null,
        creatorId: "human_1",
        archived: 0,
      },
      role: "member",
      isCreator: false,
      isPrivate: false,
      isChannelMember: false,
      permission: "write",
    })
    mockUpdateChannel.mockResolvedValueOnce({
      id: "thr_1",
      serverId: "srv_1",
      name: "Auth timeout investigation",
      type: "thread",
      parentChannelId: "ch_text",
    })
    mockResolveChannelContentRecipientUserIds.mockResolvedValueOnce(["human_1", "bot_1"])

    const res = await app.request(
      "https://alook.ai/api/community/channels/resolve?ref=%2Fdemo%231234%2Fgeneral%2F%2310",
      {
        method: "PATCH",
        headers: {
          Authorization: "Bearer crk_bot_tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "  Auth timeout investigation  " }),
      },
      makeEnv(wsFetch),
    )
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      id: "thr_1",
      name: "Auth timeout investigation",
    })
    expect(mockUpdateChannel).toHaveBeenCalledWith(expect.anything(), "thr_1", {
      name: "Auth timeout investigation",
    })
    expect(wsFetch).toHaveBeenCalledTimes(1)

    // Group DM side thread
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_grp" })
    mockResolveChannelAccessContext.mockResolvedValueOnce({
      channel: {
        id: "thr_grp",
        serverId: null,
        name: "Old group thread",
        type: "thread",
        parentChannelId: "grp_12345678",
        parentMessageId: "msg_5",
        creatorId: "human_1",
        archived: 0,
      },
      anchor: {
        id: "grp_12345678",
        serverId: null,
        name: "Team chat",
        type: "group_dm",
        categoryId: null,
        creatorId: "human_1",
        archived: 0,
      },
      role: "member",
      isCreator: false,
      isPrivate: true,
      isChannelMember: true,
      permission: "write",
    })
    mockUpdateChannel.mockResolvedValueOnce({
      id: "thr_grp",
      serverId: null,
      name: "Release checklist",
      type: "thread",
      parentChannelId: "grp_12345678",
    })
    mockResolveChannelContentRecipientUserIds.mockResolvedValueOnce(["human_1", "bot_1"])

    const grpRes = await app.request(
      "https://alook.ai/api/community/channels/resolve?ref=%2F.group%2F12345678%2F%235",
      {
        method: "PATCH",
        headers: {
          Authorization: "Bearer crk_bot_tok",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Release checklist" }),
      },
      makeEnv(),
    )
    expect(grpRes.status).toBe(200)
    await expect(grpRes.json()).resolves.toMatchObject({ name: "Release checklist" })
  })

  it("rejects forum posts, non-threads, read-only bots, archived threads, and extra fields on PATCH /api/community/channels/:id", async () => {
    const botHeaders = {
      Authorization: "Bearer crk_bot_tok",
      "Content-Type": "application/json",
    }

    // Direct channel ID (not `resolve`) is rejected for bots
    const directIdRes = await app.request(
      "https://alook.ai/api/community/channels/thr_1",
      { method: "PATCH", headers: botHeaders, body: JSON.stringify({ name: "Topic" }) },
      makeEnv(),
    )
    expect(directIdRes.status).toBe(403)

    // Top-level channel, group root, DM, and message refs rejected before DB lookup
    for (const badRef of [
      "/demo#1234/general",
      "/.group/12345678",
      "/.dm/alice#0001",
      "/demo#1234/general/#10#2",
      "not-a-ref",
    ]) {
      const badRes = await app.request(
        `https://alook.ai/api/community/channels/resolve?ref=${encodeURIComponent(badRef)}`,
        { method: "PATCH", headers: botHeaders, body: JSON.stringify({ name: "Topic" }) },
        makeEnv(),
      )
      expect(badRes.status, badRef).toBe(400)
    }

    // Forum post rejected for bot
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "post_1" })
    mockResolveChannelAccessContext.mockResolvedValueOnce({
      channel: {
        id: "post_1",
        serverId: "srv_1",
        name: "Original post title",
        type: "thread",
        parentChannelId: "ch_forum",
        parentMessageId: "msg_1",
        archived: 0,
      },
      anchor: {
        id: "ch_forum",
        serverId: "srv_1",
        name: "ideas",
        type: "forum",
        archived: 0,
      },
      role: "member",
      isCreator: false,
      isPrivate: false,
      isChannelMember: false,
      permission: "write",
    })
    const forumBotRes = await app.request(
      "https://alook.ai/api/community/channels/resolve?ref=%2Fdemo%231234%2Fideas%2F%231",
      { method: "PATCH", headers: botHeaders, body: JSON.stringify({ name: "New title" }) },
      makeEnv(),
    )
    expect(forumBotRes.status).toBe(400)
    await expect(forumBotRes.json()).resolves.toMatchObject({ error: "forum posts cannot be renamed" })

    // Forum post rename also rejected for human admin
    mockResolveChannelAccessContext.mockResolvedValueOnce({
      channel: {
        id: "post_1",
        serverId: "srv_1",
        name: "Original post title",
        type: "thread",
        parentChannelId: "ch_forum",
        parentMessageId: "msg_1",
        archived: 0,
      },
      anchor: {
        id: "ch_forum",
        serverId: "srv_1",
        name: "ideas",
        type: "forum",
        archived: 0,
      },
      role: "admin",
      isCreator: false,
      isPrivate: false,
      isChannelMember: false,
      permission: "write",
    })
    const forumHumanRes = await app.request(
      "https://alook.ai/api/community/channels/post_1",
      { method: "PATCH", headers: humanHeaders({ "Content-Type": "application/json" }), body: JSON.stringify({ name: "New title" }) },
      makeEnv(),
    )
    expect(forumHumanRes.status).toBe(400)

    // Read-only bot rejected with 403
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_ro" })
    mockResolveChannelAccessContext.mockResolvedValueOnce({
      channel: { id: "thr_ro", serverId: "srv_1", name: "Thread", type: "thread", parentChannelId: "ch_text", archived: 0 },
      anchor: { id: "ch_text", serverId: "srv_1", name: "general", type: "text", archived: 0 },
      role: "member",
      isCreator: false,
      isPrivate: false,
      isChannelMember: false,
      permission: "read",
    })
    const readOnlyRes = await app.request(
      "https://alook.ai/api/community/channels/resolve?ref=%2Fdemo%231234%2Fgeneral%2F%232",
      { method: "PATCH", headers: botHeaders, body: JSON.stringify({ name: "Topic" }) },
      makeEnv(),
    )
    expect(readOnlyRes.status).toBe(403)

    // Archived thread rejected with 403
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_arch" })
    mockResolveChannelAccessContext.mockResolvedValueOnce({
      channel: { id: "thr_arch", serverId: "srv_1", name: "Thread", type: "thread", parentChannelId: "ch_text", archived: 1 },
      anchor: { id: "ch_text", serverId: "srv_1", name: "general", type: "text", archived: 0 },
      role: "member",
      isCreator: false,
      isPrivate: false,
      isChannelMember: false,
      permission: "write",
    })
    const archivedRes = await app.request(
      "https://alook.ai/api/community/channels/resolve?ref=%2Fdemo%231234%2Fgeneral%2F%233",
      { method: "PATCH", headers: botHeaders, body: JSON.stringify({ name: "Topic" }) },
      makeEnv(),
    )
    expect(archivedRes.status).toBe(403)

    // Extra body fields rejected for bots
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_1" })
    mockResolveChannelAccessContext.mockResolvedValueOnce({
      channel: { id: "thr_1", serverId: "srv_1", name: "Thread", type: "thread", parentChannelId: "ch_text", archived: 0 },
      anchor: { id: "ch_text", serverId: "srv_1", name: "general", type: "text", archived: 0 },
      role: "member",
      isCreator: false,
      isPrivate: false,
      isChannelMember: false,
      permission: "write",
    })
    const extraFieldRes = await app.request(
      "https://alook.ai/api/community/channels/resolve?ref=%2Fdemo%231234%2Fgeneral%2F%2310",
      { method: "PATCH", headers: botHeaders, body: JSON.stringify({ name: "Topic", topic: "sneak" }) },
      makeEnv(),
    )
    expect(extraFieldRes.status).toBe(403)

    // Top-level server channel rename by human admin still slugifies
    mockResolveChannelAccessContext.mockResolvedValueOnce({
      channel: { id: "ch_text", serverId: "srv_1", name: "general", type: "text", parentChannelId: null, archived: 0 },
      anchor: { id: "ch_text", serverId: "srv_1", name: "general", type: "text", parentChannelId: null, archived: 0 },
      role: "admin",
      isCreator: false,
      isPrivate: false,
      isChannelMember: false,
      permission: "write",
    })
    mockUpdateChannel.mockResolvedValueOnce({ id: "ch_text", serverId: "srv_1", name: "Release-Notes", type: "text" })
    mockListMemberUserIds.mockResolvedValueOnce(["human_1"])
    const topLevelHumanRes = await app.request(
      "https://alook.ai/api/community/channels/ch_text",
      { method: "PATCH", headers: humanHeaders({ "Content-Type": "application/json" }), body: JSON.stringify({ name: "Release Notes" }) },
      makeEnv(),
    )
    expect(topLevelHumanRes.status).toBe(200)
    expect(mockUpdateChannel).toHaveBeenCalledWith(expect.anything(), "ch_text", { name: "Release-Notes" })
  })

  it("PATCH /api/community/channels/:id validates, persists, advances read-state revisions, and broadcasts defaultNotificationLevel", async () => {
    const wsFetch = vi.fn(async () => Response.json({ ok: true, sent: 1 }))
    const topLevelCtx = (
      role: "admin" | "member" = "admin",
      defaultNotificationLevel: string | null = null,
      opts?: { isPrivate?: boolean; creatorId?: string | null; isCreator?: boolean; isChannelMember?: boolean },
    ) => ({
      channel: {
        id: "ch_text",
        serverId: "srv_1",
        name: "general",
        type: "text",
        parentChannelId: null,
        archived: 0,
        postingPolicy: "everyone",
        botDefaultPermission: "write",
        defaultNotificationLevel,
        creatorId: opts?.creatorId ?? null,
      },
      anchor: { id: "ch_text", serverId: "srv_1", name: "general", type: "text", parentChannelId: null, archived: 0 },
      role,
      isCreator: opts?.isCreator ?? false,
      isPrivate: opts?.isPrivate ?? false,
      isChannelMember: opts?.isChannelMember ?? false,
      permission: "write",
    })

    // 1. Admin sets defaultNotificationLevel -> 200, updates channel, advances revisions, broadcasts READ_STATE_ADVANCED + CHANNEL_UPDATE
    mockResolveChannelAccessContext.mockResolvedValueOnce(topLevelCtx("admin", null))
    mockUpdateChannel.mockResolvedValueOnce({
      id: "ch_text",
      serverId: "srv_1",
      name: "general",
      type: "text",
      defaultNotificationLevel: "mentions",
    })
    mockAdvanceChannelDefaultNotif.mockResolvedValueOnce([{ userId: "human_2", revision: 9 }])
    mockListMemberUserIds.mockResolvedValueOnce(["human_1", "human_2"])

    const setRes = await app.request(
      "https://alook.ai/api/community/channels/ch_text",
      {
        method: "PATCH",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ defaultNotificationLevel: "mentions" }),
      },
      makeEnv(wsFetch),
    )
    expect(setRes.status).toBe(200)
    expect(mockUpdateChannel).toHaveBeenCalledWith(expect.anything(), "ch_text", {
      defaultNotificationLevel: "mentions",
    })
    expect(mockAdvanceChannelDefaultNotif).toHaveBeenCalledWith(expect.anything(), "srv_1", "ch_text", {
      isPrivate: false,
      creatorId: null,
    })
    expect(wsFetch).toHaveBeenCalled()

    // 1b. Private channel passes isPrivate + creatorId so read-state advance stays scoped to private audience
    mockAdvanceChannelDefaultNotif.mockClear()
    mockResolveChannelAccessContext.mockResolvedValueOnce(
      topLevelCtx("admin", null, { isPrivate: true, creatorId: "creator_1", isChannelMember: true }),
    )
    mockUpdateChannel.mockResolvedValueOnce({
      id: "ch_text",
      serverId: "srv_1",
      name: "general",
      type: "text",
      defaultNotificationLevel: "nothing",
    })
    mockAdvanceChannelDefaultNotif.mockResolvedValueOnce([{ userId: "creator_1", revision: 10 }])
    const privRes = await app.request(
      "https://alook.ai/api/community/channels/ch_text",
      {
        method: "PATCH",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ defaultNotificationLevel: "nothing" }),
      },
      makeEnv(wsFetch),
    )
    expect(privRes.status).toBe(200)
    expect(mockAdvanceChannelDefaultNotif).toHaveBeenCalledWith(expect.anything(), "srv_1", "ch_text", {
      isPrivate: true,
      creatorId: "creator_1",
    })

    // 2. Admin clears back to null (inherit server default) -> 200
    mockResolveChannelAccessContext.mockResolvedValueOnce(topLevelCtx("admin", "mentions"))
    mockUpdateChannel.mockResolvedValueOnce({
      id: "ch_text",
      serverId: "srv_1",
      name: "general",
      type: "text",
      defaultNotificationLevel: null,
    })
    mockAdvanceChannelDefaultNotif.mockResolvedValueOnce([])
    mockListMemberUserIds.mockResolvedValueOnce(["human_1"])

    const clearRes = await app.request(
      "https://alook.ai/api/community/channels/ch_text",
      {
        method: "PATCH",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ defaultNotificationLevel: null }),
      },
      makeEnv(wsFetch),
    )
    expect(clearRes.status).toBe(200)
    expect(mockUpdateChannel).toHaveBeenLastCalledWith(expect.anything(), "ch_text", {
      defaultNotificationLevel: null,
    })

    // 3. No-op update (null -> null) does NOT advance read-state revisions
    mockAdvanceChannelDefaultNotif.mockClear()
    mockResolveChannelAccessContext.mockResolvedValueOnce(topLevelCtx("admin", null))
    mockUpdateChannel.mockResolvedValueOnce({
      id: "ch_text",
      serverId: "srv_1",
      name: "general",
      type: "text",
      defaultNotificationLevel: null,
    })
    mockListMemberUserIds.mockResolvedValueOnce(["human_1"])
    const noopRes = await app.request(
      "https://alook.ai/api/community/channels/ch_text",
      {
        method: "PATCH",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ defaultNotificationLevel: null }),
      },
      makeEnv(wsFetch),
    )
    expect(noopRes.status).toBe(200)
    expect(mockAdvanceChannelDefaultNotif).not.toHaveBeenCalled()

    // 4. Non-admin member -> 403
    mockResolveChannelAccessContext.mockResolvedValueOnce(topLevelCtx("member", null))
    const forbiddenRes = await app.request(
      "https://alook.ai/api/community/channels/ch_text",
      {
        method: "PATCH",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ defaultNotificationLevel: "nothing" }),
      },
      makeEnv(wsFetch),
    )
    expect(forbiddenRes.status).toBe(403)

    // 5. Invalid level -> 400
    mockResolveChannelAccessContext.mockResolvedValueOnce(topLevelCtx("admin", null))
    const badValueRes = await app.request(
      "https://alook.ai/api/community/channels/ch_text",
      {
        method: "PATCH",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ defaultNotificationLevel: "default" }),
      },
      makeEnv(wsFetch),
    )
    expect(badValueRes.status).toBe(400)

    // 6. Thread / group_dm / dm / work_thread -> 400
    for (const unsupported of [
      { id: "thr_1", serverId: "srv_1", name: "Thread", type: "thread", parentChannelId: "ch_text", archived: 0 },
      { id: "grp_1", serverId: null, name: "Group", type: "group_dm", parentChannelId: null, archived: 0 },
      { id: "dm_1", serverId: null, name: null, type: "dm", parentChannelId: null, archived: 0 },
      { id: "wt_1", serverId: null, name: "Work", type: "work_thread", parentChannelId: null, archived: 0 },
    ]) {
      mockResolveChannelAccessContext.mockResolvedValueOnce({
        channel: unsupported,
        anchor: unsupported,
        role: "admin",
        isCreator: true,
        isPrivate: false,
        isChannelMember: true,
        permission: "write",
      })
      const unsupportedRes = await app.request(
        `https://alook.ai/api/community/channels/${unsupported.id}`,
        {
          method: "PATCH",
          headers: humanHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ defaultNotificationLevel: "mentions" }),
        },
        makeEnv(wsFetch),
      )
      expect(unsupportedRes.status).toBe(400)
    }
  })

  it("POST /api/community/channels accepts optional defaultNotificationLevel for admins and rejects invalid/non-admin values", async () => {
    mockGetServer.mockResolvedValue({
      id: "srv_1",
      name: "Lab",
      ownerId: "human_1",
      policy: {},
    })

    // Admin creating with defaultNotificationLevel: "mentions" -> 201
    mockGetMember.mockResolvedValueOnce({ userId: "human_1", role: "admin", serverId: "srv_1" })
    mockCreateChannel.mockResolvedValueOnce({
      id: "ch_alerts",
      serverId: "srv_1",
      name: "alerts",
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
      defaultNotificationLevel: "mentions",
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    mockListMemberUserIds.mockResolvedValueOnce(["human_1"])

    const okRes = await app.request(
      "https://alook.ai/api/community/channels",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          type: "text",
          serverId: "srv_1",
          name: "alerts",
          defaultNotificationLevel: "mentions",
        }),
      },
      makeEnv(),
    )
    expect(okRes.status).toBe(201)
    expect(mockCreateChannel).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ defaultNotificationLevel: "mentions" }),
    )
    const okBody = (await okRes.json()) as { channel: { defaultNotificationLevel?: string | null } }
    expect(okBody.channel.defaultNotificationLevel).toBe("mentions")

    // Non-admin member setting non-null defaultNotificationLevel -> 403
    mockGetMember.mockResolvedValueOnce({ userId: "human_1", role: "member", serverId: "srv_1" })
    const memberRes = await app.request(
      "https://alook.ai/api/community/channels",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          type: "text",
          serverId: "srv_1",
          name: "alerts-2",
          defaultNotificationLevel: "nothing",
        }),
      },
      makeEnv(),
    )
    expect(memberRes.status).toBe(403)

    // Invalid defaultNotificationLevel -> 400
    mockGetMember.mockResolvedValueOnce({ userId: "human_1", role: "admin", serverId: "srv_1" })
    const invalidRes = await app.request(
      "https://alook.ai/api/community/channels",
      {
        method: "POST",
        headers: humanHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          type: "text",
          serverId: "srv_1",
          name: "alerts-3",
          defaultNotificationLevel: "bogus",
        }),
      },
      makeEnv(),
    )
    expect(invalidRes.status).toBe(400)
  })
})
