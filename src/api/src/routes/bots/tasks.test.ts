import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeRunnerKeyAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

const mockResolveMessageRefForBot = vi.fn()
const mockRequireMessageSurfaceAccess = vi.fn()
const mockGetDb = vi.fn((..._args: unknown[]) => ({ kind: "read-db" }))
const mockGetPrimaryDb = vi.fn((..._args: unknown[]) => ({ kind: "primary-db" }))

vi.mock("../../services/db", () => ({
  getDb: (...args: unknown[]) => mockGetDb(...args),
  getPrimaryDb: (...args: unknown[]) => mockGetPrimaryDb(...args),
}))

vi.mock("../../services/resolve-ref", async () => {
  const actual = await vi.importActual<typeof import("../../services/resolve-ref")>("../../services/resolve-ref")
  return { ...actual, resolveMessageRefForBot: (...args: unknown[]) => mockResolveMessageRefForBot(...args) }
})

vi.mock("../../services/permissions", async () => {
  const actual = await vi.importActual<typeof import("../../services/permissions")>("../../services/permissions")
  return {
    ...actual,
    requireMessageSurfaceAccess: (...args: unknown[]) => mockRequireMessageSurfaceAccess(...args),
    evaluateKernelMessageSurfaceAccess: (row: unknown, ...rest: unknown[]) =>
      row && typeof row === "object" && "ok" in row
        ? row
        : (actual.evaluateKernelMessageSurfaceAccess as (...a: unknown[]) => unknown)(row, ...rest),
  }
})

