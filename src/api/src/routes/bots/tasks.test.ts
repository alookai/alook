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

    // Validation errors for blocked
    const badBlocked = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: "yes" } },
    })
    expect(badBlocked.status).toBe(400)
    const blockedOnDelete = await req.bot("DELETE", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true } },
    })
    expect(blockedOnDelete.status).toBe(400)

    // 1. Initial create -> 'marked' + running
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null)
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 0, note: "Starting", updatedAt: "2026-12-22T00:58:00.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, note: "  Starting  " } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "marked", note: "Starting" }))

    // 2. Note update -> 'progress'
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Starting", following: true, blocked: false, updatedAt: "2026-12-22T00:58:00.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 0, note: "Halfway", updatedAt: "2026-12-22T01:00:00.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, note: "Halfway" } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "progress", note: "Halfway" }))

    // 3. blocked:true with omitted follow -> following:false + 'blocked' + standalone WS
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Halfway", following: true, blocked: false, updatedAt: "2026-12-22T01:00:00.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 0, blocked: 1, note: "Need decision", updatedAt: "2026-12-22T01:05:00.000Z" })
    const blockedRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true, note: "Need decision" } },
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

    // 4. blocked:false with omitted follow -> resumes following:true + 'resumed'
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Need decision", following: false, blocked: true, updatedAt: "2026-12-22T01:05:00.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 1, blocked: 0, note: "Got answer", updatedAt: "2026-12-22T01:06:00.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: false, note: "Got answer" } },
    })).status).toBe(200)
    expect(q.communityMessageMark.markMessage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ blocked: false, following: true }))
    expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "resumed", note: "Got answer" }))

    // 5. follow-only toggle -> 0 task events appended
    q.communityBotTask.appendBotTaskEvent.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Got answer", following: true, blocked: false, updatedAt: "2026-12-22T01:06:00.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 0, blocked: false, note: "Got answer", updatedAt: "2026-12-22T01:07:00.000Z" })
    expect((await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, follow: false } },
    })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).not.toHaveBeenCalled()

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
          botId: "bot_1", channelId: "ch_1", messageId: "msg_1", note: longLine, blocked: 1,
          createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:10:00.000Z",
          messageContent: `${longLine}\nDetails`, messageSeq: 41, messageCreatedAt: "2026-12-22T00:55:00.000Z",
          channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
        {
          botId: "bot_2", channelId: "ch_1", messageId: "msg_2", note: null, blocked: 0,
          createdAt: "2026-12-22T01:02:00.000Z", updatedAt: null,
          messageContent: "   ", messageSeq: 42, messageCreatedAt: "2026-12-22T01:00:00.000Z",
          channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
        },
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

    const listRes = await req.human("GET", "/api/community/bots/tasks", { env })
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { tasks: Array<{ id: string; status: string; title: string; latestNote: string | null; participants: Array<{ botId: string; status: string }> }> }
    expect(listBody.tasks.map((t) => [t.id, t.status])).toEqual([["msg_1", "blocked"], ["msg_2", "running"], ["msg_3", "done"]])
    expect(listBody.tasks[0]!.title.length).toBeLessThanOrEqual(120)
    expect(listBody.tasks[0]!.latestNote!.length).toBeLessThanOrEqual(280)
    expect(listBody.tasks[1]!.title).toBe("Untitled task")
    expect(listBody.tasks[0]!.participants.map((p) => [p.botId, p.status])).toEqual([["bot_1", "blocked"], ["bot_2", "done"]])

    // Detail: 404 when deleted/missing
    q.communityMessage.getMessage.mockResolvedValueOnce(null)
    expect((await req.human("GET", "/api/community/bots/tasks/missing", { env })).status).toBe(404)

    // Detail: 403 when owner lacks channel access
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_secret", channelId: "ch_secret", authorId: "u_other", content: "secret", type: "default", seq: 1, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:00:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({ ok: false, status: 403, error: "forbidden" })
    expect((await req.human("GET", "/api/community/bots/tasks/msg_secret", { env })).status).toBe(403)

    // Detail: 404 when owner's bots never participated
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_none", channelId: "ch_1", authorId: "owner_1", content: "hello", type: "default", seq: 2, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:00:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({ ok: true })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({ activeMarks: [], events: [], directReplies: [], threadReplies: [] })
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([])
    q.communityChannel.getChannel.mockResolvedValueOnce({ id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false })
    q.communityChannel.canUserWriteChannel.mockResolvedValueOnce(true)
    expect((await req.human("GET", "/api/community/bots/tasks/msg_none", { env })).status).toBe(404)

    // Detail: 200 hydrated with multi-bot participants, replies, events, and archived canReply=false
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_1", channelId: "ch_1", authorId: "owner_1", content: "Ship Phase 2", type: "default", seq: 41, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:55:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({ ok: true })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [{ botId: "bot_1", note: "Need input", blocked: 1, createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:10:00.000Z" }],
      events: [
        { id: "e1", botId: "bot_2", kind: "done", note: "QA done", createdAt: "2026-12-22T01:08:00.000Z" },
        { id: "e2", botId: "bot_1", kind: "blocked", note: "Need input", createdAt: "2026-12-22T01:10:00.000Z" },
      ],
      directReplies: [{ id: "r1", channelId: "ch_1", authorId: "owner_1", content: "Go with A", type: "default", seq: 42, replyToId: "msg_1", createdAt: "2026-12-22T01:09:00.000Z", authorName: "Owner", authorImage: null, authorAvatarVersion: 0, authorIsBot: false }],
      threadReplies: [{ id: "r2", channelId: "th_1", authorId: "bot_1", content: "Thread note", type: "default", seq: 1, replyToId: null, createdAt: "2026-12-22T01:11:00.000Z", authorName: "Alli", authorImage: null, authorAvatarVersion: 0, authorIsBot: true }],
    })
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([{ id: "owner_1", name: "Owner", image: null, avatarVersion: 0, isBot: false }])
    q.communityChannel.getChannel.mockResolvedValueOnce({ id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: true })
    q.communityChannel.canUserWriteChannel.mockResolvedValueOnce(true)

    const detailRes = await req.human("GET", "/api/community/bots/tasks/msg_1", { env })
    expect(detailRes.status).toBe(200)
    const detailBody = (await detailRes.json()) as {
      task: { status: string; participants: Array<{ botId: string; status: string }> }
      sourceMessage: { id: string }
      replies: Array<{ id: string }>
      events: Array<{ id: string; kind: string }>
      canReply: boolean
    }
    expect(detailBody.task.status).toBe("blocked")
    expect(detailBody.task.participants.map((p) => [p.botId, p.status])).toEqual([["bot_1", "blocked"], ["bot_2", "done"]])
    expect(detailBody.sourceMessage.id).toBe("msg_1")
    expect(detailBody.replies.map((r) => r.id)).toEqual(["r1", "r2"])
    expect(detailBody.events.map((e) => e.kind)).toEqual(["done", "blocked"])
    expect(detailBody.canReply).toBe(false)
  })
})
