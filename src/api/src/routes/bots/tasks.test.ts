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
      ok: true, channelId: "ch_1", messageId: "msg_1", authorId: "owner_1", authorIsVisibleBot: false,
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

    // Populated multi-bot list (owned bots only): owner human, other human teammate, and bot-authored blockedBy-owner
    q.communityBot.listBotsForOwner.mockResolvedValue([
      { id: "bot_1", name: "Alli", image: null, avatarVersion: 0 },
      { id: "bot_2", name: "Sam", image: null, avatarVersion: 0 },
    ])
    q.communityAgentInbox.listAccessVisibleAnchorScopeForUser.mockResolvedValue({ anchorChannelIds: ["ch_1"] })
    const longLine = "A".repeat(300)
    q.communityBotTask.listOwnerBotTaskData.mockResolvedValue({
      activeMarks: [
        {
          botId: "bot_1", channelId: "ch_1", messageId: "msg_1", messageAuthorIsVisibleBot: 0, note: longLine, blocked: 1, blockedBy: '["owner_1"]',
          createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:10:00.000Z",
          messageContent: `${longLine}\nDetails`, messageSeq: 41, messageCreatedAt: "2026-12-22T00:55:00.000Z",
          authorId: "owner_1", authorName: "Gus", authorImage: "avatar:beam:Gus", authorAvatarVersion: 0,
          channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
        {
          botId: "bot_2", channelId: "ch_1", messageId: "msg_2", messageAuthorIsVisibleBot: 0, note: null, blocked: 0, hold: 0,
          createdAt: "2026-12-22T01:02:00.000Z", updatedAt: null,
          messageContent: "   ", messageSeq: 42, messageCreatedAt: "2026-12-22T01:00:00.000Z",
          channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
        {
          botId: "bot_1", channelId: "ch_1", messageId: "msg_hold", messageAuthorIsVisibleBot: 0, note: "Deferred to Q2", blocked: 0, hold: 1, holdBy: '["owner_1"]',
          createdAt: "2026-12-22T01:01:00.000Z", updatedAt: "2026-12-22T01:09:00.000Z",
          messageContent: [
            "<!-- hidden -->",
            '||secret|| [[> #7 "ship"]] @Alice#1234 [alook-ui](x) $$a + b$$',
            "Second line",
          ].join("\n"),
          messageSeq: 43,
          messageCreatedAt: "2026-12-22T00:59:00.000Z",
          authorId: "u_nina", authorName: null, authorImage: null, authorAvatarVersion: null,
          channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
        {
          botId: "bot_1", channelId: "ch_1", messageId: "msg_bot_blk_owner", messageAuthorIsVisibleBot: 1, note: "Need owner OK", blocked: 1, blockedBy: '["owner_1"]',
          createdAt: "2026-12-22T01:00:30.000Z", updatedAt: "2026-12-22T01:09:30.000Z",
          messageContent: "Bot message needing owner", messageSeq: 44, messageCreatedAt: "2026-12-22T00:58:00.000Z",
          authorId: "bot_2", authorName: "Sam", authorImage: null, authorAvatarVersion: 0,
          channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
        // Defense-in-depth JS filter: visible-bot running/hold/blocked-by-other and foreign bot rows are strictly dropped
        {
          botId: "bot_1", channelId: "ch_1", messageId: "msg_bot_run", messageAuthorIsVisibleBot: 1, note: "Bot running", blocked: 0, hold: 0,
          createdAt: "2026-12-22T01:03:00.000Z", updatedAt: "2026-12-22T01:08:00.000Z",
          messageContent: "Should be excluded", messageSeq: 45, messageCreatedAt: "2026-12-22T00:57:00.000Z",
          channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
        {
          botId: "bot_1", channelId: "ch_1", messageId: "msg_bot_blk_other", messageAuthorIsVisibleBot: 1, note: "Blocked by other", blocked: 1, blockedBy: '["owner_1_extra"]',
          createdAt: "2026-12-22T01:03:30.000Z", updatedAt: "2026-12-22T01:08:30.000Z",
          messageContent: "Prefix mismatch must be excluded", messageSeq: 46, messageCreatedAt: "2026-12-22T00:57:30.000Z",
          channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
        {
          botId: "bot_foreign_peer", channelId: "ch_1", messageId: "msg_1", messageAuthorIsVisibleBot: 0, note: "Foreign peer", blocked: 0, hold: 0,
          createdAt: "2026-12-22T01:03:00.000Z", updatedAt: "2026-12-22T01:07:00.000Z",
          messageContent: "Human task", messageSeq: 41, messageCreatedAt: "2026-12-22T00:55:00.000Z",
          channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
      ],
      recentDoneEvents: [
        {
          botId: "bot_2", channelId: "ch_1", messageId: "msg_1", messageAuthorIsVisibleBot: 0, note: "QA complete",
          createdAt: "2026-12-22T01:08:00.000Z", messageContent: "Owner task", messageSeq: 41,
          messageCreatedAt: "2026-12-22T00:55:00.000Z", channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
        {
          botId: "bot_1", channelId: "ch_1", messageId: "msg_3", messageAuthorIsVisibleBot: 0, note: "Shipped",
          createdAt: "2026-12-22T00:40:00.000Z", messageContent: "Completed human task", messageSeq: 39,
          messageCreatedAt: "2026-12-22T00:10:00.000Z", channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
        {
          botId: "bot_1", channelId: "ch_1", messageId: "msg_bot_done", messageAuthorIsVisibleBot: 1, note: "Visible-bot done excluded",
          createdAt: "2026-12-22T00:45:00.000Z", messageContent: "Bot done", messageSeq: 47,
          messageCreatedAt: "2026-12-22T00:15:00.000Z", channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
      ],
    })

    q.user.getUsersByIdsInternal.mockResolvedValueOnce([
      { id: "owner_1", name: "Gus", discriminator: "1813", image: null, avatarVersion: 0, isBot: false, deletedAt: null },
    ])

    const listRes = await req.human("GET", "/api/community/bots/tasks", { env })
    expect(listRes.status).toBe(200)
    // Zero peer-bot resolution or Hide-My-Bots calls on owned-only Tasks!
    expect(q.communityUserProfile.resolveHiddenBotIds).not.toHaveBeenCalled()
    expect(q.user.getUsersByIdsInternal).toHaveBeenCalledTimes(1)
    expect(q.user.getUsersByIdsInternal).toHaveBeenCalledWith(expect.anything(), ["owner_1"])
    const listBody = (await listRes.json()) as {
      tasks: Array<{
        id: string
        status: string
        title: string
        latestNote: string | null
        author?: Record<string, unknown>
        blockedBy?: Array<Record<string, unknown>>
        holdBy?: Array<Record<string, unknown>>
        participants: Array<{
          botId: string
          status: string
          blockedBy?: Array<Record<string, unknown>>
          holdBy?: Array<Record<string, unknown>>
        }>
      }>
    }
    expect(listBody.tasks.map((t) => [t.id, t.status])).toEqual([
      ["msg_1", "blocked"],
      ["msg_bot_blk_owner", "blocked"],
      ["msg_2", "running"],
      ["msg_hold", "hold"],
      ["msg_3", "done"],
    ])
    // Source message author hydrated cleanly from existing join with ZERO isBot or #NNNN leak
    expect(listBody.tasks[0]!.author).toEqual({
      id: "owner_1",
      name: "Gus",
      avatar: "avatar:beam:Gus",
    })
    expect("isBot" in listBody.tasks[0]!.author!).toBe(false)
    expect("discriminator" in listBody.tasks[0]!.author!).toBe(false)
    expect(listBody.tasks[1]!.author).toEqual({ id: "bot_2", name: "Sam", avatar: "S" })
    expect(listBody.tasks[2]!.author).toBeUndefined()
    expect(listBody.tasks[3]!.author).toEqual({ id: "u_nina", name: "Unknown", avatar: "U" })
    // Hydrated blockedBy & holdBy on tasks & participants with ZERO isBot or #NNNN discriminator leak
    expect(listBody.tasks[0]!.blockedBy).toEqual([{ id: "owner_1", name: "Gus", avatar: "G" }])
    expect(listBody.tasks[0]!.participants[0]!.blockedBy).toEqual([{ id: "owner_1", name: "Gus", avatar: "G" }])
    expect(listBody.tasks[3]!.holdBy).toEqual([{ id: "owner_1", name: "Gus", avatar: "G" }])
    expect(listBody.tasks[3]!.participants[0]!.holdBy).toEqual([{ id: "owner_1", name: "Gus", avatar: "G" }])
    expect("isBot" in listBody.tasks[3]!.holdBy![0]!).toBe(false)
    expect("discriminator" in listBody.tasks[3]!.holdBy![0]!).toBe(false)
    expect("isBot" in listBody.tasks[0]!.blockedBy![0]!).toBe(false)
    expect("discriminator" in listBody.tasks[0]!.blockedBy![0]!).toBe(false)
    expect(listBody.tasks[0]!.title.length).toBeLessThanOrEqual(120)
    expect(listBody.tasks[0]!.latestNote!.length).toBeLessThanOrEqual(280)
    expect(listBody.tasks[2]!.title).toBe("Untitled task")
    expect(listBody.tasks[3]!.title).toBe("[Spoiler] “ship” @Alice Math: a + b")
    // Owned bots ONLY: bot_1 (blocked) + bot_2 (done via recentDoneEvents); foreign peer excluded
    expect(listBody.tasks[0]!.participants.map((p) => [p.botId, p.status])).toEqual([["bot_1", "blocked"], ["bot_2", "done"]])
    expect(listBody.tasks[0]!.participants.some((p) => p.botId === "bot_foreign_peer")).toBe(false)

    // Bot-token rejection: human-only endpoint rejects bot runner keys (401) even with valid contract header
    expect((await req.bot("GET", "/api/community/bots/tasks", {
      env,
      headers: { "X-Alook-Community-Contract": String(BUSINESS_SCHEMA_VERSION) },
    })).status).toBe(401)

    // Detail: 404 when deleted/missing
    q.communityMessage.getMessage.mockResolvedValueOnce(null)
    expect((await req.human("GET", "/api/community/bots/tasks/missing", { env })).status).toBe(404)

    // P0-1: 404 (not 403) when owner lacks channel access -> zero cross-channel existence oracle
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_secret", channelId: "ch_secret", authorId: "u_other", authorIsVisibleBot: 0, content: "secret", type: "default", seq: 1, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:00:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({ ok: false, status: 403, error: "forbidden" })
    expect((await req.human("GET", "/api/community/bots/tasks/msg_secret", { env })).status).toBe(404)

    // Visible bot-authored message with running/hold/blocked-by-other/done mark -> 404 on detail!
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_bot_run", channelId: "ch_1", authorId: "bot_2", authorIsVisibleBot: 1, authorName: "Sam", authorImage: null, authorAvatarVersion: 0, content: "Bot msg", type: "default", seq: 3, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:00:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [
        { botId: "bot_1", note: "Running", blocked: 0, hold: 0, blockedBy: null, createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:05:00.000Z" },
        { botId: "bot_2", note: "Blocked by someone else", blocked: 1, hold: 0, blockedBy: '["u_other"]', createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:05:00.000Z" },
      ],
      doneEvents: [{ id: "e_d", botId: "bot_1", note: "Done", createdAt: "2026-12-22T01:06:00.000Z" }],
      events: [],
      directReplies: [], threadReplies: [], threadArchived: false, sourceHasAttachments: false,
    })
    expect((await req.human("GET", "/api/community/bots/tasks/msg_bot_run", { env })).status).toBe(404)
    expect(q.communityBotTask.getOwnerBotTaskDetailData).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ includeDoneEvents: false }),
    )

    // Other human teammate (or hidden foreign bot) message marked running by owned bot -> 200 on detail!
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_teammate_human", channelId: "ch_1", authorId: "u_other", authorIsVisibleBot: 0, authorName: "Teammate", authorImage: null, authorAvatarVersion: 0, content: "Teammate human request", type: "default", seq: 4, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:00:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{ botId: "bot_1", note: "Helping teammate", blocked: 0, hold: 0, blockedBy: null, createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:05:00.000Z" }],
      doneEvents: [],
      events: [],
      directReplies: [], threadReplies: [], threadArchived: false, sourceHasAttachments: false,
    })
    expect((await req.human("GET", "/api/community/bots/tasks/msg_teammate_human", { env })).status).toBe(200)
    expect(q.communityBotTask.getOwnerBotTaskDetailData).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ includeDoneEvents: true }),
    )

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

    // Detail: 200 hydrated with owned-bot participants only (foreign peer marks/events dropped), replies, events, blockedBy/holdBy hydration, and ZERO authorIsBot/isBot/discriminator leak
    q.user.getUsersByIdsInternal.mockClear()
    q.communityAttachment.listByMessageIds.mockClear()
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_1",
      channelId: "ch_1",
      authorId: "owner_1",
      authorName: "Gus",
      authorImage: null,
      authorAvatarVersion: 0,
      content: "Ship Phase 2",
      type: "default",
      seq: 41,
      replyToId: null,
      deletedAt: null,
      createdAt: "2026-12-22T00:55:00.000Z",
    })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [
        {
          botId: "bot_1",
          note: "Need input",
          blocked: 1,
          blockedBy: '["owner_1","u_teammate"]',
          createdAt: "2026-12-22T01:00:00.000Z",
          updatedAt: "2026-12-22T01:10:00.000Z",
        },
        { botId: "bot_foreign_peer", note: "Peer work", blocked: 0, hold: 1, blockedBy: null, holdBy: '["u_secret"]', createdAt: "2026-12-22T01:02:00.000Z", updatedAt: "2026-12-22T01:07:00.000Z" },
      ],
      doneEvents: [
        { id: "e1", botId: "bot_2", note: "QA done", createdAt: "2026-12-22T01:08:00.000Z" },
      ],
      events: [
        { id: "e1", botId: "bot_2", kind: "done", note: "QA done", blockedBy: null, createdAt: "2026-12-22T01:08:00.000Z" },
        { id: "e_peer", botId: "bot_foreign_peer", kind: "hold", note: "Foreign hold", blockedBy: '["u_secret"]', createdAt: "2026-12-22T01:09:00.000Z" },
        { id: "e2", botId: "bot_1", kind: "blocked", note: "Need input", blockedBy: '["owner_1"]', createdAt: "2026-12-22T01:10:00.000Z" },
      ],
      directReplies: [
        {
          id: "r1",
          channelId: "ch_1",
          authorId: "owner_1",
          content: "Go with A",
          type: "default",
          seq: 42,
          replyToId: "msg_1",
          createdAt: "2026-12-22T01:09:00.000Z",
          hasAttachments: false,
          authorName: "Gus",
          authorImage: null,
          authorAvatarVersion: 0,
        },
      ],
      threadReplies: [{ id: "r2", channelId: "th_1", authorId: "bot_1", content: "Thread note", type: "default", seq: 1, replyToId: null, createdAt: "2026-12-22T01:11:00.000Z", hasAttachments: false, authorName: "Alli", authorImage: null, authorAvatarVersion: 0 }],
      threadArchived: true,
      sourceHasAttachments: false,
    })
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([
      {
        id: "u_teammate",
        name: "Maya",
        discriminator: "2222",
        image: null,
        avatarVersion: 0,
        isBot: false,
        deletedAt: null,
      },
    ])

    const detailRes = await req.human("GET", "/api/community/bots/tasks/msg_1", { env })
    expect(detailRes.status).toBe(200)
    // Reuses known sourceAuthor (owner_1) without an extra D1 read; fetches only unknown teammate blocker and never u_secret
    expect(q.user.getUsersByIdsInternal).toHaveBeenCalledTimes(1)
    expect(q.user.getUsersByIdsInternal).toHaveBeenCalledWith(expect.anything(), ["u_teammate"])
    expect(q.communityAttachment.listByMessageIds).not.toHaveBeenCalled()
    expect(q.communityUserProfile.resolveHiddenBotIds).not.toHaveBeenCalled()

    const detailBody = (await detailRes.json()) as {
      task: {
        status: string
        author?: Record<string, unknown>
        blockedBy?: Array<Record<string, unknown>>
        participants: Array<{ botId: string; status: string }>
      }
      sourceMessage: Record<string, unknown>
      replies: Array<Record<string, unknown>>
      events: Array<{ id: string; botId: string; kind: string; blockedBy?: Array<Record<string, unknown>> }>
      canReply: boolean
    }
    expect(detailBody.task.status).toBe("blocked")
    expect(detailBody.task.author).toEqual({ id: "owner_1", name: "Gus", avatar: "G" })
    expect("isBot" in detailBody.task.author!).toBe(false)
    expect("discriminator" in detailBody.task.author!).toBe(false)
    expect(detailBody.task.blockedBy).toEqual([
      { id: "owner_1", name: "Gus", avatar: "G" },
      { id: "u_teammate", name: "Maya", avatar: "M" },
    ])
    expect(detailBody.events[1]!.blockedBy).toEqual([{ id: "owner_1", name: "Gus", avatar: "G" }])
    expect("isBot" in detailBody.task.blockedBy![0]!).toBe(false)
    expect("discriminator" in detailBody.task.blockedBy![0]!).toBe(false)
    expect(detailBody.task.participants.map((p) => [p.botId, p.status])).toEqual([["bot_1", "blocked"], ["bot_2", "done"]])
    expect(detailBody.task.participants.some((p) => p.botId === "bot_foreign_peer")).toBe(false)
    expect(detailBody.sourceMessage.id).toBe("msg_1")
    expect("authorIsBot" in detailBody.sourceMessage).toBe(false)
    expect(detailBody.replies.every((r) => !("authorIsBot" in r))).toBe(true)
    expect(detailBody.replies.map((r) => r.id)).toEqual(["r1", "r2"])
    expect(detailBody.events.map((e) => e.botId)).toEqual(["bot_2", "bot_1"])
    expect(detailBody.canReply).toBe(true)

    // Invalid cursor/limit return 400
    expect((await req.human("GET", "/api/community/bots/tasks/msg_1?before=badcursor", { env })).status).toBe(400)
    expect((await req.human("GET", "/api/community/bots/tasks/msg_1?limit=0", { env })).status).toBe(400)

    // Forum post task WITH child thread -> replyChannelId === th_post & canReply === true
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

    // Archived parent forum channel disables reply even when child thread itself is not archived
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_arch_forum", channelId: "ch_forum_arch", authorId: "owner_1", authorName: "Owner", authorImage: null, authorAvatarVersion: 0, content: "Archived forum", type: "default", seq: 12, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:50:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_forum_arch", name: "old-roadmap", type: "forum", serverId: "srv_1", parentChannelId: null, archived: true }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{ botId: "bot_1", note: "Working", blocked: 0, createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:05:00.000Z" }],
      doneEvents: [], events: [], hasMoreEvents: false,
      directReplies: [], threadReplies: [], hasMoreThreadReplies: false,
      threadChannelId: "th_unarchived", threadArchived: false, sourceHasAttachments: false,
    })
    expect(await (await req.human("GET", "/api/community/bots/tasks/msg_arch_forum", { env })).json()).toMatchObject({
      replyChannelId: "th_unarchived",
      canReply: false,
    })

    // Same-millisecond pagination uses strict binary total order (createdAt DESC, id DESC)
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
        doneEvents: [], events: [], hasMoreEvents: false,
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

    // Reject 404 when no owned bot exists in marks or doneEvents (only foreign peer)
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_unbound_only", channelId: "ch_1", authorId: "owner_1", authorName: "Owner", authorImage: null, authorAvatarVersion: 0, content: "Unbound bot task", type: "default", seq: 25, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:50:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{
        botId: "peer_visible", note: "Peer working", blocked: 0,
        createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:05:00.000Z",
      }],
      doneEvents: [],
      events: [],
      hasMoreEvents: false,
      directReplies: [],
      threadReplies: [],
      hasMoreThreadReplies: false,
      threadChannelId: null,
      threadArchived: false,
      sourceHasAttachments: false,
    })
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

    // Hidden-as-human bot message (authorIsVisibleBot: 0) with owned mark -> 200 and normalizes /api/community/bots/ avatar -> /api/community/users/
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_hid_src", channelId: "ch_1", authorId: "bot_hidden_src", authorIsVisibleBot: 0,
      authorName: "HiddenSrc", authorImage: "/api/community/bots/bot_hidden_src/avatar?v=2", authorAvatarVersion: 2,
      content: "Hidden bot opener", type: "default", seq: 50, replyToId: null, deletedAt: null,
      createdAt: "2026-12-22T02:00:00.000Z",
    })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{ botId: "bot_1", note: "Need owner OK", blocked: 1, blockedBy: '["owner_1"]', createdAt: "2026-12-22T02:01:00.000Z", updatedAt: "2026-12-22T02:01:00.000Z" }],
      doneEvents: [], events: [], hasMoreEvents: false,
      directReplies: [{
        id: "r_hid", channelId: "ch_1", authorId: "bot_hidden_reply", content: "Hidden reply",
        type: "default", seq: 51, replyToId: "msg_hid_src", createdAt: "2026-12-22T02:02:00.000Z",
        authorName: "HiddenReply", authorImage: "/api/community/bots/bot_hidden_reply/avatar?v=4",
        authorAvatarVersion: 4, hasAttachments: false,
      }],
      threadReplies: [], hasMoreThreadReplies: false, threadChannelId: null, threadArchived: false, sourceHasAttachments: false,
    })
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([
      { id: "owner_1", name: "Gus", discriminator: "1813", image: null, avatarVersion: 0, isBot: false, deletedAt: null },
    ])
    const hidDetailRes = await req.human("GET", "/api/community/bots/tasks/msg_hid_src", { env })
    expect(hidDetailRes.status).toBe(200)
    const hidBody = (await hidDetailRes.json()) as {
      sourceMessage: Record<string, unknown>
      replies: Array<Record<string, unknown>>
    }
    expect(hidBody.sourceMessage.authorAvatar).toBe("/api/community/users/bot_hidden_src/avatar?v=2")
    expect(hidBody.replies[0]?.authorAvatar).toBe("/api/community/users/bot_hidden_reply/avatar?v=4")
    expect("authorIsBot" in hidBody.sourceMessage).toBe(false)
    expect("authorIsVisibleBot" in hidBody.sourceMessage).toBe(false)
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

    // Visible blocker pointing to a hidden bot normalizes /api/community/bots/:id/avatar -> /api/community/users/:id/avatar with 0 isBot / #NNNN leak
    q.user.getUsersByIdsInternal.mockClear()
    q.communityAgentInbox.listAccessVisibleAnchorScopeForUser.mockResolvedValueOnce({ anchorChannelIds: ["ch_1"] })
    q.communityBotTask.listOwnerBotTaskData.mockResolvedValueOnce({
      activeMarks: [{
        botId: "bot_1", channelId: "ch_1", messageId: "msg_hmb", messageAuthorIsVisibleBot: 0, note: "Waiting on hidden bot",
        blocked: 1, blockedBy: '["bot_hidden_blocker"]', createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:05:00.000Z",
        channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        messageSeq: 60, messageContent: "Hide my bots blocker test", messageCreatedAt: "2026-12-22T00:50:00.000Z",
      }],
      recentDoneEvents: [],
    })
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([
      { id: "bot_hidden_blocker", name: "GhostBot", discriminator: "8888", image: "/api/community/bots/bot_hidden_blocker/avatar?v=3", avatarVersion: 3, isBot: true, ownerUserId: "u_other", deletedAt: null },
    ])
    const hmbListRes = await req.human("GET", "/api/community/bots/tasks", { env })
    expect(hmbListRes.status).toBe(200)
    const hmbListJson = await hmbListRes.json() as { tasks: Array<{ participants: Array<{ botId: string }>; blockedBy?: Array<Record<string, unknown>> }> }
    expect(hmbListJson.tasks[0]?.participants.map((p) => p.botId)).toEqual(["bot_1"])
    expect(hmbListJson.tasks[0]?.blockedBy).toEqual([{
      id: "bot_hidden_blocker",
      name: "GhostBot",
      avatar: "/api/community/users/bot_hidden_blocker/avatar?v=3",
    }])
    expect(JSON.stringify(hmbListJson)).not.toContain("isBot")
    expect(JSON.stringify(hmbListJson)).not.toContain("#8888")

    // Off-page older 'blocked' event's blockedBy ID is NOT hydrated when sliced to limit=1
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
      ],
      doneEvents: [],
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
    const detailSlicedRes = await req.human("GET", "/api/community/bots/tasks/msg_hmb?limit=1", { env })
    expect(detailSlicedRes.status).toBe(200)
    expect(q.user.getUsersByIdsInternal).not.toHaveBeenCalled()
  })

  it("gates appendBotTaskEvent and BOT_TASK_UPDATE WS on bot-authored messages while keeping all human-authored messages (owner + teammates)", async () => {
    const wsEvents: Array<Record<string, unknown>> = []
    const env = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.body) {
          const parsed = JSON.parse(String(init.body)) as Record<string, unknown>
          const ev = (parsed.event ?? parsed) as Record<string, unknown>
          if (ev.type === "community:bot_task.update") wsEvents.push(ev)
        }
        return Response.json({ ok: true, sent: 1 })
      }),
    })

    // (2) Other human teammate (or hidden-as-human bot) message -> writes task events AND emits BOT_TASK_UPDATE on both mark & done!
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true, channelId: "ch_1", messageId: "msg_teammate", authorId: "u_teammate", authorIsVisibleBot: false,
      channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
    })
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null)
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 0, blockedBy: null, hold: 0, holdBy: null, note: "Helping teammate", updatedAt: "2026-12-22T01:59:00.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 8, property: { type: "mark", value: true, note: "Helping teammate" } },
    })).status).toBe(200)
    expect(mockResolveMessageRefForBot).toHaveBeenLastCalledWith(
      expect.anything(),
      "bot_1",
      expect.anything(),
      expect.objectContaining({ requireSurfaceAccess: true, visibilityForUserId: "owner_1" }),
    )
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ messageId: "msg_teammate", kind: "marked" }))
    await vi.waitFor(() => expect(wsEvents).toHaveLength(1))
    expect(wsEvents[0]).toMatchObject({ type: "community:bot_task.update", messageId: "msg_teammate", state: "running" })

    q.communityBotTask.appendBotTaskEvent.mockClear()
    mockResolveMessageRefForBot.mockResolvedValueOnce({
      ok: true, channelId: "ch_1", messageId: "msg_teammate", authorId: "u_teammate", authorIsVisibleBot: false,
      channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
    })
    q.communityMessageMark.unmarkMessage.mockResolvedValueOnce({ following: 1, blocked: 0, blockedBy: null, note: "Done for teammate" })
    expect((await req.bot("DELETE", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 8, property: { type: "mark", value: true } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ messageId: "msg_teammate", kind: "done" }))
    await vi.waitFor(() => expect(wsEvents).toHaveLength(2))
    wsEvents.length = 0
    q.communityBotTask.appendBotTaskEvent.mockClear()

    mockResolveMessageRefForBot.mockResolvedValue({
      ok: true, channelId: "ch_1", messageId: "msg_bot", authorId: "bot_2", authorIsVisibleBot: true,
      channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
    })

    // (3a) Visible bot-authored message marked running -> 0 appendBotTaskEvent, 0 BOT_TASK_UPDATE WS
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null)
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 0, blockedBy: null, hold: 0, holdBy: null, note: "Working", updatedAt: "2026-12-22T02:00:00.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 9, property: { type: "mark", value: true, note: "Working" } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).not.toHaveBeenCalled()
    expect(wsEvents).toEqual([])

    // (3b) Visible bot-authored message marked hold: true, holdBy: [@gus#1813] -> 0 appendBotTaskEvent, 0 BOT_TASK_UPDATE WS
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_o", note: "Working", following: true, blocked: false, blockedBy: [], hold: false, holdBy: [], updatedAt: "2026-12-22T02:00:00.000Z" })
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{ id: "owner_1", name: "gus", discriminator: "1813", ownerUserId: null }])
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 0, blocked: 0, blockedBy: null, hold: 1, holdBy: '["owner_1"]', note: "Deferred", updatedAt: "2026-12-22T02:00:30.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 9, property: { type: "mark", value: true, hold: true, holdBy: ["@gus#1813"], note: "Deferred" } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).not.toHaveBeenCalled()
    expect(wsEvents).toEqual([])

    // (3c) Visible bot-authored message marked blockedBy someone else -> 0 appendBotTaskEvent, 0 BOT_TASK_UPDATE WS
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_o", note: "Working", following: true, blocked: false, blockedBy: [], hold: false, holdBy: [], updatedAt: "2026-12-22T02:00:00.000Z" })
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{ id: "u_teammate", name: "teammate", discriminator: "2001", ownerUserId: null }])
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 1, blockedBy: '["u_teammate"]', hold: 0, holdBy: null, note: "Waiting on teammate", updatedAt: "2026-12-22T02:01:00.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 9, property: { type: "mark", value: true, blocked: true, blockedBy: ["@teammate#2001"], note: "Waiting on teammate" } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).not.toHaveBeenCalled()
    expect(wsEvents).toEqual([])

    // (3d) Visible bot-authored message unmarked while NOT blockedBy owner -> 0 appendBotTaskEvent, 0 BOT_TASK_UPDATE WS
    q.communityMessageMark.unmarkMessage.mockResolvedValueOnce({ following: 1, blocked: 1, blockedBy: '["u_teammate"]', note: "Waiting on teammate" })
    expect((await req.bot("DELETE", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 9, property: { type: "mark", value: true } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).not.toHaveBeenCalled()
    expect(wsEvents).toEqual([])

    // (4a) Visible bot-authored message ENTERING blockedBy: [owner_1] -> writes 'blocked' event AND emits BOT_TASK_UPDATE
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null)
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{ id: "owner_1", name: "gus", discriminator: "1813", ownerUserId: null }])
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 1, blockedBy: '["owner_1"]', hold: 0, holdBy: null, note: "Need owner decision", updatedAt: "2026-12-22T02:02:00.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 9, property: { type: "mark", value: true, blocked: true, blockedBy: ["@gus#1813"], note: "Need owner decision" } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "blocked", blockedBy: ["owner_1"] }))
    await vi.waitFor(() => expect(wsEvents).toHaveLength(1))
    expect(wsEvents[0]).toMatchObject({ type: "community:bot_task.update", messageId: "msg_bot", state: "blocked" })

    // (4b) Note progress update while STAYING blockedBy: [owner_1] -> writes 'progress' event AND emits WS state: "blocked"
    q.communityBotTask.appendBotTaskEvent.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_o", note: "Need owner decision", following: true, blocked: true, blockedBy: ["owner_1"], hold: false, holdBy: [], updatedAt: "2026-12-22T02:02:00.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 1, blockedBy: '["owner_1"]', hold: 0, holdBy: null, note: "Still waiting after retry", updatedAt: "2026-12-22T02:02:30.000Z" })
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([{ id: "owner_1", name: "gus", discriminator: "1813", image: null, avatarVersion: 0, isBot: false, deletedAt: null }])
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 9, property: { type: "mark", value: true, note: "Still waiting after retry" } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "progress", note: "Still waiting after retry" }))
    await vi.waitFor(() => expect(wsEvents).toHaveLength(2))
    expect(wsEvents[1]).toMatchObject({ type: "community:bot_task.update", messageId: "msg_bot", state: "blocked" })

    // (4c) Exiting blockedBy: [owner_1] via blocked: false -> skips appendBotTaskEvent, STILL emits WS state: "done"
    q.communityBotTask.appendBotTaskEvent.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_o", note: "Need owner decision", following: true, blocked: true, blockedBy: ["owner_1"], hold: false, holdBy: [], updatedAt: "2026-12-22T02:02:00.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 0, blockedBy: null, hold: 0, holdBy: null, note: "Unblocked", updatedAt: "2026-12-22T02:03:00.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 9, property: { type: "mark", value: true, blocked: false, note: "Unblocked" } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(wsEvents).toHaveLength(3))
    expect(wsEvents[2]).toMatchObject({ type: "community:bot_task.update", messageId: "msg_bot", state: "done" })

    // (4d) Exiting blockedBy: [owner_1] via hold: true, holdBy: [@gus#1813] -> skips appendBotTaskEvent, STILL emits WS state: "done"
    q.communityBotTask.appendBotTaskEvent.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_o", note: "Need owner decision", following: true, blocked: true, blockedBy: ["owner_1"], hold: false, holdBy: [], updatedAt: "2026-12-22T02:02:00.000Z" })
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{ id: "owner_1", name: "gus", discriminator: "1813", ownerUserId: null }])
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 0, blocked: 0, blockedBy: null, hold: 1, holdBy: '["owner_1"]', note: "Deferred", updatedAt: "2026-12-22T02:03:30.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 9, property: { type: "mark", value: true, hold: true, holdBy: ["@gus#1813"], note: "Deferred" } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(wsEvents).toHaveLength(4))
    expect(wsEvents[3]).toMatchObject({ type: "community:bot_task.update", messageId: "msg_bot", state: "done" })

    // (4e) Exiting blockedBy via partial removal [owner_1, u_teammate] -> [u_teammate] -> skips appendBotTaskEvent, STILL emits WS state: "done"
    q.communityBotTask.appendBotTaskEvent.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_o", note: "Waiting on both", following: true, blocked: true, blockedBy: ["owner_1", "u_teammate"], hold: false, holdBy: [], updatedAt: "2026-12-22T02:02:00.000Z" })
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([{ id: "u_teammate", name: "teammate", discriminator: "2001", ownerUserId: null }])
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 1, blockedBy: '["u_teammate"]', hold: 0, holdBy: null, note: "Only waiting on teammate now", updatedAt: "2026-12-22T02:04:00.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 9, property: { type: "mark", value: true, blockedBy: ["@teammate#2001"], note: "Only waiting on teammate now" } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(wsEvents).toHaveLength(5))
    expect(wsEvents[4]).toMatchObject({ type: "community:bot_task.update", messageId: "msg_bot", state: "done" })

    // (4f) Exiting blockedBy: [owner_1] via DELETE unmark -> skips appendBotTaskEvent (no bot-msg 'done'), STILL emits WS state: "done"
    q.communityBotTask.appendBotTaskEvent.mockClear()
    q.communityMessageMark.unmarkMessage.mockResolvedValueOnce({ following: 1, blocked: 1, blockedBy: '["owner_1"]', note: "Resolved" })
    expect((await req.bot("DELETE", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 9, property: { type: "mark", value: true } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(wsEvents).toHaveLength(6))
    expect(wsEvents[5]).toMatchObject({ type: "community:bot_task.update", messageId: "msg_bot", state: "done" })

    // (4g) P2-1 TOCTOU guard: committed returnedMark overrides stale Wave-1 prevMark when concurrent writer set blockedBy: [owner_1]
    q.communityBotTask.appendBotTaskEvent.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_o", note: "Old note", following: true, blocked: false, blockedBy: [], hold: false, holdBy: [], updatedAt: "2026-12-22T02:04:10.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 1, blockedBy: '["owner_1"]', hold: 0, holdBy: null, note: "Fresh note", updatedAt: "2026-12-22T02:04:20.000Z" })
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([{ id: "owner_1", name: "gus", discriminator: "1813", image: null, avatarVersion: 0, isBot: false, deletedAt: null }])
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 9, property: { type: "mark", value: true, note: "Fresh note" } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "progress", note: "Fresh note" }))
    await vi.waitFor(() => expect(wsEvents).toHaveLength(7))
  })

  it("keeps canReply=true for archived forum post tasks while rejecting archived non-forum targets", async () => {
    const env = makeApiEnv(SECRET)
    const ownedBots = [{ id: "bot_1", name: "Alli", image: null, avatarVersion: 0 }]
    const activeMark = {
      botId: "bot_1",
      note: "Waiting on input",
      blocked: 0,
      blockedBy: null,
      hold: 1,
      holdBy: '["owner_1"]',
      createdAt: "2026-12-29T01:00:00.000Z",
      updatedAt: "2026-12-29T01:00:00.000Z",
    }
    const baseDetail = {
      activeMarks: [activeMark],
      doneEvents: [],
      events: [],
      hasMoreEvents: false,
      directReplies: [],
      threadReplies: [],
      hasMoreThreadReplies: false,
      sourceAttachments: [],
      sourceReplyTo: null,
    }
    q.communityBot.listBotsForOwner.mockResolvedValue(ownedBots)
    q.user.getUsersByIdsInternal.mockResolvedValue([
      { id: "owner_1", name: "gus", discriminator: "1813", image: null, avatarVersion: 0 },
    ])

    // 1. Source message is a forum post opener whose child thread is archived -> canReply: true
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_forum_opener",
      channelId: "ch_forum",
      authorId: "owner_1",
      authorName: "Gus",
      authorImage: null,
      authorAvatarVersion: 0,
      authorIsVisibleBot: false,
      content: "Archived forum post opener",
      type: "chat",
      seq: 2,
      replyToId: null,
      createdAt: "2026-12-29T01:00:00.000Z",
      deletedAt: null,
    })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: {
        surface: "channel",
        canSend: true,
        channel: {
          id: "ch_forum",
          type: "forum",
          name: "ideas",
          serverId: "srv_1",
          parentChannelId: null,
          parentMessageId: null,
          archived: 0,
        },
      },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      ...baseDetail,
      threadChannelId: "th_forum_arch",
      threadArchived: true,
    })
    const openerRes = await req.human("GET", "/api/community/bots/tasks/msg_forum_opener", { env })
    expect(openerRes.status).toBe(200)
    await expect(openerRes.json()).resolves.toMatchObject({
      canReply: true,
      replyChannelId: "th_forum_arch",
      threadArchived: true,
    })

    // 2. Source message is a reply inside an archived forum post -> canReply: true
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_forum_reply",
      channelId: "th_forum_arch",
      authorId: "owner_1",
      authorName: "Gus",
      authorImage: null,
      authorAvatarVersion: 0,
      authorIsVisibleBot: false,
      content: "Reply in archived forum post",
      type: "chat",
      seq: 5,
      replyToId: null,
      createdAt: "2026-12-29T01:05:00.000Z",
      deletedAt: null,
    })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: {
        surface: "channel",
        canSend: true,
        channel: {
          id: "th_forum_arch",
          type: "thread",
          name: "Archived post",
          serverId: "srv_1",
          parentChannelId: "ch_forum",
          parentMessageId: "msg_forum_opener",
          archived: 1,
        },
        parentChannel: {
          id: "ch_forum",
          type: "forum",
          name: "ideas",
          serverId: "srv_1",
          parentChannelId: null,
          parentMessageId: null,
          archived: 0,
        },
      },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      ...baseDetail,
      threadChannelId: null,
      threadArchived: false,
    })
    const replyRes = await req.human("GET", "/api/community/bots/tasks/msg_forum_reply", { env })
    expect(replyRes.status).toBe(200)
    await expect(replyRes.json()).resolves.toMatchObject({
      canReply: true,
      replyChannelId: "th_forum_arch",
    })

    // 3. Read-only archived forum post (canSend: false) still denies canReply
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_forum_ro",
      channelId: "th_forum_arch",
      authorId: "owner_1",
      authorName: "Gus",
      authorImage: null,
      authorAvatarVersion: 0,
      authorIsVisibleBot: false,
      content: "Read-only archived forum post",
      type: "chat",
      seq: 6,
      replyToId: null,
      createdAt: "2026-12-29T01:06:00.000Z",
      deletedAt: null,
    })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: {
        surface: "channel",
        canSend: false,
        channel: {
          id: "th_forum_arch",
          type: "thread",
          name: "Archived post",
          serverId: "srv_1",
          parentChannelId: "ch_forum",
          parentMessageId: "msg_forum_opener",
          archived: 1,
        },
        parentChannel: {
          id: "ch_forum",
          type: "forum",
          name: "ideas",
          serverId: "srv_1",
          parentChannelId: null,
          parentMessageId: null,
          archived: 0,
        },
      },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      ...baseDetail,
      threadChannelId: null,
      threadArchived: false,
    })
    const roRes = await req.human("GET", "/api/community/bots/tasks/msg_forum_ro", { env })
    expect(roRes.status).toBe(200)
    await expect(roRes.json()).resolves.toMatchObject({ canReply: false })

    // 4. Archived non-forum text side thread still returns canReply: false
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_text_thread",
      channelId: "th_text_arch",
      authorId: "owner_1",
      authorName: "Gus",
      authorImage: null,
      authorAvatarVersion: 0,
      authorIsVisibleBot: false,
      content: "Archived text side thread",
      type: "chat",
      seq: 2,
      replyToId: null,
      createdAt: "2026-12-29T01:07:00.000Z",
      deletedAt: null,
    })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: {
        surface: "channel",
        canSend: true,
        channel: {
          id: "th_text_arch",
          type: "thread",
          name: "Old side thread",
          serverId: "srv_1",
          parentChannelId: "ch_text",
          parentMessageId: "msg_text_root",
          archived: 1,
        },
        parentChannel: {
          id: "ch_text",
          type: "text",
          name: "general",
          serverId: "srv_1",
          parentChannelId: null,
          parentMessageId: null,
          archived: 0,
        },
      },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      ...baseDetail,
      threadChannelId: null,
      threadArchived: false,
    })
    const textThreadRes = await req.human("GET", "/api/community/bots/tasks/msg_text_thread", { env })
    expect(textThreadRes.status).toBe(200)
    await expect(textThreadRes.json()).resolves.toMatchObject({ canReply: false })

    // Wave-2 ownerUser hydration resolves owner blocker on teammate-authored task with 0 Wave-3 D1 calls
    q.user.getUsersByIdsInternal.mockClear()
    q.communityAttachment.listByMessageIds.mockClear()
    q.communityMessage.getMessagesByIdsInChannels.mockClear()
    q.communityBot.listBotsForOwner.mockResolvedValueOnce([
      { id: "bot_1", name: "Alli", image: null, avatarVersion: 0 },
    ])
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_single_wave",
      channelId: "ch_1",
      authorId: "u_teammate",
      authorName: "Teammate",
      authorImage: null,
      authorAvatarVersion: 0,
      authorIsVisibleBot: 0,
      content: "Review release notes",
      type: "default",
      seq: 9,
      replyToId: null,
      createdAt: "2026-12-30T01:00:00.000Z",
      deletedAt: null,
    })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: {
        surface: "channel",
        canSend: true,
        channel: {
          id: "ch_1",
          name: "general",
          type: "text",
          serverId: "srv_1",
          parentChannelId: null,
          archived: false,
        },
      },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      ownerUser: { id: "owner_1", name: "Gus", image: null, avatarVersion: 0 },
      activeMarks: [{
        botId: "bot_1",
        note: "Waiting on Gus",
        blocked: 1,
        hold: 0,
        blockedBy: '["owner_1"]',
        holdBy: null,
        createdAt: "2026-12-30T01:01:00.000Z",
        updatedAt: "2026-12-30T01:02:00.000Z",
      }],
      doneEvents: [],
      events: [{
        id: "ev_1",
        botId: "bot_1",
        kind: "blocked",
        note: "Waiting on Gus",
        blockedBy: '["owner_1"]',
        createdAt: "2026-12-30T01:02:00.000Z",
      }],
      hasMoreEvents: false,
      directReplies: [],
      threadReplies: [],
      hasMoreThreadReplies: false,
      threadChannelId: null,
      threadArchived: false,
      sourceHasAttachments: false,
      sourceAttachments: [],
      sourceReplyTo: null,
    })
    const singleWaveRes = await req.human("GET", "/api/community/bots/tasks/msg_single_wave", { env })
    expect(singleWaveRes.status).toBe(200)
    await expect(singleWaveRes.json()).resolves.toMatchObject({
      task: {
        status: "blocked",
        blockedBy: [{ id: "owner_1", name: "Gus", avatar: "G" }],
      },
    })
    expect(q.user.getUsersByIdsInternal).not.toHaveBeenCalled()
    expect(q.communityAttachment.listByMessageIds).not.toHaveBeenCalled()
    expect(q.communityMessage.getMessagesByIdsInChannels).not.toHaveBeenCalled()
  })

  it("strips owner_message_auth, pii_redactions, and bot_trigger_request embeds from task detail source and replies", async () => {
    const env = makeApiEnv(SECRET)
    const ownerAuthEmbed = {
      kind: "owner_message_auth",
      envelope: {
        v: 1,
        ownerUserId: "owner_1",
        scope: "message:send",
        cert: { allowedScopes: ["message:send"], deviceLabel: "MacBook Pro" },
      },
    }
    const hiddenBotAuthEmbed = {
      kind: "owner_message_auth",
      envelope: {
        v: 1,
        ownerUserId: "owner_2",
        machineId: "m_hidden_1",
        scope: "bot:message",
        cert: { allowedScopes: ["bot:message"], deviceLabel: "Hidden Daemon" },
      },
    }
    const piiEmbed = { kind: "pii_redactions", spans: [{ start: 0, end: 5 }] }
    const triggerEmbed = { kind: "bot_trigger_request", payload: { requestId: "tr_1" } }
    const publicEmbed = { kind: "link_preview", url: "https://example.com" }

    q.communityBot.listBotsForOwner.mockResolvedValue([
      { id: "bot_1", name: "Alli", image: null, avatarVersion: 0 },
    ])
    q.user.getUsersByIdsInternal.mockResolvedValue([
      { id: "owner_1", name: "gus", discriminator: "1813", image: null, avatarVersion: 0 },
      { id: "bot_hidden", name: "StealthBot", discriminator: "6011", image: null, avatarVersion: 0 },
    ])
    q.communityMessage.getMessage.mockResolvedValueOnce({
      id: "msg_signed_src",
      channelId: "ch_pub",
      authorId: "owner_1",
      authorName: "Gus",
      authorImage: null,
      authorAvatarVersion: 0,
      authorIsVisibleBot: false,
      content: "Signed source task",
      type: "chat",
      seq: 10,
      replyToId: null,
      embeds: JSON.stringify([ownerAuthEmbed, piiEmbed, triggerEmbed, publicEmbed]),
      createdAt: "2026-12-30T01:00:00.000Z",
      deletedAt: null,
    })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: {
        surface: "channel",
        canSend: true,
        channel: {
          id: "ch_pub",
          type: "text",
          name: "general",
          serverId: "srv_1",
          parentChannelId: null,
          parentMessageId: null,
          archived: 0,
        },
      },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{
        botId: "bot_1",
        note: "Working",
        blocked: 0,
        blockedBy: null,
        hold: 0,
        holdBy: null,
        createdAt: "2026-12-30T01:00:00.000Z",
        updatedAt: "2026-12-30T01:01:00.000Z",
      }],
      doneEvents: [],
      events: [],
      hasMoreEvents: false,
      directReplies: [{
        id: "msg_reply_hidden_bot",
        channelId: "ch_pub",
        authorId: "bot_hidden",
        authorName: "StealthBot",
        authorImage: null,
        authorAvatarVersion: 0,
        hasAttachments: false,
        content: "Hidden bot signed reply",
        type: "chat",
        seq: 11,
        replyToId: "msg_signed_src",
        embeds: JSON.stringify([hiddenBotAuthEmbed, piiEmbed, triggerEmbed, publicEmbed]),
        createdAt: "2026-12-30T01:02:00.000Z",
      }],
      threadReplies: [{
        id: "msg_thread_reply_signed",
        channelId: "th_pub",
        authorId: "owner_1",
        authorName: "Gus",
        authorImage: null,
        authorAvatarVersion: 0,
        hasAttachments: false,
        content: "Owner signed thread reply",
        type: "chat",
        seq: 1,
        replyToId: null,
        embeds: JSON.stringify([ownerAuthEmbed, piiEmbed]),
        createdAt: "2026-12-30T01:03:00.000Z",
      }],
      hasMoreThreadReplies: false,
      threadChannelId: "th_pub",
      threadArchived: false,
      sourceHasAttachments: false,
      sourceAttachments: [],
      sourceReplyTo: null,
    })

    const res = await req.human("GET", "/api/community/bots/tasks/msg_signed_src", { env })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      sourceMessage: { embeds?: Array<{ kind?: string }> }
      replies: Array<{ id: string; embeds?: Array<{ kind?: string }> }>
    }
    expect(body.sourceMessage.embeds).toEqual([publicEmbed])
    expect(body.replies).toHaveLength(2)
    expect(body.replies[0]!.embeds).toEqual([publicEmbed])
    expect(body.replies[1]!.embeds).toBeUndefined()
    const serialized = JSON.stringify(body)
    expect(serialized).not.toContain("owner_message_auth")
    expect(serialized).not.toContain("bot:message")
    expect(serialized).not.toContain("m_hidden_1")
    expect(serialized).not.toContain("pii_redactions")
    expect(serialized).not.toContain("bot_trigger_request")
  })
})