const q = vi.hoisted(() => ({
  session: { getSessionWithUserByToken: vi.fn() },
  communityMachine: { findActiveAgentRunnerKeyByBearer: vi.fn() },
  user: { getUserInternal: vi.fn(), getUsersByIdsInternal: vi.fn(), getUsersByHandlesInternal: vi.fn() },
  communityBot: { getBotBinding: vi.fn(), listBotsForOwner: vi.fn() },
  communityFriendship: { checkFriendshipRelationsBatch: vi.fn() },
  communityMember: { getMembersByUserIds: vi.fn() },
  communityAgentInbox: { listAccessVisibleAnchorScopeForUser: vi.fn() },
  communityBotTask: {
    BOT_TASK_DETAIL_DEFAULT_LIMIT: 30,
    BOT_TASK_DETAIL_MAX_LIMIT: 100,
    appendBotTaskEvent: vi.fn(),
    listOwnerBotTaskData: vi.fn(),
    getOwnerBotTaskDetailPreflight: vi.fn(),
    getOwnerBotTaskDetailData: vi.fn(),
    listBotTaskEventsPage: vi.fn(),
  },
  communityChannel: {
    getChannel: vi.fn(),
    getChannelType: vi.fn(),
    getThreadChannelByParentMessage: vi.fn(),
    canUserWriteChannel: vi.fn(),
    filterChannelVisibleUserIds: vi.fn(),
  },
  communityMessage: { getMessage: vi.fn(), getMessagesByIdsInChannels: vi.fn() },
  communityReaction: { listReactionsByMessageIds: vi.fn(), getReactionDetailsActors: vi.fn() },
  communityAttachment: { listByMessageIds: vi.fn() },
  communityMessageMark: {
    markMessage: vi.fn(),
    unmarkMessage: vi.fn(),
    getMessageMark: vi.fn(),
    getMessageMarkWithBlockedByHandles: vi.fn(),
    listOtherBotMarks: vi.fn(),
    listFollowingMarksForUserInChannel: vi.fn(),
    parseBlockedByIds: (raw: string | null | undefined): string[] => {
      if (!raw) return []
      try {
        const parsed: unknown = JSON.parse(raw)
        return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0) : []
      } catch {
        return []
      }
    },
  },
  communityUserProfile: { resolveHiddenBotIds: vi.fn() },
  communityBotFollow: {
    hasBotChannelFollow: vi.fn(),
    buildSetBotChannelFollowStatement: vi.fn(),
    buildClearBotChannelFollowStatement: vi.fn(),
    getFollowingBotPublicProfile: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

const { app } = await import("../../app")
const SECRET = "test-secret-for-bot-tasks"
const req = createRouteRequester(app, SECRET)

describe("Bot Tasks API & blocked mark lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession({ userId: "owner_1" }))
    q.communityReaction.listReactionsByMessageIds.mockResolvedValue([])
    q.communityReaction.getReactionDetailsActors.mockResolvedValue([])
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth({ agentId: "bot_1", userId: "owner_1" }))
    q.user.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, ownerUserId: "owner_1", deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    q.communityMessageMark.listOtherBotMarks.mockResolvedValue(new Map())
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValue([])
    q.communityBotFollow.hasBotChannelFollow.mockResolvedValue(false)
    q.communityBotFollow.buildSetBotChannelFollowStatement.mockResolvedValue(undefined)
    q.communityBotFollow.buildClearBotChannelFollowStatement.mockResolvedValue(undefined)
    q.communityBotFollow.getFollowingBotPublicProfile.mockResolvedValue({ id: "bot_1", name: "Alli", discriminator: "6011", image: null, avatarVersion: 0 })
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValue(null)
    q.communityChannel.filterChannelVisibleUserIds.mockImplementation(async (_db: unknown, _ch: unknown, ids: string[]) => new Set(ids))
    q.communityFriendship.checkFriendshipRelationsBatch.mockResolvedValue({ acceptedTargetIds: new Set<string>(), blockedTargetIds: new Set<string>(), usersById: new Map() })
    q.communityMember.getMembersByUserIds.mockResolvedValue([])
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValue(new Set<string>())
    q.communityAttachment.listByMessageIds.mockResolvedValue([])
    q.communityBotTask.getOwnerBotTaskDetailPreflight.mockImplementation(async (dbArg: unknown, ownerId: string, msgId: string) => {
      const [ownedBots, sourceMessage] = await Promise.all([
        q.communityBot.listBotsForOwner(dbArg, ownerId),
        q.communityMessage.getMessage(dbArg, msgId),
      ])
      const authRow = sourceMessage && sourceMessage.deletedAt === null && ownedBots.length > 0
        ? await mockRequireMessageSurfaceAccess(dbArg, sourceMessage.channelId, ownerId, { computeCanSend: true })
        : { ok: false, status: 404, error: "not found" }
      return { ownedBots, sourceMessage, authRow }
    })
  })

  it("handles blocked validation, auto-follow pause/resume, progress/resumed/done events, and standalone BOT_TASK_UPDATE", async () => {
    const wsPayloads: Array<Record<string, unknown>> = []
    const env = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.body) wsPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>)
        return Response.json({ ok: true, sent: 1 })
      }),
    })
    mockResolveMessageRefForBot.mockResolvedValue({
      ok: true, channelId: "ch_1", messageId: "msg_1",
      channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
    })

    // Validation errors for blocked & blockedBy (#9110)
    const badBlocked = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: "yes" } },
    })
    expect(badBlocked.status).toBe(400)
    const blockedOnDelete = await req.bot("DELETE", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true } },
    })
    expect(blockedOnDelete.status).toBe(400)
    const blockedByOnDelete = await req.bot("DELETE", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blockedBy: ["@gus#1813"] } },
    })
    expect(blockedByOnDelete.status).toBe(400)
    const missingBlockedBy = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true } },
    })
    expect(missingBlockedBy.status).toBe(400)
    expect(await missingBlockedBy.json()).toMatchObject({ error: expect.stringContaining("blockedBy is required"), hint: expect.stringContaining('"blockedBy":["@handle#NNNN"]') })
    const emptyBlockedBy = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true, blockedBy: [] } },
    })
    expect(emptyBlockedBy.status).toBe(400)
    const badHandleFormat = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true, blockedBy: ["not-a-handle"] } },
    })
    expect(badHandleFormat.status).toBe(400)
    const tooManyHandles = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true, blockedBy: Array.from({ length: 11 }, (_, i) => `@u${i}#0001`) } },
    })
    expect(tooManyHandles.status).toBe(400)
    // P2-3: raw array length > 50 rejected before deduplication
    const rawOversize = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true, blockedBy: Array.from({ length: 51 }, () => "@gus#1813") } },
    })
    expect(rawOversize.status).toBe(400)
    expect(q.user.getUsersByHandlesInternal).not.toHaveBeenCalled()
    const blockedByOnFalse = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: false, blockedBy: ["@gus#1813"] } },
    })
    expect(blockedByOnFalse.status).toBe(400)
    // P1-1: blockedBy on an existing non-blocked mark -> 400 BEFORE any blockedBy DB lookup
    q.user.getUsersByHandlesInternal.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Running", following: true, blocked: false, blockedBy: [], updatedAt: "2026-12-22T00:58:00.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blockedBy: ["@gus#1813"] } },
    })).status).toBe(400)
    expect(q.user.getUsersByHandlesInternal).not.toHaveBeenCalled()

    // P2-2: self-blocking rejected with 400 + self-correcting hint
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null)
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{ id: "bot_1", name: "Alli", discriminator: "6011", ownerUserId: "owner_1" }])
    const selfBlockRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true, blockedBy: ["@Alli#6011"] } },
    })
    expect(selfBlockRes.status).toBe(400)
    expect(await selfBlockRes.json()).toMatchObject({ error: "blockedBy cannot include your own handle", hint: expect.stringContaining("blockedBy") })

    // P0-1: unknown/deleted handle AND out-of-scope stranger handle return the EXACT SAME generic 400 (0 enumeration / 0 Hide-My-Bots oracle)
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null)
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([null])
    const unknownHandleRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true, blockedBy: ["@ghost#9999"] } },
    })
    expect(unknownHandleRes.status).toBe(400)
    const unknownBody = (await unknownHandleRes.json()) as { error: string; hint: string }
    expect(unknownBody.error).toBe("unknown or unavailable blockedBy handle(s): @ghost#9999")

    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null)
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{ id: "u_stranger", name: "stranger", discriminator: "7777", ownerUserId: null }])
    q.communityChannel.filterChannelVisibleUserIds.mockResolvedValueOnce(new Set())
    q.communityFriendship.checkFriendshipRelationsBatch.mockResolvedValueOnce({ acceptedTargetIds: new Set(), blockedTargetIds: new Set(), usersById: new Map() })
    q.communityMember.getMembersByUserIds.mockResolvedValueOnce([])
    const strangerRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true, blockedBy: ["@stranger#7777"] } },
    })
    expect(strangerRes.status).toBe(400)
    const strangerBody = (await strangerRes.json()) as { error: string; hint: string }
    expect(strangerBody.error).toBe("unknown or unavailable blockedBy handle(s): @stranger#7777")
    expect(strangerBody.hint).toBe(unknownBody.hint)
    expect(q.communityMessageMark.markMessage).not.toHaveBeenCalled()

    // P0-1 positive paths: owner + sibling bot (0 scope DB calls), accepted friend, and same-server member all succeed
    q.communityChannel.filterChannelVisibleUserIds.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null)
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([
      { id: "owner_1", name: "owner", discriminator: "1001", ownerUserId: null },
      { id: "bot_sibling", name: "Sibling", discriminator: "6012", ownerUserId: "owner_1" },
    ])
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 0, blocked: 1, blockedBy: '["owner_1","bot_sibling"]', note: "Waiting on family", updatedAt: "2026-12-22T00:57:00.000Z" })
    const familyRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true, blockedBy: ["@owner#1001", "@Sibling#6012"], note: "Waiting on family" } },
    })
    expect(familyRes.status).toBe(200)
    expect(q.communityChannel.filterChannelVisibleUserIds).not.toHaveBeenCalled()

    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null)
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([
      { id: "u_friend", name: "friend", discriminator: "3001", ownerUserId: null },
      { id: "u_servermate", name: "mate", discriminator: "3002", ownerUserId: null },
    ])
    q.communityChannel.filterChannelVisibleUserIds.mockResolvedValueOnce(new Set())
    q.communityFriendship.checkFriendshipRelationsBatch.mockResolvedValueOnce({ acceptedTargetIds: new Set(["u_friend"]), blockedTargetIds: new Set(), usersById: new Map() })
    q.communityMember.getMembersByUserIds.mockResolvedValueOnce([{ userId: "u_servermate" }])
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 0, blocked: 1, blockedBy: '["u_friend","u_servermate"]', note: "Waiting on peers", updatedAt: "2026-12-22T00:57:30.000Z" })
    const scopedPeersRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true, blockedBy: ["@friend#3001", "@mate#3002"], note: "Waiting on peers" } },
    })
    expect(scopedPeersRes.status).toBe(200)
    expect(await scopedPeersRes.json()).toMatchObject({ blocked: true, blockedBy: ["@friend#3001", "@mate#3002"] })
    q.communityMessageMark.markMessage.mockClear()
    q.communityBotTask.appendBotTaskEvent.mockClear()

    // 1. Initial create -> 'marked' + running
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null)
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 0, blockedBy: null, note: "Starting", updatedAt: "2026-12-22T00:58:00.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, note: "  Starting  " } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "marked", note: "Starting" }))

    // 2. Note update -> 'progress'
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Starting", following: true, blocked: false, blockedBy: [], updatedAt: "2026-12-22T00:58:00.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 0, blockedBy: null, note: "Halfway", updatedAt: "2026-12-22T01:00:00.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, note: "Halfway" } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "progress", note: "Halfway" }))

    // 3. blocked:true + blockedBy keeps following:true (even if legacy follow:false is sent) + clears hold + 'blocked' + follow.blockedByRef + standalone WS
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Halfway", following: true, blocked: false, hold: false, blockedBy: [], updatedAt: "2026-12-22T01:00:00.000Z" })
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{ id: "u_gus", name: "gus", discriminator: "1813", ownerUserId: null }])
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 1, hold: 0, blockedBy: '["u_gus"]', note: "Need decision", updatedAt: "2026-12-22T01:05:00.000Z" })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([
      { messageId: "msg_1", channelId: "ch_1", seq: 1, createdAt: "2026-12-22T00:58:00.000Z", blocked: true, blockedByIds: ["u_gus"] },
    ])
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([{ id: "u_gus", name: "gus", discriminator: "1813", deletedAt: null }])
    q.communityMessageMark.listOtherBotMarks.mockResolvedValueOnce(new Map([["msg_1", [{ handle: "@Peer#0002", note: "Waiting too", blocked: true, blockedBy: ["@gus#1813"], updatedAt: "2026-12-22T01:04:00.000Z" }]]]))
    const blockedRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true, blockedBy: ["@gus#1813", "gus#1813"], follow: false, note: "Need decision" } },
    })
    expect(blockedRes.status).toBe(200)
    expect(await blockedRes.json()).toMatchObject({
      following: true,
      blocked: true,
      hold: false,
      blockedBy: ["@gus#1813"],
      otherBotMarks: [{ handle: "@Peer#0002", blocked: true, blockedBy: ["@gus#1813"] }],
      follow: {
        state: "following",
        markRefs: ["/team#1234/general#1"],
        blockedByRef: { "/team#1234/general#1": ["@gus#1813"] },
      },
    })
    expect(q.communityMessageMark.markMessage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ blocked: true, hold: false, following: true, blockedBy: ["u_gus"] }))
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "blocked", note: "Need decision", blockedBy: ["u_gus"] }))
    await vi.waitFor(() => {
      expect(wsPayloads.some((p) => {
        const ev = (p.event ?? p) as Record<string, unknown>
        return ev.type === "community:bot_task.update" && ev.state === "blocked"
      })).toBe(true)
    })

    // 3e. hold validation & 3-state transitions (blocked -> hold -> running, hold -> blocked, note-only on hold)
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, hold: "yes" } },
    })).status).toBe(400)
    expect((await req.bot("DELETE", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, hold: true } },
    })).status).toBe(400)
    const bothTrueRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true, blockedBy: ["@gus#1813"], hold: true } },
    })
    expect(bothTrueRes.status).toBe(400)
    expect(await bothTrueRes.json()).toMatchObject({ error: "blocked and hold cannot both be true" })
    const holdWithBlockedByRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, hold: true, blockedBy: ["@gus#1813"] } },
    })
    expect(holdWithBlockedByRes.status).toBe(400)
    expect((await req.bot("DELETE", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, holdBy: ["@gus#1813"] } },
    })).status).toBe(400)
    const holdMissingHoldByRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, hold: true } },
    })
    expect(holdMissingHoldByRes.status).toBe(400)
    expect(await holdMissingHoldByRes.json()).toMatchObject({ error: "holdBy is required when hold is true" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, hold: true, holdBy: [] } },
    })).status).toBe(400)
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, hold: false, holdBy: ["@gus#1813"] } },
    })).status).toBe(400)
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true, holdBy: ["@gus#1813"] } },
    })).status).toBe(400)
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blockedBy: ["@gus#1813"], holdBy: ["@gus#1813"] } },
    })).status).toBe(400)
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, holdBy: ["bad"] } },
    })).status).toBe(400)
    // Flagless holdBy on a non-hold mark -> 400
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Running", following: true, blocked: false, hold: false, blockedBy: [], holdBy: [], updatedAt: "2026-12-22T01:05:00.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, holdBy: ["@gus#1813"] } },
    })).status).toBe(400)
    // holdBy cannot include bot's own handle -> 400 with HOLD_BY_HINT
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Running", following: true, blocked: false, hold: false, blockedBy: [], holdBy: [], updatedAt: "2026-12-22T01:05:00.000Z" })
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{ id: "bot_1", name: "Alli", discriminator: "0001", ownerUserId: "owner_1" }])
    const selfHoldByRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, hold: true, holdBy: ["@Alli#0001"] } },
    })
    expect(selfHoldByRes.status).toBe(400)
    expect(await selfHoldByRes.json()).toMatchObject({ error: "holdBy cannot include your own handle" })

    // blocked -> hold: requires holdBy, auto-clears blocked/blockedBy, sets following:false, appends 'hold' event with holdBy, unfollows channel
    q.communityMessageMark.markMessage.mockClear()
    q.communityBotTask.appendBotTaskEvent.mockClear()
    const wsBeforeHold = wsPayloads.length
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Need decision", following: true, blocked: true, hold: false, blockedBy: ["u_gus"], holdBy: [], updatedAt: "2026-12-22T01:05:00.000Z" })
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{ id: "u_gus", name: "gus", discriminator: "1813", ownerUserId: null }])
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 0, blocked: 0, hold: 1, blockedBy: null, holdBy: '["u_gus"]', note: "Deferred to next week", updatedAt: "2026-12-22T01:05:10.000Z" })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([])
    const holdRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, hold: true, holdBy: ["@gus#1813"], note: "Deferred to next week" } },
    })
    expect(holdRes.status).toBe(200)
    const holdBody = (await holdRes.json()) as Record<string, unknown>
    expect(holdBody).toMatchObject({
      following: false,
      blocked: false,
      hold: true,
      holdBy: ["@gus#1813"],
      follow: { state: "unfollowed" },
    })
    expect("blockedBy" in holdBody).toBe(false)
    expect(q.communityMessageMark.markMessage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      hold: true,
      holdBy: ["u_gus"],
      blocked: false,
      blockedBy: null,
      following: false,
      note: "Deferred to next week",
    }))
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "hold", note: "Deferred to next week", blockedBy: ["u_gus"] }))
    await vi.waitFor(() => expect(wsPayloads.length).toBeGreaterThan(wsBeforeHold))

    // Note-only update on held mark preserves hold:true, holdBy, and following:false
    q.communityMessageMark.markMessage.mockClear()
    q.communityBotTask.appendBotTaskEvent.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Deferred to next week", following: false, blocked: false, hold: true, blockedBy: [], holdBy: ["u_gus"], updatedAt: "2026-12-22T01:05:10.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 0, blocked: 0, hold: 1, blockedBy: null, holdBy: '["u_gus"]', note: "Deferred until Q2", updatedAt: "2026-12-22T01:05:12.000Z" })
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([{ id: "u_gus", name: "gus", discriminator: "1813", deletedAt: null }])
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([])
    const noteOnHoldRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, note: "Deferred until Q2" } },
    })
    expect(noteOnHoldRes.status).toBe(200)
    expect(await noteOnHoldRes.json()).toMatchObject({ following: false, blocked: false, hold: true, holdBy: ["@gus#1813"] })
    expect(q.communityMessageMark.markMessage).toHaveBeenCalledWith(expect.anything(), expect.not.objectContaining({ following: expect.anything(), hold: expect.anything(), holdBy: expect.anything(), blocked: expect.anything() }))
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "progress", note: "Deferred until Q2" }))

    // Updating holdBy alone while already on hold keeps hold:true + following:false and appends a new 'hold' event
    q.communityMessageMark.markMessage.mockClear()
    q.communityBotTask.appendBotTaskEvent.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Deferred until Q2", following: false, blocked: false, hold: true, blockedBy: [], holdBy: ["u_gus"], updatedAt: "2026-12-22T01:05:12.000Z" })
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{ id: "u_jordan", name: "jordan", discriminator: "2002", ownerUserId: null }])
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 0, blocked: 0, hold: 1, blockedBy: null, holdBy: '["u_jordan"]', note: "Deferred until Q2", updatedAt: "2026-12-22T01:05:13.000Z" })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([])
    const reassignHoldRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, holdBy: ["@jordan#2002"] } },
    })
    expect(reassignHoldRes.status).toBe(200)
    expect(await reassignHoldRes.json()).toMatchObject({ following: false, blocked: false, hold: true, holdBy: ["@jordan#2002"] })
    expect(q.communityMessageMark.markMessage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ holdBy: ["u_jordan"] }))
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "hold", blockedBy: ["u_jordan"] }))

    // hold:false -> resumes running (following:true, clears holdBy:null, resets backoff, appends 'resumed')
    q.communityMessageMark.markMessage.mockClear()
    q.communityBotTask.appendBotTaskEvent.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Deferred until Q2", following: false, blocked: false, hold: true, blockedBy: [], holdBy: ["u_jordan"], updatedAt: "2026-12-22T01:05:13.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 0, hold: 0, blockedBy: null, holdBy: null, note: "Back on it", updatedAt: "2026-12-22T01:05:14.000Z" })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([
      { messageId: "msg_1", channelId: "ch_1", seq: 1, createdAt: "2026-12-22T00:58:00.000Z" },
    ])
    const unholdRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, hold: false, note: "Back on it" } },
    })
    expect(unholdRes.status).toBe(200)
    const unholdBody = (await unholdRes.json()) as Record<string, unknown>
    expect(unholdBody).toMatchObject({
      following: true,
      blocked: false,
      hold: false,
      follow: { state: "following", resetBackoff: true },
    })
    expect("holdBy" in unholdBody).toBe(false)
    expect(q.communityMessageMark.markMessage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ hold: false, holdBy: null, following: true }))
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "resumed", note: "Back on it" }))

    // hold -> blocked: clears hold:false & holdBy:null, sets blocked:true + following:true, resets backoff
    q.communityMessageMark.markMessage.mockClear()
    q.communityBotTask.appendBotTaskEvent.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Deferred until Q2", following: false, blocked: false, hold: true, blockedBy: [], holdBy: ["u_jordan"], updatedAt: "2026-12-22T01:05:12.000Z" })
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{ id: "u_gus", name: "gus", discriminator: "1813", ownerUserId: null }])
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 1, hold: 0, blockedBy: '["u_gus"]', holdBy: null, note: "Need confirmation to restart", updatedAt: "2026-12-22T01:05:16.000Z" })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([
      { messageId: "msg_1", channelId: "ch_1", seq: 1, createdAt: "2026-12-22T00:58:00.000Z", blocked: true, blockedByIds: ["u_gus"] },
    ])
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([{ id: "u_gus", name: "gus", discriminator: "1813", deletedAt: null }])
    const holdToBlockedRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true, blockedBy: ["@gus#1813"], note: "Need confirmation to restart" } },
    })
    expect(holdToBlockedRes.status).toBe(200)
    expect(q.communityMessageMark.markMessage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ hold: false, holdBy: null, blocked: true, blockedBy: ["u_gus"], following: true }))
    expect(await holdToBlockedRes.json()).toMatchObject({
      following: true,
      blocked: true,
      hold: false,
      blockedBy: ["@gus#1813"],
      follow: { state: "following", resetBackoff: true, blockedByRef: { "/team#1234/general#1": ["@gus#1813"] } },
    })
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "blocked", blockedBy: ["u_gus"] }))

    // 3b. Note-only update on already-blocked mark preserves existing blockedBy (does NOT pass blockedBy to markMessage)
    q.communityMessageMark.markMessage.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Need decision", following: false, blocked: true, blockedBy: ["u_gus"], updatedAt: "2026-12-22T01:05:00.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 0, blocked: 1, blockedBy: '["u_gus"]', note: "Need decision ASAP", updatedAt: "2026-12-22T01:05:20.000Z" })
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([{ id: "u_gus", name: "gus", discriminator: "1813", deletedAt: null }])
    const noteOnBlockedRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, note: "Need decision ASAP" } },
    })
    expect(noteOnBlockedRes.status).toBe(200)
    expect(q.communityMessageMark.markMessage).toHaveBeenCalledWith(expect.anything(), expect.not.objectContaining({ blockedBy: expect.anything() }))
    expect(await noteOnBlockedRes.json()).toMatchObject({ blocked: true, blockedBy: ["@gus#1813"] })

    // 3c. Updating blockedBy while already blocked heals legacy following:false -> following:true + resetBackoff + records a new 'blocked' event
    q.communityMessageMark.markMessage.mockClear()
    q.communityBotTask.appendBotTaskEvent.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Need decision ASAP", following: false, blocked: true, hold: false, blockedBy: ["u_gus"], updatedAt: "2026-12-22T01:05:20.000Z" })
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{ id: "u_jordan", name: "jordan", discriminator: "2002", ownerUserId: null }])
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 1, hold: 0, blockedBy: '["u_jordan"]', note: "Need decision ASAP", updatedAt: "2026-12-22T01:05:40.000Z" })
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce([
      { messageId: "msg_1", channelId: "ch_1", seq: 1, createdAt: "2026-12-22T00:58:00.000Z", blocked: true, blockedByIds: ["u_jordan"] },
    ])
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([{ id: "u_jordan", name: "jordan", discriminator: "2002", deletedAt: null }])
    const reassignBlockedRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blockedBy: ["@jordan#2002"] } },
    })
    expect(reassignBlockedRes.status).toBe(200)
    expect(q.communityMessageMark.markMessage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ following: true, blockedBy: ["u_jordan"] }))
    expect(await reassignBlockedRes.json()).toMatchObject({
      following: true,
      blocked: true,
      hold: false,
      blockedBy: ["@jordan#2002"],
      follow: { state: "following", resetBackoff: true, blockedByRef: { "/team#1234/general#1": ["@jordan#2002"] } },
    })
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "blocked", blockedBy: ["u_jordan"] }))

    // 3d. GET /messages/resolve/properties uses single-wave getMessageMarkWithBlockedByHandles (0 extra getUsersByIdsInternal wave)
    q.user.getUsersByIdsInternal.mockClear()
    q.communityMessageMark.getMessageMarkWithBlockedByHandles.mockResolvedValueOnce({
      id: "mk_1", note: "Need decision ASAP", following: false, blocked: true,
      blockedBy: ["u_jordan"], blockedByHandles: ["@jordan#2002"], updatedAt: "2026-12-22T01:05:40.000Z",
    })
    q.communityMessageMark.listOtherBotMarks.mockResolvedValueOnce(new Map([["msg_1", [{ handle: "@Peer#0002", note: "Blocked", blocked: true, blockedBy: ["@gus#1813"], updatedAt: "2026-12-22T01:05:00.000Z" }]]]))
    const listPropRes = await req.bot("GET", "/api/community/messages/resolve/properties?ref=%2Fteam%231234%2Fgeneral&seq=1", { env })
    expect(listPropRes.status).toBe(200)
    expect(q.user.getUsersByIdsInternal).not.toHaveBeenCalled()
    const listPropBody = (await listPropRes.json()) as { properties: Array<Record<string, unknown>> }
    expect(listPropBody.properties.find((p) => p.type === "mark")).toMatchObject({
      type: "mark", value: true, blocked: true, blockedBy: ["@jordan#2002"],
      otherBotMarks: [{ handle: "@Peer#0002", blocked: true, blockedBy: ["@gus#1813"] }],
    })
    // GET /messages/resolve/properties also returns holdBy on held marks without extra user wave
    q.communityMessageMark.getMessageMarkWithBlockedByHandles.mockResolvedValueOnce({
      id: "mk_1", note: "Deferred", following: false, blocked: false, hold: true,
      blockedBy: [], blockedByHandles: [], holdBy: ["u_gus"], holdByHandles: ["@gus#1813"], updatedAt: "2026-12-22T01:05:45.000Z",
    })
    q.communityMessageMark.listOtherBotMarks.mockResolvedValueOnce(new Map())
    const listHoldPropRes = await req.bot("GET", "/api/community/messages/resolve/properties?ref=%2Fteam%231234%2Fgeneral&seq=1", { env })
    expect(listHoldPropRes.status).toBe(200)
    expect(q.user.getUsersByIdsInternal).not.toHaveBeenCalled()
    expect(((await listHoldPropRes.json()) as { properties: Array<Record<string, unknown>> }).properties.find((p) => p.type === "mark")).toMatchObject({
      type: "mark", value: true, hold: true, holdBy: ["@gus#1813"],
    })

    // 4. blocked:false with omitted follow -> resumes following:true, clears blockedBy:null + 'resumed'
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Need decision ASAP", following: false, blocked: true, blockedBy: ["u_jordan"], updatedAt: "2026-12-22T01:05:40.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 0, blockedBy: null, note: "Got answer", updatedAt: "2026-12-22T01:06:00.000Z" })
    const resumedRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: false, note: "Got answer" } },
    })
    expect(resumedRes.status).toBe(200)
    const resumedBody = (await resumedRes.json()) as Record<string, unknown>
    expect(resumedBody.blocked).toBe(false)
    expect("blockedBy" in resumedBody).toBe(false)
    expect(q.communityMessageMark.markMessage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ blocked: false, following: true, blockedBy: null }))
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "resumed", note: "Got answer", blockedBy: null }))

    // 5. legacy follow-only payload -> silently tolerated (N->N+1), ignored (no following mutation), 0 task events appended
    q.communityBotTask.appendBotTaskEvent.mockClear()
    q.communityMessageMark.markMessage.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Got answer", following: true, blocked: false, updatedAt: "2026-12-22T01:06:00.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: false, note: "Got answer", updatedAt: "2026-12-22T01:07:00.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, follow: false } },
    })).status).toBe(200)
    expect(q.communityMessageMark.markMessage).toHaveBeenCalledWith(expect.anything(), expect.not.objectContaining({ following: expect.anything() }))
    expect(q.communityBotTask.appendBotTaskEvent).not.toHaveBeenCalled()

    // 5b. note: null clear -> broadcasts WS_EVENTS.BOT_TASK_UPDATE without appending a progress event (P2-3)
    q.communityBotTask.appendBotTaskEvent.mockClear()
    const wsBeforeClear = wsPayloads.length
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Got answer", following: true, blocked: false, updatedAt: "2026-12-22T01:06:00.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 0, note: null, updatedAt: "2026-12-22T01:07:30.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, note: null } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(wsPayloads.length).toBeGreaterThan(wsBeforeClear))

    // 6. remove -> appends 'done' with preserved note
    q.communityMessageMark.unmarkMessage.mockResolvedValueOnce({ following: 1, note: "Got answer" })
    expect((await req.bot("DELETE", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "done", note: "Got answer" }))
  })

  it("serves GET /tasks (empty, blocked, running, done + clipping) and GET /tasks/:messageId (hydrated, canReply, archived, 403/404)", async () => {
    const env = makeApiEnv(SECRET)

    // Empty when owner has no bots
    q.communityBot.listBotsForOwner.mockResolvedValueOnce([])
    q.communityAgentInbox.listAccessVisibleAnchorScopeForUser.mockResolvedValueOnce({ anchorChannelIds: [] })
    expect(await (await req.human("GET", "/api/community/bots/tasks", { env })).json()).toEqual({ tasks: [] })

    // Populated multi-bot list with blocked, running, and done tasks + long note/title clipping
    q.communityBot.listBotsForOwner.mockResolvedValue([
      { id: "bot_1", name: "Alli", image: null, avatarVersion: 0 },
      { id: "bot_2", name: "Sam", image: null, avatarVersion: 0 },
    ])
    q.communityAgentInbox.listAccessVisibleAnchorScopeForUser.mockResolvedValue({ anchorChannelIds: ["ch_1"] })
    const longLine = "A".repeat(300)
    q.communityBotTask.listOwnerBotTaskData.mockResolvedValue({
      activeMarks: [
        {
          botId: "bot_1", channelId: "ch_1", messageId: "msg_1", note: longLine, blocked: 1, blockedBy: '["owner_1"]',
          createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:10:00.000Z",
          messageContent: `${longLine}\nDetails`, messageSeq: 41, messageCreatedAt: "2026-12-22T00:55:00.000Z",
          channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
        {
          botId: "bot_2", channelId: "ch_1", messageId: "msg_2", note: null, blocked: 0, hold: 0,
          createdAt: "2026-12-22T01:02:00.000Z", updatedAt: null,
          messageContent: "   ", messageSeq: 42, messageCreatedAt: "2026-12-22T01:00:00.000Z",
          channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
        {
          botId: "bot_1", channelId: "ch_1", messageId: "msg_hold", note: "Deferred to Q2", blocked: 0, hold: 1, holdBy: '["owner_1"]',
          createdAt: "2026-12-22T01:01:00.000Z", updatedAt: "2026-12-22T01:09:00.000Z",
          messageContent: "Deferred billing export", messageSeq: 43, messageCreatedAt: "2026-12-22T00:59:00.000Z",
          channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
      ],
      activePeerMarks: [
        { botId: "bot_visible_peer", messageId: "msg_1", note: "Peer review", blocked: 0, createdAt: "2026-12-22T01:03:00.000Z", updatedAt: "2026-12-22T01:07:00.000Z" },
        { botId: "bot_hidden_peer", messageId: "msg_1", note: "Hidden peer", blocked: 1, createdAt: "2026-12-22T01:04:00.000Z", updatedAt: "2026-12-22T01:09:00.000Z" },
        { botId: "bot_deleted_peer", messageId: "msg_1", note: "Deleted peer", blocked: 1, createdAt: "2026-12-22T01:04:30.000Z", updatedAt: "2026-12-22T01:09:30.000Z" },
        { botId: "bot_visible_peer", messageId: "msg_3", note: "Peer still checking", blocked: 0, createdAt: "2026-12-22T00:45:00.000Z", updatedAt: "2026-12-22T00:50:00.000Z" },
        { botId: "bot_visible_peer", messageId: "msg_hold", note: "Peer also deferred", blocked: 0, hold: 1, holdBy: '["owner_1"]', createdAt: "2026-12-22T01:01:30.000Z", updatedAt: "2026-12-22T01:08:00.000Z" },
        { botId: "bot_hidden_peer", messageId: "msg_hold", note: "Hidden hold peer", blocked: 0, hold: 1, holdBy: '["u_secret"]', createdAt: "2026-12-22T01:01:40.000Z", updatedAt: "2026-12-22T01:08:30.000Z" },
      ],
      activeDoneParticipants: [
        { botId: "bot_2", messageId: "msg_1", note: "QA complete", createdAt: "2026-12-22T01:08:00.000Z" },
      ],
      recentDoneEvents: [
        {
          botId: "bot_2", channelId: "ch_1", messageId: "msg_1", note: "Older done ignored because active",
          createdAt: "2026-12-22T01:07:00.000Z", messageContent: "Ignored", messageSeq: 41,
          messageCreatedAt: "2026-12-22T00:55:00.000Z", channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
        {
          botId: "bot_1", channelId: "ch_1", messageId: "msg_3", note: "Shipped",
          createdAt: "2026-12-22T00:40:00.000Z", messageContent: "Completed task", messageSeq: 39,
          messageCreatedAt: "2026-12-22T00:10:00.000Z", channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
      ],
    })

    q.user.getUsersByIdsInternal
      .mockResolvedValueOnce([
        { id: "bot_visible_peer", name: "Claudette", image: null, avatarVersion: 0, isBot: true, ownerUserId: "u_other", deletedAt: null },
        { id: "bot_hidden_peer", name: "StealthBot", image: null, avatarVersion: 0, isBot: true, ownerUserId: "u_secret", deletedAt: null },
        { id: "bot_deleted_peer", name: "GhostBot", image: null, avatarVersion: 0, isBot: true, ownerUserId: "u_other", deletedAt: "2026-12-21T00:00:00.000Z" },
      ])
      .mockResolvedValueOnce([
        { id: "owner_1", name: "Gus", discriminator: "1813", image: null, avatarVersion: 0, isBot: false, deletedAt: null },
      ])
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValueOnce(new Set(["bot_hidden_peer"]))

    const listRes = await req.human("GET", "/api/community/bots/tasks", { env })
    expect(listRes.status).toBe(200)
    // Verify canonical scopeForChannel scope passed to resolveHiddenBotIds (server scope)
    expect(q.communityUserProfile.resolveHiddenBotIds).toHaveBeenCalledWith(
      expect.anything(),
      { kind: "server", viewerId: "owner_1", serverId: "srv_1" },
      [
        expect.objectContaining({ id: "bot_visible_peer", isBot: true, ownerUserId: "u_other" }),
        expect.objectContaining({ id: "bot_hidden_peer", isBot: true, ownerUserId: "u_secret" }),
      ],
    )
    const listBody = (await listRes.json()) as { tasks: Array<{ id: string; status: string; title: string; latestNote: string | null; blockedBy?: Array<Record<string, unknown>>; holdBy?: Array<Record<string, unknown>>; participants: Array<{ botId: string; status: string; blockedBy?: Array<Record<string, unknown>>; holdBy?: Array<Record<string, unknown>> }> }> }
    // msg_3 has owner's bot done + visible peer bot still running -> aggregates to running; msg_hold ranks below running and above done
    expect(listBody.tasks.map((t) => [t.id, t.status])).toEqual([["msg_1", "blocked"], ["msg_2", "running"], ["msg_3", "running"], ["msg_hold", "hold"]])
    // #9110: hydrated blockedBy & holdBy on tasks & participants with ZERO isBot or #NNNN discriminator leak, respecting Hide My Bots!
    expect(listBody.tasks[0]!.blockedBy).toEqual([{ id: "owner_1", name: "Gus", avatar: "G" }])
    expect(listBody.tasks[0]!.participants[0]!.blockedBy).toEqual([{ id: "owner_1", name: "Gus", avatar: "G" }])
    expect(listBody.tasks[3]!.holdBy).toEqual([{ id: "owner_1", name: "Gus", avatar: "G" }])
    expect(listBody.tasks[3]!.participants[0]!.holdBy).toEqual([{ id: "owner_1", name: "Gus", avatar: "G" }])
    expect(listBody.tasks[3]!.participants.some((p) => p.botId === "bot_hidden_peer")).toBe(false)
    expect("isBot" in listBody.tasks[3]!.holdBy![0]!).toBe(false)
    expect("discriminator" in listBody.tasks[3]!.holdBy![0]!).toBe(false)
    expect("isBot" in listBody.tasks[0]!.blockedBy![0]!).toBe(false)
    expect("discriminator" in listBody.tasks[0]!.blockedBy![0]!).toBe(false)
    expect(listBody.tasks[0]!.title.length).toBeLessThanOrEqual(120)
    expect(listBody.tasks[0]!.latestNote!.length).toBeLessThanOrEqual(280)
    expect(listBody.tasks[1]!.title).toBe("Untitled task")
    // Visible collaborating foreign bot IS included; hidden & soft-deleted foreign bots are 100% excluded
    expect(listBody.tasks[0]!.participants.map((p) => [p.botId, p.status])).toEqual([["bot_1", "blocked"], ["bot_visible_peer", "running"], ["bot_2", "done"]])
    expect(listBody.tasks[0]!.participants.some((p) => p.botId === "bot_hidden_peer" || p.botId === "bot_deleted_peer")).toBe(false)

    // Bot-token rejection: human-only endpoint rejects bot runner keys (401) even with valid contract header
    expect((await req.bot("GET", "/api/community/bots/tasks", {
      env,
      headers: { "X-Alook-Community-Contract": String(BUSINESS_SCHEMA_VERSION) },
    })).status).toBe(401)

    // Detail: 404 when deleted/missing
    q.communityMessage.getMessage.mockResolvedValueOnce(null)
    expect((await req.human("GET", "/api/community/bots/tasks/missing", { env })).status).toBe(404)

    // P0-1: 404 (not 403) when owner lacks channel access -> zero cross-channel existence oracle
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_secret", channelId: "ch_secret", authorId: "u_other", content: "secret", type: "default", seq: 1, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:00:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({ ok: false, status: 403, error: "forbidden" })
    expect((await req.human("GET", "/api/community/bots/tasks/msg_secret", { env })).status).toBe(404)

    // P1-4: 404 when only non-'done' orphan events exist without active marks (never fabricates 'done')
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_orphan", channelId: "ch_1", authorId: "owner_1", authorName: "Owner", authorImage: null, authorAvatarVersion: 0, content: "hello", type: "default", seq: 2, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:00:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [],
      events: [{ id: "e_orphan", botId: "bot_1", kind: "progress", note: "Stale progress", createdAt: "2026-12-22T00:50:00.000Z" }],
      directReplies: [], threadReplies: [], threadArchived: false, sourceHasAttachments: false,
    })
    expect((await req.human("GET", "/api/community/bots/tasks/msg_orphan", { env })).status).toBe(404)

    // Detail: 200 hydrated with multi-bot participants, replies, events, archived/threadArchived canReply=false, blockedBy hydration, and ZERO authorIsBot/isBot/discriminator leak
    q.user.getUsersByIdsInternal.mockClear()
    q.communityAttachment.listByMessageIds.mockClear()
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_1", channelId: "ch_1", authorId: "owner_1", authorName: "Owner", authorImage: null, authorAvatarVersion: 0, content: "Ship Phase 2", type: "default", seq: 41, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:55:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [
        { botId: "bot_1", note: "Need input", blocked: 1, blockedBy: '["owner_1"]', createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:10:00.000Z" },
        { botId: "bot_visible_peer", note: "Reviewing", blocked: 0, hold: 1, blockedBy: null, holdBy: '["owner_1"]', createdAt: "2026-12-22T01:02:00.000Z", updatedAt: "2026-12-22T01:07:00.000Z", botName: "Claudette", botImage: null, botAvatarVersion: 0, botIsBot: true, botOwnerUserId: "u_other", botDeletedAt: null },
        { botId: "bot_hidden_peer", note: "Stealth work", blocked: 0, blockedBy: null, createdAt: "2026-12-22T01:03:00.000Z", updatedAt: "2026-12-22T01:09:00.000Z", botName: "StealthBot", botImage: null, botAvatarVersion: 0, botIsBot: true, botOwnerUserId: "u_secret", botDeletedAt: null },
      ],
      events: [
        { id: "e1", botId: "bot_2", kind: "done", note: "QA done", blockedBy: null, createdAt: "2026-12-22T01:08:00.000Z" },
        { id: "e_vis", botId: "bot_visible_peer", kind: "hold", note: "Reviewing", blockedBy: '["owner_1"]', createdAt: "2026-12-22T01:09:00.000Z", botName: "Claudette", botImage: null, botAvatarVersion: 0, botIsBot: true, botOwnerUserId: "u_other", botDeletedAt: null },
        { id: "e_hid", botId: "bot_hidden_peer", kind: "done", note: "Stealth done", blockedBy: null, createdAt: "2026-12-22T01:09:30.000Z", botName: "StealthBot", botImage: null, botAvatarVersion: 0, botIsBot: true, botOwnerUserId: "u_secret", botDeletedAt: null },
        { id: "e2", botId: "bot_1", kind: "blocked", note: "Need input", blockedBy: '["owner_1"]', createdAt: "2026-12-22T01:10:00.000Z" },
      ],
      directReplies: [{ id: "r1", channelId: "ch_1", authorId: "owner_1", content: "Go with A", type: "default", seq: 42, replyToId: "msg_1", createdAt: "2026-12-22T01:09:00.000Z", hasAttachments: false, authorName: "Owner", authorImage: null, authorAvatarVersion: 0 }],
      threadReplies: [{ id: "r2", channelId: "th_1", authorId: "bot_1", content: "Thread note", type: "default", seq: 1, replyToId: null, createdAt: "2026-12-22T01:11:00.000Z", hasAttachments: false, authorName: "Alli", authorImage: null, authorAvatarVersion: 0 }],
      threadArchived: true,
      sourceHasAttachments: false,
    })
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValueOnce(new Set(["bot_hidden_peer"]))
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([
      { id: "owner_1", name: "Gus", discriminator: "1813", image: null, avatarVersion: 0, isBot: false, deletedAt: null },
    ])

    const detailRes = await req.human("GET", "/api/community/bots/tasks/msg_1", { env })
    expect(detailRes.status).toBe(200)
    // Wave compression verification: 1 batched blocker lookup (0 peer user lookup, 0 sourceAuthor lookup) & 0 listByMessageIds (hasAttachments=false)!
    expect(q.user.getUsersByIdsInternal).toHaveBeenCalledTimes(1)
    expect(q.user.getUsersByIdsInternal).toHaveBeenCalledWith(expect.anything(), ["owner_1"])
    expect(q.communityAttachment.listByMessageIds).not.toHaveBeenCalled()
    expect(q.communityUserProfile.resolveHiddenBotIds).toHaveBeenLastCalledWith(
      expect.anything(),
      { kind: "server", viewerId: "owner_1", serverId: "srv_1" },
      [
        expect.objectContaining({ id: "bot_visible_peer", isBot: true, ownerUserId: "u_other" }),
        expect.objectContaining({ id: "bot_hidden_peer", isBot: true, ownerUserId: "u_secret" }),
      ],
    )

    // Verify work_thread canonical scope passes work_thread to resolveHiddenBotIds (also exercises fast path !peerEventsOnPage with fallback peer fetch)
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_wt", channelId: "wt_1", authorId: "owner_1", authorName: "Owner", authorImage: null, authorAvatarVersion: 0, content: "Work ask", type: "default", seq: 1, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:55:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "wt_1", name: null, type: "work_thread", serverId: null, parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [
        { botId: "bot_1", note: "Working", blocked: 0, createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:10:00.000Z" },
        { botId: "bot_hidden_peer", note: "Stealth", blocked: 0, createdAt: "2026-12-22T01:01:00.000Z", updatedAt: "2026-12-22T01:02:00.000Z" },
      ],
      events: [], directReplies: [], threadReplies: [], threadArchived: false, sourceHasAttachments: false,
    })
    q.user.getUsersByIdsInternal
      .mockResolvedValueOnce([{ id: "bot_hidden_peer", name: "StealthBot", image: null, avatarVersion: 0, isBot: true, ownerUserId: "u_secret", deletedAt: null }])
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValueOnce(new Set(["bot_hidden_peer"]))
    const wtRes = await req.human("GET", "/api/community/bots/tasks/msg_wt", { env })
    expect(wtRes.status).toBe(200)
    expect(q.communityUserProfile.resolveHiddenBotIds).toHaveBeenLastCalledWith(
      expect.anything(),
      { kind: "work_thread", viewerId: "owner_1" },
      [expect.objectContaining({ id: "bot_hidden_peer", isBot: true, ownerUserId: "u_secret" })],
    )
    const detailBody = (await detailRes.json()) as {
      task: { status: string; blockedBy?: Array<Record<string, unknown>>; participants: Array<{ botId: string; status: string; holdBy?: Array<Record<string, unknown>> }> }
      sourceMessage: Record<string, unknown>
      replies: Array<Record<string, unknown>>
      events: Array<{ id: string; botId: string; kind: string; blockedBy?: Array<Record<string, unknown>>; holdBy?: Array<Record<string, unknown>> }>
      canReply: boolean
    }
    expect(detailBody.task.status).toBe("blocked")
    expect(detailBody.task.blockedBy).toEqual([{ id: "owner_1", name: "Gus", avatar: "G" }])
    expect(detailBody.events[1]!.holdBy).toEqual([{ id: "owner_1", name: "Gus", avatar: "G" }])
    expect(detailBody.events[2]!.blockedBy).toEqual([{ id: "owner_1", name: "Gus", avatar: "G" }])
    expect("isBot" in detailBody.task.blockedBy![0]!).toBe(false)
    expect("discriminator" in detailBody.task.blockedBy![0]!).toBe(false)
    expect(detailBody.task.participants.map((p) => [p.botId, p.status])).toEqual([["bot_1", "blocked"], ["bot_visible_peer", "hold"], ["bot_2", "done"]])
    expect(detailBody.task.participants[1]!.holdBy).toEqual([{ id: "owner_1", name: "Gus", avatar: "G" }])
    expect(detailBody.task.participants.some((p) => p.botId === "bot_hidden_peer")).toBe(false)
    expect(detailBody.sourceMessage.id).toBe("msg_1")
    expect("authorIsBot" in detailBody.sourceMessage).toBe(false)
    expect(detailBody.replies.every((r) => !("authorIsBot" in r))).toBe(true)
    expect(detailBody.replies.map((r) => r.id)).toEqual(["r1", "r2"])
    expect(detailBody.events.map((e) => e.botId)).toEqual(["bot_2", "bot_visible_peer", "bot_1"])
    // P2-1: Unarchived normal channel with archived side-thread STILL allows replying to the channel (canReply=true)
    expect(detailBody.canReply).toBe(true)

    // P1-4: work_thread returns replyChannelId=null & canReply=false (since /channels/:id/messages rejects work_thread with 400)
    const wtBody = (await wtRes.json()) as { canReply: boolean; replyChannelId: string | null }
    expect(wtBody.replyChannelId).toBeNull()
    expect(wtBody.canReply).toBe(false)

    // Bug #3 & #4: invalid cursor/limit return 400; forum post task routes replyChannelId -> threadChannelId;
    // newest-first cursor pagination returns newest page -> older page with 0 duplicates, hydrated attachments, embeds, and replyTo previews
    expect((await req.human("GET", "/api/community/bots/tasks/msg_1?before=badcursor", { env })).status).toBe(400)
    expect((await req.human("GET", "/api/community/bots/tasks/msg_1?limit=0", { env })).status).toBe(400)

    // Forum post task WITH child thread -> replyChannelId === th_post & canReply === true
    // Also verifies: P0-1 H12 (strips pii_redactions & bot_trigger_request), P1-3 (batch-hydrates cross-page replyToId), P1-5 (clientNonce only for viewer)
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_forum", channelId: "ch_forum", authorId: "owner_1", authorName: "Owner", authorImage: null, authorAvatarVersion: 0, content: "Forum post task", type: "default", seq: 10,
      replyToId: "msg_parent", clientNonce: "viewer-nonce-1",
      embeds: JSON.stringify([
        { title: "Spec" },
        { kind: "pii_redactions", items: [{ filterName: "SecretKey" }] },
        { kind: "bot_trigger_request", payload: { id: "bt1" } },
      ]),
      deletedAt: null, createdAt: "2026-12-22T00:50:00.000Z",
    })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_forum", name: "roadmap", type: "forum", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{ botId: "bot_1", note: "Drafting", blocked: 0, createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:05:00.000Z" }],
      doneEvents: [],
      ownerDoneHit: false,
      events: [{ id: "ev_1", botId: "bot_1", kind: "marked", note: "Started", createdAt: "2026-12-22T01:00:00.000Z" }],
      hasMoreEvents: false,
      directReplies: [],
      threadReplies: [
        { id: "tr_1", channelId: "th_post", authorId: "owner_1", content: "First post reply", type: "default", seq: 1, replyToId: null, clientNonce: "n_owner_reply", embeds: null, createdAt: "2026-12-22T01:01:00.000Z", hasAttachments: false, authorName: "Owner", authorImage: null, authorAvatarVersion: 0 },
        { id: "tr_2", channelId: "th_post", authorId: "bot_1", content: "Second post reply", type: "default", seq: 2, replyToId: "tr_old_page", clientNonce: "other-author-nonce", embeds: JSON.stringify([{ url: "https://alook.ai" }, { kind: "pii_redactions", items: [{ filterName: "BotSecret" }] }]), createdAt: "2026-12-22T01:02:00.000Z", hasAttachments: true, authorName: "Alli", authorImage: null, authorAvatarVersion: 0 },
      ],
      hasMoreThreadReplies: false,
      threadChannelId: "th_post",
      threadArchived: false,
      sourceHasAttachments: false,
      sourceAttachments: [],
      sourceReplyTo: { id: "msg_parent", channelId: "ch_forum", authorId: "owner_1", authorName: "Owner", content: "Parent context" },
    })
    q.communityAttachment.listByMessageIds.mockResolvedValueOnce([
      { id: "att_1", messageId: "tr_2", targetId: "th_post", filename: "shot.png", r2Key: "k/shot.png", contentType: "image/png", size: 2048, width: 320, height: 200 },
    ])
    q.communityMessage.getMessagesByIdsInChannels.mockResolvedValueOnce([
      { id: "tr_old_page", channelId: "th_post", authorId: "owner_1", authorName: "Owner", content: "Older thread reply", deletedAt: null },
    ])
    const forumPage1Res = await req.human("GET", "/api/community/bots/tasks/msg_forum?limit=2", { env })
    expect(forumPage1Res.status).toBe(200)
    const forumPage1 = (await forumPage1Res.json()) as {
      canReply: boolean
      replyChannelId: string | null
      threadChannelId: string | null
      hasMoreOlder: boolean
      nextBeforeCursor: string | null
      sourceMessage: { clientNonce?: string; replyTo?: { id: string }; embeds?: unknown[] }
      replies: Array<{ id: string; clientNonce?: string; replyTo?: { id: string; authorName?: string; deleted?: boolean }; attachments?: unknown[]; embeds?: unknown[] }>
      events: Array<{ id: string }>
    }
    expect(forumPage1.canReply).toBe(true)
    expect(forumPage1.replyChannelId).toBe("th_post")
    expect(forumPage1.threadChannelId).toBe("th_post")
    expect(forumPage1.hasMoreOlder).toBe(true)
    expect(forumPage1.nextBeforeCursor).toBe("2026-12-22T01:01:00.000Z|tr_1")
    expect(forumPage1.sourceMessage.clientNonce).toBe("viewer-nonce-1")
    expect(forumPage1.sourceMessage.replyTo?.id).toBe("msg_parent")
    expect(forumPage1.sourceMessage.embeds).toEqual([{ title: "Spec" }])
    expect(forumPage1.replies.map((r) => r.id)).toEqual(["tr_1", "tr_2"])
    expect(forumPage1.replies[0]!.clientNonce).toBe("n_owner_reply")
    expect(forumPage1.replies[1]!.clientNonce).toBeUndefined()
    expect(forumPage1.replies[1]!.replyTo).toEqual({ id: "tr_old_page", authorId: "owner_1", authorName: "Owner", text: "Older thread reply" })
    expect(q.communityAttachment.listByMessageIds).toHaveBeenLastCalledWith(expect.anything(), ["tr_2"])
    expect(forumPage1.replies[1]!.attachments).toHaveLength(1)
    expect(forumPage1.replies[1]!.embeds).toEqual([{ url: "https://alook.ai" }])
    expect(forumPage1.events).toEqual([])

    // P0-2: 31 hidden peer-bot events + 5 older owned-bot events -> ZERO existence side-channel and ZERO pagination deadlock!
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_hmb_page", channelId: "ch_1", authorId: "owner_1", authorName: "Owner", authorImage: null, authorAvatarVersion: 0, content: "HMB pagination", type: "default", seq: 20, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:00:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{ botId: "bot_1", note: "Working", blocked: 0, createdAt: "2026-12-22T00:01:00.000Z", updatedAt: "2026-12-22T00:05:00.000Z" }],
      doneEvents: [],
      ownerDoneHit: false,
      eventBotIds: ["bot_1", "bot_hidden_peer"],
      events: Array.from({ length: 30 }, (_, i) => ({
        id: `ev_hid_${i}`, botId: "bot_hidden_peer", kind: "progress", note: `Hidden ${i}`,
        createdAt: `2026-12-22T02:${String(i).padStart(2, "0")}:00.000Z`,
        botName: "StealthBot", botImage: null, botAvatarVersion: 0, botIsBot: true, botOwnerUserId: "u_secret", botDeletedAt: null,
      })),
      hasMoreEvents: true,
      directReplies: [], threadReplies: [], hasMoreThreadReplies: false,
      threadChannelId: null, threadArchived: false, sourceHasAttachments: false,
    })
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValueOnce(new Set(["bot_hidden_peer"]))
    q.communityBotTask.listBotTaskEventsPage.mockResolvedValueOnce({
      events: Array.from({ length: 5 }, (_, i) => ({
        id: `ev_own_${i}`, botId: "bot_1", kind: "progress", note: `Own ${i}`,
        createdAt: `2026-12-22T01:0${i}:00.000Z`,
      })),
      hasMoreEvents: false,
    })
    const hmbPageRes = await req.human("GET", "/api/community/bots/tasks/msg_hmb_page?limit=30", { env })
    expect(hmbPageRes.status).toBe(200)
    const hmbPageBody = (await hmbPageRes.json()) as { events: Array<{ id: string; botId: string }>; hasMoreOlder: boolean; nextBeforeCursor: string | null }
    expect(q.communityBotTask.listBotTaskEventsPage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      messageId: "msg_hmb_page",
      limit: 30,
      excludeBotIds: ["bot_hidden_peer"],
    }))
    expect(hmbPageBody.events.map((e) => e.id)).toEqual(["ev_own_0", "ev_own_1", "ev_own_2", "ev_own_3", "ev_own_4"])
    expect(hmbPageBody.hasMoreOlder).toBe(false)
    expect(hmbPageBody.nextBeforeCursor).toBeNull()

    // P0-1a: +1 sentinel leak regression — 1 owned event (t=10) + 1 older hidden peer event (t=05) at ?limit=1 -> hasMoreOlder MUST be false!
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_hmb_sentinel", channelId: "ch_1", authorId: "owner_1", authorName: "Owner", authorImage: null, authorAvatarVersion: 0, content: "Sentinel test", type: "default", seq: 21, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:00:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{ botId: "bot_1", note: "Working", blocked: 0, createdAt: "2026-12-22T00:01:00.000Z", updatedAt: "2026-12-22T00:05:00.000Z" }],
      doneEvents: [], ownerDoneHit: false,
      eventBotIds: ["bot_1", "bot_hidden_sentinel"],
      events: [{ id: "ev_own_new", botId: "bot_1", kind: "progress", note: "Own", createdAt: "2026-12-22T00:10:00.000Z" }],
      hasMoreEvents: true,
      directReplies: [], threadReplies: [], hasMoreThreadReplies: false,
      threadChannelId: null, threadArchived: false, sourceHasAttachments: false,
    })
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([
      { id: "bot_hidden_sentinel", name: "SentinelBot", image: null, avatarVersion: 0, isBot: true, ownerUserId: "u_secret", deletedAt: null },
    ])
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValueOnce(new Set(["bot_hidden_sentinel"]))
    q.communityBotTask.listBotTaskEventsPage.mockResolvedValueOnce({
      events: [{ id: "ev_own_new", botId: "bot_1", kind: "progress", note: "Own", createdAt: "2026-12-22T00:10:00.000Z" }],
      hasMoreEvents: false,
    })
    const sentinelRes = await req.human("GET", "/api/community/bots/tasks/msg_hmb_sentinel?limit=1", { env })
    expect(sentinelRes.status).toBe(200)
    expect(await sentinelRes.json()).toMatchObject({
      events: [{ id: "ev_own_new" }],
      hasMoreOlder: false,
      nextBeforeCursor: null,
    })

    // P0-1b: >4 distinct hidden peer bots resolved in ONE shot -> 1 single SQL re-fetch, zero deadlock!
    const sixHiddenIds = ["hid_1", "hid_2", "hid_3", "hid_4", "hid_5", "hid_6"]
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_hmb_six", channelId: "ch_1", authorId: "owner_1", authorName: "Owner", authorImage: null, authorAvatarVersion: 0, content: "Six hidden", type: "default", seq: 22, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:00:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{ botId: "bot_1", note: "Working", blocked: 0, createdAt: "2026-12-22T00:01:00.000Z", updatedAt: "2026-12-22T00:05:00.000Z" }],
      doneEvents: [], ownerDoneHit: false,
      eventBotIds: ["bot_1", ...sixHiddenIds],
      events: sixHiddenIds.map((id, i) => ({ id: `ev_${id}`, botId: id, kind: "progress", note: "H", createdAt: `2026-12-22T02:0${i}:00.000Z` })),
      hasMoreEvents: true,
      directReplies: [], threadReplies: [], hasMoreThreadReplies: false,
      threadChannelId: null, threadArchived: false, sourceHasAttachments: false,
    })
    q.user.getUsersByIdsInternal.mockResolvedValueOnce(
      sixHiddenIds.map((id) => ({ id, name: id, image: null, avatarVersion: 0, isBot: true, ownerUserId: "u_secret", deletedAt: null })),
    )
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValueOnce(new Set(sixHiddenIds))
    q.communityBotTask.listBotTaskEventsPage.mockClear()
    q.communityBotTask.listBotTaskEventsPage.mockResolvedValueOnce({
      events: [{ id: "ev_own_only", botId: "bot_1", kind: "progress", note: "Visible", createdAt: "2026-12-22T01:00:00.000Z" }],
      hasMoreEvents: false,
    })
    const sixHiddenRes = await req.human("GET", "/api/community/bots/tasks/msg_hmb_six?limit=6", { env })
    expect(sixHiddenRes.status).toBe(200)
    expect(q.communityBotTask.listBotTaskEventsPage).toHaveBeenCalledTimes(1)
    expect(q.communityBotTask.listBotTaskEventsPage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      excludeBotIds: sixHiddenIds,
    }))
    expect(await sixHiddenRes.json()).toMatchObject({
      events: [{ id: "ev_own_only" }],
      hasMoreOlder: false,
      nextBeforeCursor: null,
    })

    // P2-1: Archived parent forum channel disables reply even when child thread itself is not archived
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_arch_forum", channelId: "ch_forum_arch", authorId: "owner_1", authorName: "Owner", authorImage: null, authorAvatarVersion: 0, content: "Archived forum", type: "default", seq: 12, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:50:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_forum_arch", name: "old-roadmap", type: "forum", serverId: "srv_1", parentChannelId: null, archived: true }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{ botId: "bot_1", note: "Working", blocked: 0, createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:05:00.000Z" }],
      doneEvents: [], ownerDoneHit: false, eventBotIds: ["bot_1"], events: [], hasMoreEvents: false,
      directReplies: [], threadReplies: [], hasMoreThreadReplies: false,
      threadChannelId: "th_unarchived", threadArchived: false, sourceHasAttachments: false,
    })
    expect(await (await req.human("GET", "/api/community/bots/tasks/msg_arch_forum", { env })).json()).toMatchObject({
      replyChannelId: "th_unarchived",
      canReply: false,
    })

    // P1-1: Same-millisecond pagination uses strict binary total order (createdAt DESC, id DESC) — zero dropped rows across "z", "a", "B"!
    const sameMs = "2026-12-22T03:00:00.000Z"
    const sameMsReplies = [
      { id: "a", channelId: "ch_1", authorId: "owner_1", content: "a", type: "default", seq: 3, replyToId: "msg_same_ms", createdAt: sameMs, hasAttachments: false, authorName: "Owner", authorImage: null, authorAvatarVersion: 0 },
      { id: "B", channelId: "ch_1", authorId: "owner_1", content: "B", type: "default", seq: 2, replyToId: "msg_same_ms", createdAt: sameMs, hasAttachments: false, authorName: "Owner", authorImage: null, authorAvatarVersion: 0 },
      { id: "z", channelId: "ch_1", authorId: "owner_1", content: "z", type: "default", seq: 1, replyToId: "msg_same_ms", createdAt: sameMs, hasAttachments: false, authorName: "Owner", authorImage: null, authorAvatarVersion: 0 },
    ]
    const collectedSameMsIds: string[] = []
    let cursor: string | null = null
    for (let p = 0; p < 3; p += 1) {
      q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_same_ms", channelId: "ch_1", authorId: "owner_1", authorName: "Owner", authorImage: null, authorAvatarVersion: 0, content: "Same ms", type: "default", seq: 0, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:00:00.000Z" })
      mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
        ok: true,
        value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
      })
      q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
        activeMarks: [{ botId: "bot_1", note: "Working", blocked: 0, createdAt: "2026-12-22T00:01:00.000Z", updatedAt: "2026-12-22T00:05:00.000Z" }],
        doneEvents: [], ownerDoneHit: false, events: [], hasMoreEvents: false,
        directReplies: sameMsReplies, threadReplies: [], hasMoreThreadReplies: false,
        threadChannelId: null, threadArchived: false, sourceHasAttachments: false,
      })
      const url = cursor ? `/api/community/bots/tasks/msg_same_ms?limit=1&before=${encodeURIComponent(cursor)}` : "/api/community/bots/tasks/msg_same_ms?limit=1"
      const res = await req.human("GET", url, { env })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { replies: Array<{ id: string }>; nextBeforeCursor: string | null }
      collectedSameMsIds.push(...body.replies.map((r) => r.id))
      cursor = body.nextBeforeCursor
    }
    // Binary UTF-16 order: "z" (122) > "a" (97) > "B" (66)
    expect(collectedSameMsIds).toEqual(["z", "a", "B"])
    expect(cursor).toBeNull()

    // Page 2 using nextBeforeCursor returns older event ev_1 with hasMoreOlder=false
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_forum", channelId: "ch_forum", authorId: "owner_1", authorName: "Owner", authorImage: null, authorAvatarVersion: 0, content: "Forum post task", type: "default", seq: 10, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:50:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_forum", name: "roadmap", type: "forum", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{ botId: "bot_1", note: "Drafting", blocked: 0, createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:05:00.000Z" }],
      doneEvents: [],
      events: [{ id: "ev_1", botId: "bot_1", kind: "marked", note: "Started", createdAt: "2026-12-22T01:00:00.000Z" }],
      hasMoreEvents: false,
      directReplies: [],
      threadReplies: [],
      hasMoreThreadReplies: false,
      threadChannelId: "th_post",
      threadArchived: false,
      sourceHasAttachments: false,
    })
    const forumPage2Res = await req.human("GET", `/api/community/bots/tasks/msg_forum?limit=2&before=${encodeURIComponent(forumPage1.nextBeforeCursor!)}`, { env })
    expect(forumPage2Res.status).toBe(200)
    const forumPage2 = (await forumPage2Res.json()) as { hasMoreOlder: boolean; nextBeforeCursor: string | null; replies: unknown[]; events: Array<{ id: string }> }
    expect(forumPage2.hasMoreOlder).toBe(false)
    expect(forumPage2.nextBeforeCursor).toBeNull()
    expect(forumPage2.replies).toEqual([])
    expect(forumPage2.events.map((e) => e.id)).toEqual(["ev_1"])

    // P2-2: Reject 404 when no active owned bot exists in byBot (e.g. stale ownerDoneHit from an unbound bot + visible peer bot)
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_unbound_only", channelId: "ch_1", authorId: "owner_1", authorName: "Owner", authorImage: null, authorAvatarVersion: 0, content: "Unbound bot task", type: "default", seq: 25, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:50:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{
        botId: "peer_visible", note: "Peer working", blocked: 0,
        createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:05:00.000Z",
        botName: "PeerBot", botImage: null, botAvatarVersion: 0, botIsBot: true, botOwnerUserId: "u_other", botDeletedAt: null,
      }],
      doneEvents: [],
      ownerDoneHit: true,
      eventBotIds: [],
      events: [],
      hasMoreEvents: false,
      directReplies: [],
      threadReplies: [],
      hasMoreThreadReplies: false,
      threadChannelId: null,
      threadArchived: false,
      sourceHasAttachments: false,
    })
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValueOnce(new Set())
    expect((await req.human("GET", "/api/community/bots/tasks/msg_unbound_only", { env })).status).toBe(404)

    // Forum post task WITHOUT child thread -> replyChannelId=null & canReply=false
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_forum_nothread", channelId: "ch_forum", authorId: "owner_1", authorName: "Owner", authorImage: null, authorAvatarVersion: 0, content: "Orphan forum opener", type: "default", seq: 11, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:50:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_forum", name: "roadmap", type: "forum", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{ botId: "bot_1", note: "Working", blocked: 0, createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:05:00.000Z" }],
      doneEvents: [], events: [], hasMoreEvents: false, directReplies: [], threadReplies: [], hasMoreThreadReplies: false,
      threadChannelId: null, threadArchived: false, sourceHasAttachments: false,
    })
    const noThreadRes = await req.human("GET", "/api/community/bots/tasks/msg_forum_nothread", { env })
    expect(noThreadRes.status).toBe(200)
    expect(await noThreadRes.json()).toMatchObject({ canReply: false, replyChannelId: null, threadChannelId: null, threadArchived: false })

    // Hidden foreign bot authors on sourceMessage and replies normalize to human /api/community/users/:id/avatar?v=N
    // (zero /api/community/bots/ leak and zero fallback-initial existence oracle)
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_hid_src", channelId: "ch_1", authorId: "bot_hidden_src",
      authorName: "HiddenSrc", authorImage: "/api/community/bots/bot_hidden_src/avatar?v=2", authorAvatarVersion: 2,
      content: "Hidden bot opener", type: "default", seq: 50, replyToId: null, deletedAt: null,
      createdAt: "2026-12-22T02:00:00.000Z",
    })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{ botId: "bot_1", note: "Working", blocked: 0, createdAt: "2026-12-22T02:01:00.000Z", updatedAt: "2026-12-22T02:01:00.000Z" }],
      doneEvents: [], ownerDoneHit: false, events: [], hasMoreEvents: false,
      directReplies: [{
        id: "r_hid", channelId: "ch_1", authorId: "bot_hidden_reply", content: "Hidden reply",
        type: "default", seq: 51, replyToId: "msg_hid_src", createdAt: "2026-12-22T02:02:00.000Z",
        authorName: "HiddenReply", authorImage: "/api/community/bots/bot_hidden_reply/avatar?v=4",
        authorAvatarVersion: 4, hasAttachments: false,
      }],
      threadReplies: [], hasMoreThreadReplies: false, threadChannelId: null, threadArchived: false, sourceHasAttachments: false,
    })
    const hidDetailRes = await req.human("GET", "/api/community/bots/tasks/msg_hid_src", { env })
    expect(hidDetailRes.status).toBe(200)
    const hidBody = (await hidDetailRes.json()) as {
      sourceMessage: Record<string, unknown>
      replies: Array<Record<string, unknown>>
    }
    expect(hidBody.sourceMessage.authorAvatar).toBe("/api/community/users/bot_hidden_src/avatar?v=2")
    expect(hidBody.replies[0]?.authorAvatar).toBe("/api/community/users/bot_hidden_reply/avatar?v=4")
    expect("authorIsBot" in hidBody.sourceMessage).toBe(false)
    expect("authorIsBot" in (hidBody.replies[0] ?? {})).toBe(false)

    // Text channel unarchived + child side thread archived -> canReply=true (main channel open) & threadArchived=true
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_arch_thread", channelId: "ch_1", authorId: "owner_1", authorName: "Owner", authorImage: null, authorAvatarVersion: 0, content: "Text task with archived side thread", type: "default", seq: 30, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:50:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{ botId: "bot_1", note: "Working", blocked: 0, createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:05:00.000Z" }],
      doneEvents: [], events: [], hasMoreEvents: false, directReplies: [], threadReplies: [], hasMoreThreadReplies: false,
      threadChannelId: "th_archived", threadArchived: true, sourceHasAttachments: false,
    })
    const archThreadRes = await req.human("GET", "/api/community/bots/tasks/msg_arch_thread", { env })
    expect(archThreadRes.status).toBe(200)
    expect(await archThreadRes.json()).toMatchObject({
      canReply: true,
      replyChannelId: "ch_1",
      threadChannelId: "th_archived",
      threadArchived: true,
    })

    // P2-1 + P2-7: Hide-My-Bots on blockedBy & hidden peer blocked marks across GET /tasks and GET /tasks/:messageId
    // (a) Hidden peer bot's blocked mark & its blockedBy are stripped AND never queried in getUsersByIdsInternal;
    // (b) Visible blocker pointing to a hidden bot normalizes /api/community/bots/:id/avatar -> /api/community/users/:id/avatar with 0 isBot / #NNNN leak.
    q.user.getUsersByIdsInternal.mockClear()
    q.communityAgentInbox.listAccessVisibleAnchorScopeForUser.mockResolvedValueOnce({ anchorChannelIds: ["ch_1"] })
    q.communityBotTask.listOwnerBotTaskData.mockResolvedValueOnce({
      activeMarks: [{
        botId: "bot_1", channelId: "ch_1", messageId: "msg_hmb", note: "Waiting on hidden bot",
        blocked: 1, blockedBy: '["bot_hidden_blocker"]', createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:05:00.000Z",
        channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        messageSeq: 60, messageContent: "Hide my bots blocker test", messageCreatedAt: "2026-12-22T00:50:00.000Z",
      }],
      activePeerMarks: [{
        botId: "peer_hidden", messageId: "msg_hmb", note: "Hidden peer blocked",
        blocked: 1, blockedBy: '["u_secret_blocker"]', createdAt: "2026-12-22T01:01:00.000Z", updatedAt: "2026-12-22T01:06:00.000Z",
      }],
      recentDoneEvents: [],
      activeDoneParticipants: [],
    })
    q.user.getUsersByIdsInternal
      .mockResolvedValueOnce([{ id: "peer_hidden", name: "SecretPeer", image: null, avatarVersion: 0, isBot: true, ownerUserId: "u_other", deletedAt: null }])
      .mockResolvedValueOnce([{ id: "bot_hidden_blocker", name: "GhostBot", discriminator: "8888", image: "/api/community/bots/bot_hidden_blocker/avatar?v=3", avatarVersion: 3, isBot: true, ownerUserId: "u_other", deletedAt: null }])
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValueOnce(new Set(["peer_hidden"]))
    const hmbListRes = await req.human("GET", "/api/community/bots/tasks", { env })
    expect(hmbListRes.status).toBe(200)
    const hmbListJson = await hmbListRes.json() as { tasks: Array<{ participants: Array<{ botId: string }>; blockedBy?: Array<Record<string, unknown>> }> }
    expect(hmbListJson.tasks[0]?.participants.map((p) => p.botId)).toEqual(["bot_1"])
    expect(hmbListJson.tasks[0]?.blockedBy).toEqual([{
      id: "bot_hidden_blocker",
      name: "GhostBot",
      avatar: "/api/community/users/bot_hidden_blocker/avatar?v=3",
    }])
    expect(JSON.stringify(hmbListJson)).not.toContain("u_secret_blocker")
    expect(JSON.stringify(hmbListJson)).not.toContain("isBot")
    expect(JSON.stringify(hmbListJson)).not.toContain("#8888")
    // Verify u_secret_blocker (from hidden peer mark) was NEVER passed to getUsersByIdsInternal (P2-7)
    expect(q.user.getUsersByIdsInternal).not.toHaveBeenCalledWith(expect.anything(), expect.arrayContaining(["u_secret_blocker"]))

    // P2-7 detail: off-page older 'blocked' event's blockedBy ID is NOT hydrated when sliced to limit=1
    q.user.getUsersByIdsInternal.mockClear()
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_hmb", channelId: "ch_1", authorId: "owner_1", authorName: "Owner",
      authorImage: null, authorAvatarVersion: 0, content: "Hide my bots blocker test",
      type: "default", seq: 60, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:50:00.000Z",
    })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [
        { botId: "bot_1", note: "Running", blocked: 0, blockedBy: null, createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:10:00.000Z" },
        { botId: "peer_hidden", note: "Hidden blocked", blocked: 1, blockedBy: '["u_secret_blocker"]', createdAt: "2026-12-22T01:01:00.000Z", updatedAt: "2026-12-22T01:06:00.000Z", botName: "SecretPeer", botImage: null, botAvatarVersion: 0, botIsBot: true, botOwnerUserId: "u_other", botDeletedAt: null },
      ],
      doneEvents: [],
      eventBotIds: ["bot_1"],
      events: [
        { id: "ev_old_blocked", botId: "bot_1", kind: "blocked", note: "Old block", blockedBy: '["u_offpage_blocker"]', createdAt: "2026-12-22T01:01:00.000Z" },
        { id: "ev_new_resumed", botId: "bot_1", kind: "resumed", note: "Resumed", blockedBy: null, createdAt: "2026-12-22T01:10:00.000Z" },
      ],
      hasMoreEvents: false,
      directReplies: [],
      threadReplies: [],
      hasMoreThreadReplies: false,
      threadChannelId: null,
      threadArchived: false,
      sourceHasAttachments: false,
    })
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValueOnce(new Set(["peer_hidden"]))
    const detailSlicedRes = await req.human("GET", "/api/community/bots/tasks/msg_hmb?limit=1", { env })
    expect(detailSlicedRes.status).toBe(200)
    expect(q.user.getUsersByIdsInternal).not.toHaveBeenCalled()

    // Concurrent event deletion between Wave 2 and Wave 4 lets an older reply with attachment slide into sliced page -> delta-hydrated
    q.communityAttachment.listByMessageIds.mockClear()
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_race_reply", channelId: "ch_1", authorId: "owner_1", authorName: "Owner",
      authorImage: null, authorAvatarVersion: 0, content: "Race task",
      type: "default", seq: 75, replyToId: null, deletedAt: null, createdAt: "2026-12-22T02:00:00.000Z",
    })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{ botId: "bot_1", note: "Running", blocked: 0, blockedBy: null, createdAt: "2026-12-22T02:01:00.000Z", updatedAt: "2026-12-22T02:05:00.000Z" }],
      doneEvents: [], eventBotIds: ["bot_1", "peer_hidden"],
      events: [
        { id: "ev_own_gone", botId: "bot_1", kind: "progress", note: "Disappears before Wave 4", createdAt: "2026-12-22T02:09:00.000Z" },
        { id: "ev_hid_1", botId: "peer_hidden", kind: "progress", note: "Hidden", createdAt: "2026-12-22T02:10:00.000Z", botName: "Stealth", botImage: null, botAvatarVersion: 0, botIsBot: true, botOwnerUserId: "u_secret", botDeletedAt: null },
      ],
      hasMoreEvents: true,
      directReplies: [{ id: "r_slide", channelId: "ch_1", authorId: "owner_1", content: "Slides in", type: "default", seq: 76, replyToId: "msg_race_reply", createdAt: "2026-12-22T02:08:00.000Z", hasAttachments: true, authorName: "Owner", authorImage: null, authorAvatarVersion: 0 }],
      threadReplies: [], hasMoreThreadReplies: false, threadChannelId: null, threadArchived: false, sourceHasAttachments: false, sourceAttachments: [], sourceReplyTo: null,
    })
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValueOnce(new Set(["peer_hidden"]))
    q.communityBotTask.listBotTaskEventsPage.mockResolvedValueOnce({ events: [], hasMoreEvents: false })
    q.communityAttachment.listByMessageIds.mockResolvedValueOnce([
      { id: "att_slide", messageId: "r_slide", targetId: "ch_1", filename: "slide.png", r2Key: "k/slide.png", contentType: "image/png", size: 512, width: 50, height: 50 },
    ])
    const raceRes = await req.human("GET", "/api/community/bots/tasks/msg_race_reply?limit=1", { env })
    expect(raceRes.status).toBe(200)
    expect(q.communityAttachment.listByMessageIds).toHaveBeenCalledWith(expect.anything(), ["r_slide"])
    expect(await raceRes.json()).toMatchObject({
      replies: [{ id: "r_slide", attachments: [expect.objectContaining({ id: "att_slide", name: "slide.png" })] }],
    })
  })
})
