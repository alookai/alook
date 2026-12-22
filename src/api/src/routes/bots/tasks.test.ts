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
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValue(new Set<string>())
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

    // 3. blocked:true ALWAYS sets following:false (even if legacy follow:true is sent) + 'blocked' + standalone WS
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce({ id: "mk_1", note: "Halfway", following: true, blocked: false, updatedAt: "2026-12-22T01:00:00.000Z" })
    q.communityMessageMark.markMessage.mockResolvedValueOnce({ following: 0, blocked: 1, note: "Need decision", updatedAt: "2026-12-22T01:05:00.000Z" })
    const blockedRes = await req.bot("PUT", "/api/community/messages/resolve/properties", {
      env, body: { channel: "/team#1234/general", seq: 1, property: { type: "mark", value: true, blocked: true, follow: true, note: "Need decision" } },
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
      activePeerMarks: [
        { botId: "bot_visible_peer", messageId: "msg_1", note: "Peer review", blocked: 0, createdAt: "2026-12-22T01:03:00.000Z", updatedAt: "2026-12-22T01:07:00.000Z" },
        { botId: "bot_hidden_peer", messageId: "msg_1", note: "Hidden peer", blocked: 1, createdAt: "2026-12-22T01:04:00.000Z", updatedAt: "2026-12-22T01:09:00.000Z" },
        { botId: "bot_deleted_peer", messageId: "msg_1", note: "Deleted peer", blocked: 1, createdAt: "2026-12-22T01:04:30.000Z", updatedAt: "2026-12-22T01:09:30.000Z" },
        { botId: "bot_visible_peer", messageId: "msg_3", note: "Peer still checking", blocked: 0, createdAt: "2026-12-22T00:45:00.000Z", updatedAt: "2026-12-22T00:50:00.000Z" },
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

    q.user.getUsersByIdsInternal.mockResolvedValueOnce([
      { id: "bot_visible_peer", name: "Claudette", image: null, avatarVersion: 0, isBot: true, ownerUserId: "u_other", deletedAt: null },
      { id: "bot_hidden_peer", name: "StealthBot", image: null, avatarVersion: 0, isBot: true, ownerUserId: "u_secret", deletedAt: null },
      { id: "bot_deleted_peer", name: "GhostBot", image: null, avatarVersion: 0, isBot: true, ownerUserId: "u_other", deletedAt: "2026-12-21T00:00:00.000Z" },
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
    const listBody = (await listRes.json()) as { tasks: Array<{ id: string; status: string; title: string; latestNote: string | null; participants: Array<{ botId: string; status: string }> }> }
    // msg_3 has owner's bot done + visible peer bot still running -> aggregates to running (overview matches detail)
    expect(listBody.tasks.map((t) => [t.id, t.status])).toEqual([["msg_1", "blocked"], ["msg_2", "running"], ["msg_3", "running"]])
    expect(listBody.tasks[0]!.title.length).toBeLessThanOrEqual(120)
    expect(listBody.tasks[0]!.latestNote!.length).toBeLessThanOrEqual(280)
    expect(listBody.tasks[1]!.title).toBe("Untitled task")
    // Visible collaborating foreign bot IS included; hidden & soft-deleted foreign bots are 100% excluded
    expect(listBody.tasks[0]!.participants.map((p) => [p.botId, p.status])).toEqual([["bot_1", "blocked"], ["bot_visible_peer", "running"], ["bot_2", "done"]])
    expect(listBody.tasks[0]!.participants.some((p) => p.botId === "bot_hidden_peer" || p.botId === "bot_deleted_peer")).toBe(false)

    // Bot-token rejection: human-only endpoint rejects bot runner keys (401) even with valid contract header
    expect((await req.bot("GET", "/api/community/bots/tasks", {
      env,
      headers: { "X-Alook-Community-Contract": "26" },
    })).status).toBe(401)

    // Detail: 404 when deleted/missing
    q.communityMessage.getMessage.mockResolvedValueOnce(null)
    expect((await req.human("GET", "/api/community/bots/tasks/missing", { env })).status).toBe(404)

    // P0-1: 404 (not 403) when owner lacks channel access -> zero cross-channel existence oracle
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_secret", channelId: "ch_secret", authorId: "u_other", content: "secret", type: "default", seq: 1, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:00:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({ ok: false, status: 403, error: "forbidden" })
    expect((await req.human("GET", "/api/community/bots/tasks/msg_secret", { env })).status).toBe(404)

    // P1-4: 404 when only non-'done' orphan events exist without active marks (never fabricates 'done')
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_orphan", channelId: "ch_1", authorId: "owner_1", content: "hello", type: "default", seq: 2, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:00:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [],
      events: [{ id: "e_orphan", botId: "bot_1", kind: "progress", note: "Stale progress", createdAt: "2026-12-22T00:50:00.000Z" }],
      directReplies: [], threadReplies: [], threadArchived: false,
    })
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([])
    expect((await req.human("GET", "/api/community/bots/tasks/msg_orphan", { env })).status).toBe(404)

    // Detail: 200 hydrated with multi-bot participants, replies, events, archived/threadArchived canReply=false, and ZERO authorIsBot leak
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_1", channelId: "ch_1", authorId: "owner_1", content: "Ship Phase 2", type: "default", seq: 41, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:55:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "ch_1", name: "design-review", type: "text", serverId: "srv_1", parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [
        { botId: "bot_1", note: "Need input", blocked: 1, createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:10:00.000Z" },
        { botId: "bot_visible_peer", note: "Reviewing", blocked: 0, createdAt: "2026-12-22T01:02:00.000Z", updatedAt: "2026-12-22T01:07:00.000Z" },
        { botId: "bot_hidden_peer", note: "Stealth work", blocked: 0, createdAt: "2026-12-22T01:03:00.000Z", updatedAt: "2026-12-22T01:09:00.000Z" },
      ],
      events: [
        { id: "e1", botId: "bot_2", kind: "done", note: "QA done", createdAt: "2026-12-22T01:08:00.000Z" },
        { id: "e_vis", botId: "bot_visible_peer", kind: "progress", note: "Reviewing", createdAt: "2026-12-22T01:09:00.000Z" },
        { id: "e_hid", botId: "bot_hidden_peer", kind: "done", note: "Stealth done", createdAt: "2026-12-22T01:09:30.000Z" },
        { id: "e2", botId: "bot_1", kind: "blocked", note: "Need input", createdAt: "2026-12-22T01:10:00.000Z" },
      ],
      directReplies: [{ id: "r1", channelId: "ch_1", authorId: "owner_1", content: "Go with A", type: "default", seq: 42, replyToId: "msg_1", createdAt: "2026-12-22T01:09:00.000Z", authorName: "Owner", authorImage: null, authorAvatarVersion: 0 }],
      threadReplies: [{ id: "r2", channelId: "th_1", authorId: "bot_1", content: "Thread note", type: "default", seq: 1, replyToId: null, createdAt: "2026-12-22T01:11:00.000Z", authorName: "Alli", authorImage: null, authorAvatarVersion: 0 }],
      threadArchived: true,
    })
    q.user.getUsersByIdsInternal
      .mockResolvedValueOnce([{ id: "owner_1", name: "Owner", image: null, avatarVersion: 0 }])
      .mockResolvedValueOnce([
        { id: "bot_visible_peer", name: "Claudette", image: null, avatarVersion: 0, isBot: true, ownerUserId: "u_other", deletedAt: null },
        { id: "bot_hidden_peer", name: "StealthBot", image: null, avatarVersion: 0, isBot: true, ownerUserId: "u_secret", deletedAt: null },
      ])
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValueOnce(new Set(["bot_hidden_peer"]))

    const detailRes = await req.human("GET", "/api/community/bots/tasks/msg_1", { env })
    expect(detailRes.status).toBe(200)
    expect(q.communityUserProfile.resolveHiddenBotIds).toHaveBeenLastCalledWith(
      expect.anything(),
      { kind: "server", viewerId: "owner_1", serverId: "srv_1" },
      [
        expect.objectContaining({ id: "bot_visible_peer", isBot: true, ownerUserId: "u_other" }),
        expect.objectContaining({ id: "bot_hidden_peer", isBot: true, ownerUserId: "u_secret" }),
      ],
    )

    // Verify work_thread canonical scope passes isWorkThread: true to resolveHiddenBotIds
    q.communityMessage.getMessage.mockResolvedValueOnce({ id: "msg_wt", channelId: "wt_1", authorId: "owner_1", content: "Work ask", type: "default", seq: 1, replyToId: null, deletedAt: null, createdAt: "2026-12-22T00:55:00.000Z" })
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
      ok: true,
      value: { surface: "channel", channel: { id: "wt_1", name: null, type: "work_thread", serverId: null, parentChannelId: null, archived: false }, canSend: true },
    })
    q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
      activeMarks: [
        { botId: "bot_1", note: "Working", blocked: 0, createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:10:00.000Z" },
        { botId: "bot_hidden_peer", note: "Stealth", blocked: 0, createdAt: "2026-12-22T01:01:00.000Z", updatedAt: "2026-12-22T01:02:00.000Z" },
      ],
      events: [], directReplies: [], threadReplies: [], threadArchived: false,
    })
    q.user.getUsersByIdsInternal
      .mockResolvedValueOnce([{ id: "owner_1", name: "Owner", image: null, avatarVersion: 0 }])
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
      task: { status: string; participants: Array<{ botId: string; status: string }> }
      sourceMessage: Record<string, unknown>
      replies: Array<Record<string, unknown>>
      events: Array<{ id: string; botId: string; kind: string }>
      canReply: boolean
    }
    expect(detailBody.task.status).toBe("blocked")
    expect(detailBody.task.participants.map((p) => [p.botId, p.status])).toEqual([["bot_1", "blocked"], ["bot_visible_peer", "running"], ["bot_2", "done"]])
    expect(detailBody.task.participants.some((p) => p.botId === "bot_hidden_peer")).toBe(false)
    expect(detailBody.sourceMessage.id).toBe("msg_1")
    expect("authorIsBot" in detailBody.sourceMessage).toBe(false)
    expect(detailBody.replies.every((r) => !("authorIsBot" in r))).toBe(true)
    expect(detailBody.replies.map((r) => r.id)).toEqual(["r1", "r2"])
    expect(detailBody.events.map((e) => e.botId)).toEqual(["bot_2", "bot_visible_peer", "bot_1"])
    expect(detailBody.canReply).toBe(false)
  })
})
