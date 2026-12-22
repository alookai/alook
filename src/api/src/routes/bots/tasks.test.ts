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

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("../../services/resolve-ref", async () => {
  const actual = await vi.importActual<typeof import("../../services/resolve-ref")>("../../services/resolve-ref")
  return { ...actual, resolveMessageRefForBot: (...args: unknown[]) => mockResolveMessageRefForBot(...args) }
})

vi.mock("../../services/permissions", async () => {
  const actual = await vi.importActual<typeof import("../../services/permissions")>("../../services/permissions")
  return { ...actual, requireMessageSurfaceAccess: (...args: unknown[]) => mockRequireMessageSurfaceAccess(...args) }
})

const q = vi.hoisted(() => ({
  session: { getSessionWithUserByToken: vi.fn() },
  communityMachine: { findActiveAgentRunnerKeyByBearer: vi.fn() },
  user: { getUserInternal: vi.fn(), getUsersByIdsInternal: vi.fn() },
  communityBot: { getBotBinding: vi.fn(), listBotsForOwner: vi.fn() },
  communityAgentInbox: { listAccessVisibleAnchorScopeForUser: vi.fn() },
  communityBotTask: {
    appendBotTaskEvent: vi.fn(),
    listOwnerBotTaskData: vi.fn(),
    getOwnerBotTaskDetailData: vi.fn(),
  },
  communityChannel: {
    getChannel: vi.fn(),
    getChannelType: vi.fn(),
    getThreadChannelByParentMessage: vi.fn(),
    canUserWriteChannel: vi.fn(),
    filterChannelVisibleUserIds: vi.fn(),
  },
  communityMessage: { getMessage: vi.fn() },
  communityMessageMark: {
    markMessage: vi.fn(),
    unmarkMessage: vi.fn(),
    getMessageMark: vi.fn(),
    listOtherBotMarks: vi.fn(),
    listFollowingMarksForUserInChannel: vi.fn(),
  },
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
  })

  it("auto-pauses follow on blocked:true, emits standalone BOT_TASK_UPDATE, and skips events on follow-only toggles", async () => {
    const wsPayloads: Array<Record<string, unknown>> = []
    const env = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.body) wsPayloads.push(JSON.parse(String(init.body)) as Record<string, unknown>)
        return Response.json({ ok: true, sent: 1 })
      }),
    })
    mockResolveMessageRefForBot.mockResolvedValue({
      ok: true,
      channelId: "ch_1",
      messageId: "msg_1",
      channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
    })

    // 1. blocked:true with omitted follow -> following:false + appends 'blocked' event + standalone WS
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "working", following: true, blocked: false, updatedAt: "2026-12-22T01:00:00.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 0, blocked: 1, note: "Need decision", updatedAt: "2026-12-22T01:05:00.000Z" })
    const blockedRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env,
      body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true, note: "Need decision" } },
    })
    expect(blockedRes.status).toBe(200)
    expect(q.communityMessageMark.markMessage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ blocked: true, following: false }))
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "blocked", note: "Need decision" }))
    await vi.waitFor(() => {
      expect(wsPayloads.some((p) => {
        const ev = (p.event ?? p) as Record<string, unknown>
        return ev.type === "community:bot_task.update" && ev.state === "blocked"
      })).toBe(true)
    })

    // 2. follow-only toggle -> 0 task events appended
    q.communityBotTask.appendBotTaskEvent.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Need decision", following: false, blocked: true, updatedAt: "2026-12-22T01:05:00.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 1, note: "Need decision", updatedAt: "2026-12-22T01:06:00.000Z" })
    const followOnlyRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env,
      body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, follow: true } },
    })
    expect(followOnlyRes.status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).not.toHaveBeenCalled()

    // 3. remove -> appends 'done' with preserved note
    q.communityMessageMark.unmarkMessage.mockResolvedValueOnce({ following: 1, note: "Need decision" })
    const removeRes = await req.bot("DELETE", "/api/community/messages/resolve/properties", {
      env,
      body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true } },
    })
    expect(removeRes.status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "done", note: "Need decision" }))
  })

  it("aggregates Option B multi-bot tasks on GET /api/community/bots/tasks and enforces owner visibility on detail", async () => {
    const env = makeApiEnv(SECRET)
    q.communityBot.listBotsForOwner.mockResolvedValue([
      { id: "bot_1", name: "Alli", image: null, avatarVersion: 0 },
      { id: "bot_2", name: "Sam", image: null, avatarVersion: 0 },
    ])
    q.communityAgentInbox.listAccessVisibleAnchorScopeForUser.mockResolvedValue({ anchorChannelIds: ["ch_1"] })
    q.communityBotTask.listOwnerBotTaskData.mockResolvedValue({
      activeMarks: [
        {
          botId: "bot_1", channelId: "ch_1", messageId: "msg_1", note: "Waiting on Gus", blocked: 1,
          createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:10:00.000Z",
          messageContent: "Ship Phase 2\nDetails", messageSeq: 41, messageCreatedAt: "2026-12-22T00:55:00.000Z",
          channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
      ],
      activeDoneParticipants: [
        { botId: "bot_2", messageId: "msg_1", note: "QA complete", createdAt: "2026-12-22T01:08:00.000Z" },
      ],
      recentDoneEvents: [],
    })

    const listRes = await req.human("GET", "/api/community/bots/tasks", { env })
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { tasks: Array<{ id: string; status: string; title: string; participants: Array<{ botId: string; status: string }> }> }
    expect(listBody.tasks).toHaveLength(1)
    expect(listBody.tasks[0]).toMatchObject({ id: "msg_1", status: "blocked", title: "Ship Phase 2" })
    expect(listBody.tasks[0]!.participants.map((p) => [p.botId, p.status])).toEqual([["bot_1", "blocked"], ["bot_2", "done"]])

    // Owner without access to channel gets 403 on detail
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_secret", channelId: "ch_secret", authorId: "u_other", content: "secret", type: "default", seq: 1, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:00:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({ ok: false, status: 403, error: "forbidden" })
    const deniedRes = await req.human("GET", "/api/community/bots/tasks/msg_secret", { env })
    expect(deniedRes.status).toBe(403)
  })
})
