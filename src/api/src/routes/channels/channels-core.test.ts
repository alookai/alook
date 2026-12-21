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
const mockGetThreadChannelByParentMessage = vi.fn()
const mockListFollowingBotsForParentMessage = vi.fn()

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
        getThreadChannelByParentMessage: (...args: unknown[]) =>
          mockGetThreadChannelByParentMessage(...args),
        canUserWriteChannel: vi.fn(async () => true),
        listChannelMemberIds: vi.fn(async () => []),
        filterChannelVisibleUserIds: vi.fn(async (_db: unknown, _cid: unknown, ids: string[]) => new Set(ids)),
      },
      communityBotFollow: {
        ...actual.queries.communityBotFollow,
        listFollowingBotsForParentMessage: (...args: unknown[]) =>
          mockListFollowingBotsForParentMessage(...args),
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

function makeEnv(wsFetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
  return makeApiEnv(SECRET, {
    wsFetch:
      wsFetch ??
      vi.fn(async (req: string | URL | Request) => {
        const url = new URL(typeof req === "string" ? req : req instanceof URL ? req.href : req.url)
        if (url.pathname === "/presence/server") return Response.json({ online: ["human_1", "human_2"] })
        if (url.pathname === "/presence/users") return Response.json({ online: ["human_1"], offline: ["human_2"] })
        return Response.json({ ok: true, sent: 1 })
      }),
  })
}

const req = createRouteRequester(app, SECRET, { token: "tok_ch_core", makeEnv: () => makeEnv() })

function makeWorkThreadSurface(creatorId: string, extra: Record<string, unknown> = {}) {
  return makeChannelSurfaceContext({
    ...extra,
    channel: { ...makeChannelSurfaceContext().channel, id: "wt_1", serverId: null, type: "work_thread", creatorId },
  })
}

function makeAccessCtx(
  channel: Record<string, unknown>,
  anchor: Record<string, unknown> = channel,
  extra: Record<string, unknown> = {},
) {
  return {
    channel,
    anchor,
    role: "member",
    isCreator: false,
    isPrivate: false,
    isChannelMember: false,
    permission: "write",
    ...extra,
  }
}

describe("community/channels core & presence routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth())
    mockGetUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    mockClaimIdempotencyKey.mockResolvedValue({ state: "claimed" })
    mockCompleteIdempotencyKey.mockResolvedValue(undefined)
    mockCountServerChannels.mockResolvedValue(1)
    mockIsChannelPrivate.mockResolvedValue(false)
    mockAdvanceChannelDefaultNotif.mockResolvedValue([])
  })

  it("rejects bot on POST /api/community/channels with 403 before JSON parsing", async () => {
    const res = await req.bot("POST", "/api/community/channels", {
      headers: { "Content-Type": "application/json" },
      rawBody: "{not-valid-json",
    })
    expect(res.status).toBe(403)
  })

  it("creates a server channel on POST /api/community/channels with 201", async () => {
    mockGetServer.mockResolvedValue({ id: "srv_1", name: "Lab", ownerId: "human_1", policy: {} })
    mockGetMember.mockResolvedValue({ userId: "human_1", role: "owner", serverId: "srv_1" })
    mockCreateChannel.mockResolvedValue({
      ...makeChannelSurfaceContext().channel,
      id: "ch_new",
      name: "announcements",
      position: 1,
    })
    mockListMemberUserIds.mockResolvedValue(["human_1"])

    const res = await req.human("POST", "/api/community/channels", {
      body: { type: "text", serverId: "srv_1", name: "Announcements" },
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { channel: { id: string; name: string } }
    expect(body.channel.id).toBe("ch_new")
  })

  it("emits BOT_FOLLOW_UPDATE following for bots already marking+following the parent message when creating a side thread", async () => {
    const wsPayloads: Array<Record<string, unknown>> = []
    const wsFetch = vi.fn(async (_reqInput: string | URL | Request, init?: RequestInit) => {
      if (init?.body) {
        wsPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      }
      return Response.json({ ok: true, sent: 1 })
    })
    mockGetMessage.mockResolvedValueOnce({
      id: "msg_root",
      channelId: "ch_1",
      authorId: "human_1",
      content: "Track this",
      deletedAt: null,
    })
    mockGetMessageSurfaceAccessContext.mockResolvedValueOnce(makeChannelSurfaceContext())
    mockGetThreadChannelByParentMessage.mockResolvedValueOnce(null)
    mockCreateChannel.mockResolvedValueOnce({
      ...makeChannelSurfaceContext().channel,
      id: "thr_new",
      name: "Track this",
      type: "thread",
      parentChannelId: "ch_1",
      parentMessageId: "msg_root",
      creatorId: "human_1",
      archived: 0,
    })
    mockResolveChannelContentRecipientUserIds.mockResolvedValueOnce(["human_1"])
    mockListFollowingBotsForParentMessage.mockResolvedValueOnce([
      {
        id: "bot_1",
        ownerUserId: "human_1",
        name: "Helper",
        discriminator: "0001",
        image: null,
        avatarVersion: 0,
      },
    ])

    const res = await req.human("POST", "/api/community/channels", {
      env: makeEnv(wsFetch),
      body: { type: "thread", messageId: "msg_root", name: "Track this" },
    })
    expect(res.status).toBe(201)
    expect(mockListFollowingBotsForParentMessage).toHaveBeenCalledWith(expect.anything(), {
      messageId: "msg_root",
      threadChannelId: "thr_new",
    })
    await vi.waitFor(() => {
      const followBroadcasts = wsPayloads.flatMap((payload) => {
        const deliveries = Array.isArray(payload.deliveries) ? payload.deliveries : [payload]
        return deliveries.flatMap((d) => {
          const event = ((d as Record<string, unknown>).event ?? d) as Record<string, unknown>
          return event.type === "community:bot_follow.update" ? [event] : []
        })
      })
      expect(followBroadcasts).toEqual([
        expect.objectContaining({
          type: "community:bot_follow.update",
          channelId: "thr_new",
          serverId: "srv_1",
          botId: "bot_1",
          state: "following",
          bot: { name: "Helper", discriminator: "0001", avatar: null },
        }),
      ])
    })

    // When owner cannot read the thread (listFollowingBotsForParentMessage filters them out), emits zero BOT_FOLLOW_UPDATE.
    const emptyWsPayloads: Array<Record<string, unknown>> = []
    const emptyWsFetch = vi.fn(async (_reqInput: string | URL | Request, init?: RequestInit) => {
      if (init?.body) emptyWsPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return Response.json({ ok: true, sent: 1 })
    })
    mockGetMessage.mockResolvedValueOnce({
      id: "msg_priv",
      channelId: "ch_priv",
      authorId: "human_1",
      content: "Private root",
      deletedAt: null,
    })
    mockGetMessageSurfaceAccessContext.mockResolvedValueOnce(makeChannelSurfaceContext({
      channel: { ...makeChannelSurfaceContext().channel, id: "ch_priv", type: "text" },
    }))
    mockGetThreadChannelByParentMessage.mockResolvedValueOnce(null)
    mockCreateChannel.mockResolvedValueOnce({
      ...makeChannelSurfaceContext().channel,
      id: "thr_priv",
      name: "Private root",
      type: "thread",
      parentChannelId: "ch_priv",
      parentMessageId: "msg_priv",
      creatorId: "human_1",
      archived: 0,
    })
    mockResolveChannelContentRecipientUserIds.mockResolvedValueOnce(["human_1"])
    mockListFollowingBotsForParentMessage.mockResolvedValueOnce([])
    const privRes = await req.human("POST", "/api/community/channels", {
      env: makeEnv(emptyWsFetch),
      body: { type: "thread", messageId: "msg_priv", name: "Private root" },
    })
    expect(privRes.status).toBe(201)
    await new Promise((resolve) => setTimeout(resolve, 10))
    const privFollowBroadcasts = emptyWsPayloads.flatMap((payload) => {
      const deliveries = Array.isArray(payload.deliveries) ? payload.deliveries : [payload]
      return deliveries.flatMap((d) => {
        const event = ((d as Record<string, unknown>).event ?? d) as Record<string, unknown>
        return event.type === "community:bot_follow.update" ? [event] : []
      })
    })
    expect(privFollowBroadcasts).toEqual([])
  })

  it("enforces 404 before 400 invalid body on PUT /api/community/channels/:id/read", async () => {
    mockGetMessageSurfaceAccessContext.mockResolvedValue(null)
    mockGetMessage.mockResolvedValue(null)

    const notFoundRes = await req.human("PUT", "/api/community/channels/ch_missing/read", {
      body: { wrongField: 123 },
    })
    expect(notFoundRes.status).toBe(404)

    mockGetMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    const invalidBodyRes = await req.human("PUT", "/api/community/channels/ch_1/read", { body: { extra: true } })
    expect(invalidBodyRes.status).toBe(400)

    mockGetMessage.mockResolvedValue(null)
    const missingMsgRes = await req.human("PUT", "/api/community/channels/ch_1/read", {
      body: { lastReadMessageId: "msg_missing" },
    })
    expect(missingMsgRes.status).toBe(404)

    // work_thread non-owner gets opaque 404 before body validation
    mockGetMessageSurfaceAccessContext.mockResolvedValueOnce(makeWorkThreadSurface("other_owner"))
    const nonOwnerWorkRead = await req.human("PUT", "/api/community/channels/wt_1/read", {
      body: { lastReadMessageId: "msg_wt_1" },
    })
    expect(nonOwnerWorkRead.status).toBe(404)

    // work_thread owner passes access check (reaches message lookup / 404 when message missing, not blocked by owner check)
    mockGetMessageSurfaceAccessContext.mockResolvedValueOnce(makeWorkThreadSurface("human_1"))
    mockGetMessage.mockResolvedValueOnce(null)
    const ownerWorkReadMissingMsg = await req.human("PUT", "/api/community/channels/wt_1/read", {
      body: { lastReadMessageId: "msg_missing_wt" },
    })
    expect(ownerWorkReadMissingMsg.status).toBe(404)
    await expect(ownerWorkReadMissingMsg.json()).resolves.toMatchObject({
      error: { message: "message not found" },
    })
  })

  it("serves GET /api/community/servers/:id/presence via single-DO /presence/server and returns 503 with Retry-After on D1 failure", async () => {
    const wsFetch = vi.fn(async (reqInput: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof reqInput === "string" ? reqInput : reqInput instanceof URL ? reqInput.href : reqInput.url)
      expect(url.pathname).toBe("/presence/server")
      const rawBody = typeof reqInput === "string" || reqInput instanceof URL ? String(init?.body ?? "") : await reqInput.text()
      expect(JSON.parse(rawBody)).toEqual({ serverId: "srv_1" })
      return Response.json({ onlineUserIds: ["human_1"] })
    })
    mockGetServerPresenceRoster.mockResolvedValue({
      humanUserIds: ["human_1", "human_2"],
      onlineBotUserIds: ["bot_online"],
      offlineBotUserIds: ["bot_offline"],
      truncated: false,
    })

    const okRes = await req.human("GET", "/api/community/servers/srv_1/presence", { env: makeEnv(wsFetch) })
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toMatchObject({
      online: ["bot_online", "human_1"],
      offline: ["bot_offline", "human_2"],
      truncated: false,
    })

    mockGetServerPresenceRoster.mockRejectedValueOnce(new Error("D1_OVERLOADED"))
    const errRes = await req.human("GET", "/api/community/servers/srv_1/presence", { env: makeEnv(wsFetch) })
    expect(errRes.status).toBe(503)
    expect(errRes.headers.get("Retry-After")).toBe("1")
  })

  it("serves GET /api/community/channels/:id/presence and blocks DM presence when blocked", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(
      makeAccessCtx(
        { id: "dm_1", serverId: null, name: null, type: "dm" },
        undefined,
        { isPrivate: true, isChannelMember: true },
      ),
    )
    mockGetDMPeer.mockResolvedValue({ otherUserId: "human_2" })
    mockIsBlocked.mockResolvedValue(true)

    const blockedRes = await req.human("GET", "/api/community/channels/dm_1/presence")
    expect(blockedRes.status).toBe(403)

    mockResolveChannelAccessContext.mockResolvedValue(
      makeAccessCtx(
        { id: "ch_1", serverId: "srv_1", name: "general", type: "text" },
        undefined,
        { isChannelMember: true },
      ),
    )
    mockResolveChannelContentRecipientUserIds.mockResolvedValue(["human_1", "human_2"])

    const okRes = await req.human("GET", "/api/community/channels/ch_1/presence")
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toMatchObject({ online: ["human_1"], offline: ["human_2"] })
  })

  it("serves POST /api/community/channels/participants/batch as a pure read and validates payload", async () => {
    const badRes = await req.human("POST", "/api/community/channels/participants/batch", {
      body: { channelIds: ["thr_1"] },
    })
    expect(badRes.status).toBe(400)

    mockGetMessageSurfaceAccessContext.mockResolvedValue(makeChannelSurfaceContext())
    mockGetDirectChildThreadsByIds.mockResolvedValue([{ id: "thr_1", parentChannelId: "ch_1" }])
    const participant = {
      channelId: "thr_1",
      userId: "human_1",
      userName: "Alice",
      userImage: null,
      userAvatarVersion: 0,
      discriminator: "0001",
      addedAt: "2026-01-01T00:00:00.000Z",
    }
    mockListParticipantsForChannels.mockResolvedValue([participant])

    const okRes = await req.human("POST", "/api/community/channels/participants/batch", {
      body: { parentChannelId: "ch_1", channelIds: ["thr_1"] },
    })
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toEqual({ participants: [participant] })
  })

  it("blocks direct message send, forward, and generic PATCH on work_thread channels and enforces owner-only access", async () => {
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    mockGetMessageSurfaceAccessContext.mockResolvedValueOnce(
      makeWorkThreadSurface("other_user", { hasAnchorAccess: false }),
    )
    const nonOwnerSend = await req.human("POST", "/api/community/channels/wt_1/messages", {
      body: { content: "sneak" },
    })
    expect(nonOwnerSend.status).toBe(404)

    mockGetMessageSurfaceAccessContext.mockResolvedValueOnce(makeWorkThreadSurface("human_1"))
    const directSend = await req.human("POST", "/api/community/channels/wt_1/messages", {
      body: { content: "hello" },
    })
    expect(directSend.status).toBe(400)
    await expect(directSend.json()).resolves.toMatchObject({
      error: { message: "use /api/work/threads/[id]/send for work threads" },
    })

    mockGetMessageSurfaceAccessContext.mockResolvedValueOnce(makeChannelSurfaceContext())
    const reservedNonce = await req.human("POST", "/api/community/channels/ch_1/messages", {
      body: { content: "hello", nonce: "srv:fake" },
    })
    expect(reservedNonce.status).toBe(400)
    await expect(reservedNonce.json()).resolves.toMatchObject({
      error: { message: "invalid clientNonce" },
    })

    mockResolveChannelAccessContext.mockResolvedValueOnce(
      makeAccessCtx(
        { id: "wt_1", serverId: null, name: "My thread", type: "work_thread", creatorId: "human_1", parentChannelId: null },
        { id: "wt_1", serverId: null, name: "My thread", type: "work_thread", creatorId: "human_1", categoryId: null },
        { role: "owner", isCreator: true, isPrivate: true, isChannelMember: true },
      ),
    )
    const patchWorkThread = await req.human("PATCH", "/api/community/channels/wt_1", { body: { name: "Renamed" } })
    expect(patchWorkThread.status).toBe(400)
    await expect(patchWorkThread.json()).resolves.toMatchObject({
      error: { message: "use /api/work/threads/[id] to update a work thread" },
    })

    mockGetMessageSurfaceAccessContext
      .mockResolvedValueOnce(makeChannelSurfaceContext())
      .mockResolvedValueOnce(makeWorkThreadSurface("human_1"))
    const forwardToWork = await req.human("POST", "/api/community/messages/forward", {
      body: { sourceChannelId: "ch_1", targetChannelId: "wt_1", messageIds: ["msg_1"] },
    })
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
    mockResolveChannelAccessContext.mockResolvedValueOnce(
      makeAccessCtx(
        { id: "thr_1", serverId: "srv_1", name: "Initial excerpt", type: "thread", parentChannelId: "ch_text", parentMessageId: "msg_10", creatorId: "bot_1", archived: 0 },
        { id: "ch_text", serverId: "srv_1", name: "general", type: "text", categoryId: null, creatorId: "human_1", archived: 0 },
      ),
    )
    mockUpdateChannel.mockResolvedValueOnce({
      id: "thr_1",
      serverId: "srv_1",
      name: "Auth timeout investigation",
      type: "thread",
      parentChannelId: "ch_text",
    })
    mockResolveChannelContentRecipientUserIds.mockResolvedValueOnce(["human_1", "bot_1"])

    const res = await req.bot("PATCH", "/api/community/channels/resolve?ref=%2Fdemo%231234%2Fgeneral%2F%2310", {
      body: { name: "  Auth timeout investigation  " },
      env: makeEnv(wsFetch),
    })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ id: "thr_1", name: "Auth timeout investigation" })
    expect(mockUpdateChannel).toHaveBeenCalledWith(expect.anything(), "thr_1", { name: "Auth timeout investigation" })
    expect(wsFetch).toHaveBeenCalledTimes(1)

    // Group DM side thread
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_grp" })
    mockResolveChannelAccessContext.mockResolvedValueOnce(
      makeAccessCtx(
        { id: "thr_grp", serverId: null, name: "Old group thread", type: "thread", parentChannelId: "grp_12345678", parentMessageId: "msg_5", creatorId: "human_1", archived: 0 },
        { id: "grp_12345678", serverId: null, name: "Team chat", type: "group_dm", categoryId: null, creatorId: "human_1", archived: 0 },
        { isPrivate: true, isChannelMember: true },
      ),
    )
    mockUpdateChannel.mockResolvedValueOnce({
      id: "thr_grp",
      serverId: null,
      name: "Release checklist",
      type: "thread",
      parentChannelId: "grp_12345678",
    })
    mockResolveChannelContentRecipientUserIds.mockResolvedValueOnce(["human_1", "bot_1"])

    const grpRes = await req.bot("PATCH", "/api/community/channels/resolve?ref=%2F.group%2F12345678%2F%235", {
      body: { name: "Release checklist" },
    })
    expect(grpRes.status).toBe(200)
    await expect(grpRes.json()).resolves.toMatchObject({ name: "Release checklist" })
  })

  it("rejects forum posts, non-threads, read-only bots, archived threads, and extra fields on PATCH /api/community/channels/:id", async () => {
    const textAnchor = { id: "ch_text", serverId: "srv_1", name: "general", type: "text", archived: 0 }
    const forumChannel = { id: "post_1", serverId: "srv_1", name: "Original post title", type: "thread", parentChannelId: "ch_forum", parentMessageId: "msg_1", archived: 0 }
    const forumAnchor = { id: "ch_forum", serverId: "srv_1", name: "ideas", type: "forum", archived: 0 }

    // Direct channel ID (not `resolve`) is rejected for bots
    const directIdRes = await req.bot("PATCH", "/api/community/channels/thr_1", { body: { name: "Topic" } })
    expect(directIdRes.status).toBe(403)

    // Top-level channel, group root, DM, and message refs rejected before DB lookup
    for (const badRef of [
      "/demo#1234/general",
      "/.group/12345678",
      "/.dm/alice#0001",
      "/demo#1234/general/#10#2",
      "not-a-ref",
    ]) {
      const badRes = await req.bot("PATCH", `/api/community/channels/resolve?ref=${encodeURIComponent(badRef)}`, {
        body: { name: "Topic" },
      })
      expect(badRes.status, badRef).toBe(400)
    }

    // Forum post rejected for bot
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "post_1" })
    mockResolveChannelAccessContext.mockResolvedValueOnce(makeAccessCtx(forumChannel, forumAnchor))
    const forumBotRes = await req.bot("PATCH", "/api/community/channels/resolve?ref=%2Fdemo%231234%2Fideas%2F%231", {
      body: { name: "New title" },
    })
    expect(forumBotRes.status).toBe(400)
    await expect(forumBotRes.json()).resolves.toMatchObject({ error: "forum posts cannot be renamed" })

    // Forum post rename also rejected for human admin
    mockResolveChannelAccessContext.mockResolvedValueOnce(makeAccessCtx(forumChannel, forumAnchor, { role: "admin" }))
    const forumHumanRes = await req.human("PATCH", "/api/community/channels/post_1", { body: { name: "New title" } })
    expect(forumHumanRes.status).toBe(400)

    // Read-only bot rejected with 403
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_ro" })
    mockResolveChannelAccessContext.mockResolvedValueOnce(
      makeAccessCtx(
        { id: "thr_ro", serverId: "srv_1", name: "Thread", type: "thread", parentChannelId: "ch_text", archived: 0 },
        textAnchor,
        { permission: "read" },
      ),
    )
    const readOnlyRes = await req.bot("PATCH", "/api/community/channels/resolve?ref=%2Fdemo%231234%2Fgeneral%2F%232", {
      body: { name: "Topic" },
    })
    expect(readOnlyRes.status).toBe(403)

    // Archived thread rejected with 403
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_arch" })
    mockResolveChannelAccessContext.mockResolvedValueOnce(
      makeAccessCtx(
        { id: "thr_arch", serverId: "srv_1", name: "Thread", type: "thread", parentChannelId: "ch_text", archived: 1 },
        textAnchor,
      ),
    )
    const archivedRes = await req.bot("PATCH", "/api/community/channels/resolve?ref=%2Fdemo%231234%2Fgeneral%2F%233", {
      body: { name: "Topic" },
    })
    expect(archivedRes.status).toBe(403)

    // Extra body fields rejected for bots
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "channel", channelId: "thr_1" })
    mockResolveChannelAccessContext.mockResolvedValueOnce(
      makeAccessCtx(
        { id: "thr_1", serverId: "srv_1", name: "Thread", type: "thread", parentChannelId: "ch_text", archived: 0 },
        textAnchor,
      ),
    )
    const extraFieldRes = await req.bot("PATCH", "/api/community/channels/resolve?ref=%2Fdemo%231234%2Fgeneral%2F%2310", {
      body: { name: "Topic", topic: "sneak" },
    })
    expect(extraFieldRes.status).toBe(403)

    // Top-level server channel rename by human admin still slugifies
    const topLevel = { ...textAnchor, parentChannelId: null }
    mockResolveChannelAccessContext.mockResolvedValueOnce(makeAccessCtx(topLevel, topLevel, { role: "admin" }))
    mockUpdateChannel.mockResolvedValueOnce({ id: "ch_text", serverId: "srv_1", name: "Release-Notes", type: "text" })
    mockListMemberUserIds.mockResolvedValueOnce(["human_1"])
    const topLevelHumanRes = await req.human("PATCH", "/api/community/channels/ch_text", {
      body: { name: "Release Notes" },
    })
    expect(topLevelHumanRes.status).toBe(200)
    expect(mockUpdateChannel).toHaveBeenCalledWith(expect.anything(), "ch_text", { name: "Release-Notes" })
  })

  it("PATCH /api/community/channels/:id validates, persists, advances read-state revisions, and broadcasts defaultNotificationLevel", async () => {
    const wsFetch = vi.fn(async () => Response.json({ ok: true, sent: 1 }))
    const env = makeEnv(wsFetch)
    const patchChannel = (id: string, body: unknown) => req.human("PATCH", `/api/community/channels/${id}`, { body, env })
    const topLevelCtx = (
      role: "admin" | "member" = "admin",
      defaultNotificationLevel: string | null = null,
      opts?: { isPrivate?: boolean; creatorId?: string | null; isCreator?: boolean; isChannelMember?: boolean },
    ) =>
      makeAccessCtx(
        {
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
        { id: "ch_text", serverId: "srv_1", name: "general", type: "text", parentChannelId: null, archived: 0 },
        {
          role,
          isCreator: opts?.isCreator ?? false,
          isPrivate: opts?.isPrivate ?? false,
          isChannelMember: opts?.isChannelMember ?? false,
        },
      )

    // 1. Admin sets defaultNotificationLevel -> 200, updates channel, advances revisions, broadcasts READ_STATE_ADVANCED + CHANNEL_UPDATE
    mockResolveChannelAccessContext.mockResolvedValueOnce(topLevelCtx("admin", null))
    mockUpdateChannel.mockResolvedValueOnce({ id: "ch_text", serverId: "srv_1", name: "general", type: "text", defaultNotificationLevel: "mentions" })
    mockAdvanceChannelDefaultNotif.mockResolvedValueOnce([{ userId: "human_2", revision: 9 }])
    mockListMemberUserIds.mockResolvedValueOnce(["human_1", "human_2"])

    const setRes = await patchChannel("ch_text", { defaultNotificationLevel: "mentions" })
    expect(setRes.status).toBe(200)
    expect(mockUpdateChannel).toHaveBeenCalledWith(expect.anything(), "ch_text", { defaultNotificationLevel: "mentions" })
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
    mockUpdateChannel.mockResolvedValueOnce({ id: "ch_text", serverId: "srv_1", name: "general", type: "text", defaultNotificationLevel: "nothing" })
    mockAdvanceChannelDefaultNotif.mockResolvedValueOnce([{ userId: "creator_1", revision: 10 }])
    const privRes = await patchChannel("ch_text", { defaultNotificationLevel: "nothing" })
    expect(privRes.status).toBe(200)
    expect(mockAdvanceChannelDefaultNotif).toHaveBeenCalledWith(expect.anything(), "srv_1", "ch_text", {
      isPrivate: true,
      creatorId: "creator_1",
    })

    // 2. Admin clears back to null (inherit server default) -> 200
    mockResolveChannelAccessContext.mockResolvedValueOnce(topLevelCtx("admin", "mentions"))
    mockUpdateChannel.mockResolvedValueOnce({ id: "ch_text", serverId: "srv_1", name: "general", type: "text", defaultNotificationLevel: null })
    mockAdvanceChannelDefaultNotif.mockResolvedValueOnce([])
    mockListMemberUserIds.mockResolvedValueOnce(["human_1"])

    const clearRes = await patchChannel("ch_text", { defaultNotificationLevel: null })
    expect(clearRes.status).toBe(200)
    expect(mockUpdateChannel).toHaveBeenLastCalledWith(expect.anything(), "ch_text", { defaultNotificationLevel: null })

    // 3. No-op update (null -> null) does NOT advance read-state revisions
    mockAdvanceChannelDefaultNotif.mockClear()
    mockResolveChannelAccessContext.mockResolvedValueOnce(topLevelCtx("admin", null))
    mockUpdateChannel.mockResolvedValueOnce({ id: "ch_text", serverId: "srv_1", name: "general", type: "text", defaultNotificationLevel: null })
    mockListMemberUserIds.mockResolvedValueOnce(["human_1"])
    const noopRes = await patchChannel("ch_text", { defaultNotificationLevel: null })
    expect(noopRes.status).toBe(200)
    expect(mockAdvanceChannelDefaultNotif).not.toHaveBeenCalled()

    // 4. Non-admin member -> 403
    mockResolveChannelAccessContext.mockResolvedValueOnce(topLevelCtx("member", null))
    expect((await patchChannel("ch_text", { defaultNotificationLevel: "nothing" })).status).toBe(403)

    // 5. Invalid level -> 400
    mockResolveChannelAccessContext.mockResolvedValueOnce(topLevelCtx("admin", null))
    expect((await patchChannel("ch_text", { defaultNotificationLevel: "default" })).status).toBe(400)

    // 6. Thread / group_dm / dm / work_thread -> 400
    for (const unsupported of [
      { id: "thr_1", serverId: "srv_1", name: "Thread", type: "thread", parentChannelId: "ch_text", archived: 0 },
      { id: "grp_1", serverId: null, name: "Group", type: "group_dm", parentChannelId: null, archived: 0 },
      { id: "dm_1", serverId: null, name: null, type: "dm", parentChannelId: null, archived: 0 },
      { id: "wt_1", serverId: null, name: "Work", type: "work_thread", parentChannelId: null, archived: 0 },
    ]) {
      mockResolveChannelAccessContext.mockResolvedValueOnce(
        makeAccessCtx(unsupported, unsupported, { role: "admin", isCreator: true, isChannelMember: true }),
      )
      expect((await patchChannel(unsupported.id, { defaultNotificationLevel: "mentions" })).status).toBe(400)
    }
  })

  it("POST /api/community/channels accepts optional defaultNotificationLevel for admins and rejects invalid/non-admin values", async () => {
    mockGetServer.mockResolvedValue({ id: "srv_1", name: "Lab", ownerId: "human_1", policy: {} })

    // Admin creating with defaultNotificationLevel: "mentions" -> 201
    mockGetMember.mockResolvedValueOnce({ userId: "human_1", role: "admin", serverId: "srv_1" })
    mockCreateChannel.mockResolvedValueOnce({
      ...makeChannelSurfaceContext().channel,
      id: "ch_alerts",
      name: "alerts",
      position: 1,
      defaultNotificationLevel: "mentions",
    })
    mockListMemberUserIds.mockResolvedValueOnce(["human_1"])

    const okRes = await req.human("POST", "/api/community/channels", {
      body: { type: "text", serverId: "srv_1", name: "alerts", defaultNotificationLevel: "mentions" },
    })
    expect(okRes.status).toBe(201)
    expect(mockCreateChannel).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ defaultNotificationLevel: "mentions" }),
    )
    const okBody = (await okRes.json()) as { channel: { defaultNotificationLevel?: string | null } }
    expect(okBody.channel.defaultNotificationLevel).toBe("mentions")

    // Non-admin member setting non-null defaultNotificationLevel -> 403
    mockGetMember.mockResolvedValueOnce({ userId: "human_1", role: "member", serverId: "srv_1" })
    const memberRes = await req.human("POST", "/api/community/channels", {
      body: { type: "text", serverId: "srv_1", name: "alerts-2", defaultNotificationLevel: "nothing" },
    })
    expect(memberRes.status).toBe(403)

    // Invalid defaultNotificationLevel -> 400
    mockGetMember.mockResolvedValueOnce({ userId: "human_1", role: "admin", serverId: "srv_1" })
    const invalidRes = await req.human("POST", "/api/community/channels", {
      body: { type: "text", serverId: "srv_1", name: "alerts-3", defaultNotificationLevel: "bogus" },
    })
    expect(invalidRes.status).toBe(400)
  })
})
