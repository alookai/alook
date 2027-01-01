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
        if (!Array.isArray(parsed)) return []
        return parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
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
type TestEnv = ReturnType<typeof makeApiEnv>
type Obj = Record<string, unknown>
type MarkState = "running" | "blocked" | "hold"
type StepOpts = {
  handles?: Array<Obj | null>
  users?: Obj[]
  following?: Obj[]
  otherMarks?: Map<string, unknown>
  clear?: boolean
}
type TaskListItem = {
  id: string
  status: string
  title: string
  latestNote: string | null
  author?: Obj
  blockedBy?: Obj[]
  holdBy?: Obj[]
  participants: Array<{ botId: string; status: string; blockedBy?: Obj[]; holdBy?: Obj[] }>
}
type TaskDetailBody = {
  task: { status: string; author?: Obj; blockedBy?: Obj[]; participants: Array<{ botId: string; status: string }> }
  sourceMessage: Obj & { clientNonce?: string; replyTo?: { id: string }; embeds?: Array<{ kind?: string }> }
  replies: Array<Obj & {
    id: string
    clientNonce?: string
    replyTo?: { id: string; authorName?: string; deleted?: boolean }
    attachments?: unknown[]
    embeds?: Array<{ kind?: string }>
  }>
  events: Array<{ id: string; botId: string; kind: string; blockedBy?: Obj[] }>
  canReply: boolean
  replyChannelId: string | null
  threadChannelId: string | null
  hasMoreOlder: boolean
  nextBeforeCursor: string | null
}

const ts = (hms: string, d = "2026-12-22") => `${d}T${hms}.000Z`
const makeHandle = (id: string, name: string, discriminator: string, ownerUserId: string | null = null) =>
  ({ id, name, discriminator, ownerUserId })
const makeUser = (id: string, name: string, discriminator: string, extra: Obj = {}) =>
  ({ id, name, discriminator, image: null, avatarVersion: 0, isBot: false, deletedAt: null, ...extra })

const GUS_H = makeHandle("u_gus", "gus", "1813")
const GUS_U = makeUser("u_gus", "gus", "1813")
const OWNER_H = makeHandle("owner_1", "gus", "1813")
const OWNER_U = makeUser("owner_1", "Gus", "1813")
const JORDAN_H = makeHandle("u_jordan", "jordan", "2002")
const JORDAN_U = makeUser("u_jordan", "jordan", "2002")
const TEAMMATE_H = makeHandle("u_teammate", "teammate", "2001")

const createWsEnv = (onlyBotTaskUpdate = false) => {
  const wsPayloads: Obj[] = []
  const env = makeApiEnv(SECRET, {
    wsFetch: vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.body) {
        const parsed = JSON.parse(String(init.body)) as Obj
        if (onlyBotTaskUpdate) {
          const ev = (parsed.event ?? parsed) as Obj
          if (ev.type === "community:bot_task.update") wsPayloads.push(ev)
        } else {
          wsPayloads.push(parsed)
        }
      }
      return Response.json({ ok: true, sent: 1 })
    }),
  })
  return { env, wsPayloads }
}

const resolvedRef = (extra: Obj = {}) => ({
  ok: true, channelId: "ch_1", messageId: "msg_1", authorId: "owner_1", authorIsVisibleBot: false,
  channel: { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
  ...extra,
})

const sendMark = (env: TestEnv, property: Obj, method: "PUT" | "DELETE" = "PUT", seq = 1) =>
  req.bot(method, "/api/community/messages/resolve/properties", {
    env,
    body: { channel: "/team#1234/general", seq, property: { type: "mark", value: true, ...property } },
  })

const expectMark = async <T = Obj>(
  env: TestEnv,
  property: Obj,
  status = 200,
  method: "PUT" | "DELETE" = "PUT",
  seq = 1,
) => {
  const res = await sendMark(env, property, method, seq)
  expect(res.status).toBe(status)
  return (await res.json()) as T
}

const makePrevMark = (
  note: string,
  state: MarkState = "running",
  byIds: string[] = [],
  updatedAt = ts("01:05:00"),
  extra: Obj = {},
) => ({
  id: "mk_1", note, following: state !== "hold", blocked: state === "blocked", hold: state === "hold",
  blockedBy: state === "blocked" ? byIds : [], holdBy: state === "hold" ? byIds : [], updatedAt, ...extra,
})

const makeMarkResult = (
  note: string | null,
  state: MarkState = "running",
  byIds?: string[],
  updatedAt = ts("01:05:00"),
  extra: Obj = {},
) => ({
  following: state === "hold" ? 0 : 1, blocked: state === "blocked" ? 1 : 0, hold: state === "hold" ? 1 : 0,
  blockedBy: state === "blocked" && byIds ? JSON.stringify(byIds) : null,
  holdBy: state === "hold" && byIds ? JSON.stringify(byIds) : null,
  note, updatedAt, ...extra,
})

const makeFollowMark = (blockedByIds?: string[]) => ({
  messageId: "msg_1", channelId: "ch_1", seq: 1, createdAt: ts("00:58:00"),
  ...(blockedByIds ? { blocked: true, blockedByIds } : {}),
})
const makePeerBotMarks = (note: string, updatedAt: string) =>
  new Map([["msg_1", [{ handle: "@Peer#0002", note, blocked: true, blockedBy: ["@gus#1813"], updatedAt }]]])

const stepMark = (prev: Obj | null, next: Obj, opts?: StepOpts) => {
  if (opts?.clear) {
    q.communityMessageMark.markMessage.mockClear()
    q.communityBotTask.appendBotTaskEvent.mockClear()
  }
  q.communityMessageMark.getMessageMark.mockResolvedValueOnce(prev)
  if (opts?.handles) q.user.getUsersByHandlesInternal.mockResolvedValueOnce(opts.handles)
  q.communityMessageMark.markMessage.mockResolvedValueOnce(next)
  if (opts?.following) q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValueOnce(opts.following)
  if (opts?.users) q.user.getUsersByIdsInternal.mockResolvedValueOnce(opts.users)
  if (opts?.otherMarks) q.communityMessageMark.listOtherBotMarks.mockResolvedValueOnce(opts.otherMarks)
}

const expectTaskEvent = (match: Obj) =>
  expect(q.communityBotTask.appendBotTaskEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining(match))
const expectMarkCall = (matcher: unknown) =>
  expect(q.communityMessageMark.markMessage).toHaveBeenCalledWith(expect.anything(), matcher)
const expectNoBotKeys = (obj: Obj) => {
  expect("isBot" in obj).toBe(false)
  expect("discriminator" in obj).toBe(false)
}
const expectMarkState = (body: Obj, state: MarkState, by?: string[], extra: Obj = {}) =>
  expect(body).toMatchObject({
    following: state !== "hold",
    blocked: state === "blocked",
    hold: state === "hold",
    ...(by ? { [state === "hold" ? "holdBy" : "blockedBy"]: by } : {}),
    ...extra,
  })

const BASE_TASK_ROW = {
  botId: "bot_1", channelId: "ch_1", messageAuthorIsVisibleBot: 0, messageCreatedAt: ts("00:55:00"),
  channelName: "design-review", channelType: "text", serverId: "srv_1", parentChannelId: null,
}
const makeListMark = (messageId: string, messageSeq: number, messageContent: string, extra: Obj = {}) => ({
  ...BASE_TASK_ROW, messageId, note: null, blocked: 0, hold: 0,
  createdAt: ts("01:00:00"), updatedAt: ts("01:05:00"), messageContent, messageSeq, ...extra,
})
const makeDoneEvent = (messageId: string, messageSeq: number, note: string, extra: Obj = {}) => ({
  ...BASE_TASK_ROW, messageId, note, createdAt: ts("00:40:00"), messageContent: "Task", messageSeq, ...extra,
})
const makeActiveMark = (botId: string, note: string, extra: Obj = {}) =>
  ({ botId, note, blocked: 0, createdAt: ts("01:00:00"), updatedAt: ts("01:05:00"), ...extra })
const makeTaskEvent = (
  id: string,
  botId: string,
  kind: string,
  note: string,
  createdAt: string,
  blockedBy?: string | null,
) => ({ id, botId, kind, note, ...(blockedBy !== undefined ? { blockedBy } : {}), createdAt })

const BASE_MSG = {
  channelId: "ch_1", authorId: "owner_1", authorName: "Owner", authorImage: null,
  authorAvatarVersion: 0, type: "default", replyToId: null,
}
const msgRow = (id: string, content: string, seq: number, extra: Obj = {}) =>
  ({ ...BASE_MSG, id, content, seq, deletedAt: null, createdAt: ts("00:50:00"), ...extra })
const replyRow = (id: string, content: string, seq: number, extra: Obj = {}) =>
  ({ ...BASE_MSG, id, content, seq, hasAttachments: false, createdAt: ts("01:01:00"), ...extra })

const mockDetail = (
  id: string,
  content: string,
  seq: number,
  opts: { msg?: Obj; detail?: Obj; ch?: Obj; access?: Obj } = {},
) => {
  q.communityMessage.getMessage.mockResolvedValueOnce(msgRow(id, content, seq, opts.msg))
  mockRequireMessageSurfaceAccess.mockResolvedValueOnce({
    ok: true,
    value: {
      surface: "channel",
      canSend: true,
      channel: {
        id: "ch_1", name: "design-review", type: "text", serverId: "srv_1",
        parentChannelId: null, archived: false, ...opts.ch,
      },
      ...opts.access,
    },
  })
  q.communityBotTask.getOwnerBotTaskDetailData.mockResolvedValueOnce({
    activeMarks: [makeActiveMark("bot_1", "Working")], doneEvents: [], events: [], hasMoreEvents: false,
    directReplies: [], threadReplies: [], hasMoreThreadReplies: false,
    threadChannelId: null, threadArchived: false, sourceHasAttachments: false, ...opts.detail,
  })
}

const getTask = (env: TestEnv, path: string) => req.human("GET", `/api/community/bots/tasks/${path}`, { env })
const expectTask = async <T = TaskDetailBody>(env: TestEnv, path: string, status = 200) => {
  const res = await getTask(env, path)
  expect(res.status).toBe(status)
  return (await res.json()) as T
}
const getProps = (env: TestEnv) =>
  req.bot("GET", "/api/community/messages/resolve/properties?ref=%2Fteam%231234%2Fgeneral&seq=1", { env })

describe("Bot Tasks API & blocked mark lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession({ userId: "owner_1" }))
    q.communityReaction.listReactionsByMessageIds.mockResolvedValue([])
    q.communityReaction.getReactionDetailsActors.mockResolvedValue([])
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(
      makeRunnerKeyAuth({ agentId: "bot_1", userId: "owner_1" }),
    )
    q.user.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, ownerUserId: "owner_1", deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    q.communityMessageMark.listOtherBotMarks.mockResolvedValue(new Map())
    q.communityMessageMark.listFollowingMarksForUserInChannel.mockResolvedValue([])
    q.communityBotFollow.hasBotChannelFollow.mockResolvedValue(false)
    q.communityBotFollow.buildSetBotChannelFollowStatement.mockResolvedValue(undefined)
    q.communityBotFollow.buildClearBotChannelFollowStatement.mockResolvedValue(undefined)
    q.communityBotFollow.getFollowingBotPublicProfile.mockResolvedValue({
      id: "bot_1", name: "Alli", discriminator: "6011", image: null, avatarVersion: 0,
    })
    q.communityChannel.getThreadChannelByParentMessage.mockResolvedValue(null)
    q.communityChannel.filterChannelVisibleUserIds.mockImplementation(
      async (_db: unknown, _ch: unknown, ids: string[]) => new Set(ids),
    )
    q.communityFriendship.checkFriendshipRelationsBatch.mockResolvedValue({
      acceptedTargetIds: new Set<string>(), blockedTargetIds: new Set<string>(), usersById: new Map(),
    })
    q.communityMember.getMembersByUserIds.mockResolvedValue([])
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValue(new Set<string>())
    q.communityAttachment.listByMessageIds.mockResolvedValue([])
    q.communityBotTask.getOwnerBotTaskDetailPreflight.mockImplementation(
      async (dbArg: unknown, ownerId: string, msgId: string) => {
        const [ownedBots, sourceMessage] = await Promise.all([
          q.communityBot.listBotsForOwner(dbArg, ownerId),
          q.communityMessage.getMessage(dbArg, msgId),
        ])
        const authRow = sourceMessage && sourceMessage.deletedAt === null && ownedBots.length > 0
          ? await mockRequireMessageSurfaceAccess(dbArg, sourceMessage.channelId, ownerId, { computeCanSend: true })
          : { ok: false, status: 404, error: "not found" }
        return { ownedBots, sourceMessage, authRow }
      },
    )
  })

  it("handles blocked validation, auto-follow pause/resume, progress/resumed/done events, and standalone BOT_TASK_UPDATE", async () => {
    const { env, wsPayloads } = createWsEnv()
    mockResolveMessageRefForBot.mockResolvedValue(resolvedRef())
    const followReset = (blockedBy?: string[]) => ({
      state: "following",
      resetBackoff: true,
      ...(blockedBy ? { blockedByRef: { "/team#1234/general#1": blockedBy } } : {}),
    })

    // Validation errors for blocked & blockedBy (#9110)
    const invalidBlocked: Array<[Obj, ("PUT" | "DELETE")?]> = [
      [{ blocked: "yes" }],
      [{ blocked: true }, "DELETE"],
      [{ blockedBy: ["@gus#1813"] }, "DELETE"],
      [{ blocked: true, blockedBy: [] }],
      [{ blocked: true, blockedBy: ["not-a-handle"] }],
      [{ blocked: true, blockedBy: Array.from({ length: 11 }, (_, i) => `@u${i}#0001`) }],
      [{ blocked: false, blockedBy: ["@gus#1813"] }],
    ]
    for (const [prop, method] of invalidBlocked) {
      expect((await sendMark(env, prop, method)).status).toBe(400)
    }
    expect(await expectMark(env, { blocked: true }, 400)).toMatchObject({
      error: expect.stringContaining("blockedBy is required"),
      hint: expect.stringContaining('"blockedBy":["@handle#NNNN"]'),
    })
    // P2-3: raw array length > 50 rejected before deduplication
    const oversize = Array.from({ length: 51 }, () => "@gus#1813")
    expect((await sendMark(env, { blocked: true, blockedBy: oversize })).status).toBe(400)
    expect(q.user.getUsersByHandlesInternal).not.toHaveBeenCalled()

    // P1-1: blockedBy on an existing non-blocked mark -> 400 BEFORE any blockedBy DB lookup
    q.user.getUsersByHandlesInternal.mockClear()
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(makePrevMark("Running", "running", [], ts("00:58:00")))
    expect((await sendMark(env, { blockedBy: ["@gus#1813"] })).status).toBe(400)
    expect(q.user.getUsersByHandlesInternal).not.toHaveBeenCalled()

    // P2-2: self-blocking rejected with 400 + self-correcting hint
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null)
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([makeHandle("bot_1", "Alli", "6011", "owner_1")])
    expect(await expectMark(env, { blocked: true, blockedBy: ["@Alli#6011"] }, 400)).toMatchObject({
      error: "blockedBy cannot include your own handle",
      hint: expect.stringContaining("blockedBy"),
    })

    // P0-1: unknown/deleted handle AND out-of-scope stranger handle return identical 400 (0 enumeration oracle)
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null)
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([null])
    const unknownBody = await expectMark<{ error: string; hint: string }>(
      env, { blocked: true, blockedBy: ["@ghost#9999"] }, 400,
    )
    expect(unknownBody.error).toBe("unknown or unavailable blockedBy handle(s): @ghost#9999")

    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(null)
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([makeHandle("u_stranger", "stranger", "7777")])
    q.communityChannel.filterChannelVisibleUserIds.mockResolvedValueOnce(new Set())
    q.communityFriendship.checkFriendshipRelationsBatch.mockResolvedValueOnce({
      acceptedTargetIds: new Set(), blockedTargetIds: new Set(), usersById: new Map(),
    })
    q.communityMember.getMembersByUserIds.mockResolvedValueOnce([])
    const strangerBody = await expectMark<{ error: string; hint: string }>(
      env, { blocked: true, blockedBy: ["@stranger#7777"] }, 400,
    )
    expect(strangerBody.error).toBe("unknown or unavailable blockedBy handle(s): @stranger#7777")
    expect(strangerBody.hint).toBe(unknownBody.hint)
    expect(q.communityMessageMark.markMessage).not.toHaveBeenCalled()

    // P0-1 positive paths: owner + sibling bot (0 scope DB calls), accepted friend, same-server member
    q.communityChannel.filterChannelVisibleUserIds.mockClear()
    const famNext = makeMarkResult(
      "Waiting on family", "blocked", ["owner_1", "bot_sibling"], ts("00:57:00"), { following: 0 },
    )
    stepMark(null, famNext, {
      handles: [makeHandle("owner_1", "owner", "1001"), makeHandle("bot_sibling", "Sibling", "6012", "owner_1")],
    })
    const famProp = { blocked: true, blockedBy: ["@owner#1001", "@Sibling#6012"], note: "Waiting on family" }
    expect((await sendMark(env, famProp)).status).toBe(200)
    expect(q.communityChannel.filterChannelVisibleUserIds).not.toHaveBeenCalled()

    const peerNext = makeMarkResult(
      "Waiting on peers", "blocked", ["u_friend", "u_servermate"], ts("00:57:30"), { following: 0 },
    )
    stepMark(null, peerNext, {
      handles: [makeHandle("u_friend", "friend", "3001"), makeHandle("u_servermate", "mate", "3002")],
    })
    q.communityChannel.filterChannelVisibleUserIds.mockResolvedValueOnce(new Set())
    q.communityFriendship.checkFriendshipRelationsBatch.mockResolvedValueOnce({
      acceptedTargetIds: new Set(["u_friend"]), blockedTargetIds: new Set(), usersById: new Map(),
    })
    q.communityMember.getMembersByUserIds.mockResolvedValueOnce([{ userId: "u_servermate" }])
    const peerProp = { blocked: true, blockedBy: ["@friend#3001", "@mate#3002"], note: "Waiting on peers" }
    expect(await expectMark(env, peerProp)).toMatchObject({ blocked: true, blockedBy: ["@friend#3001", "@mate#3002"] })
    q.communityMessageMark.markMessage.mockClear()
    q.communityBotTask.appendBotTaskEvent.mockClear()

    // 1. Initial create -> 'marked' + running
    stepMark(null, makeMarkResult("Starting", "running", undefined, ts("00:58:00")))
    expect((await sendMark(env, { note: "  Starting  " })).status).toBe(200)
    expectTaskEvent({ kind: "marked", note: "Starting" })

    // 2. Note update -> 'progress'
    const prevStart = makePrevMark("Starting", "running", [], ts("00:58:00"))
    stepMark(prevStart, makeMarkResult("Halfway", "running", undefined, ts("01:00:00")))
    expect((await sendMark(env, { note: "Halfway" })).status).toBe(200)
    expectTaskEvent({ kind: "progress", note: "Halfway" })

    // 3. blocked:true + blockedBy keeps following:true (even if legacy follow:false) + clears hold + WS
    const prevHalf = makePrevMark("Halfway", "running", [], ts("01:00:00"))
    stepMark(prevHalf, makeMarkResult("Need decision", "blocked", ["u_gus"]), {
      handles: [GUS_H],
      following: [makeFollowMark(["u_gus"])],
      users: [GUS_U],
      otherMarks: makePeerBotMarks("Waiting too", ts("01:04:00")),
    })
    const blkProp = { blocked: true, blockedBy: ["@gus#1813", "gus#1813"], follow: false, note: "Need decision" }
    expectMarkState(await expectMark(env, blkProp), "blocked", ["@gus#1813"], {
      otherBotMarks: [{ handle: "@Peer#0002", blocked: true, blockedBy: ["@gus#1813"] }],
      follow: {
        state: "following",
        markRefs: ["/team#1234/general#1"],
        blockedByRef: { "/team#1234/general#1": ["@gus#1813"] },
      },
    })
    expectMarkCall(expect.objectContaining({ blocked: true, hold: false, following: true, blockedBy: ["u_gus"] }))
    expectTaskEvent({ kind: "blocked", note: "Need decision", blockedBy: ["u_gus"] })
    await vi.waitFor(() => {
      expect(wsPayloads.some((p) => {
        const ev = (p.event ?? p) as Obj
        return ev.type === "community:bot_task.update" && ev.state === "blocked"
      })).toBe(true)
    })

    // 3e. hold validation & 3-state transitions (blocked -> hold -> running, hold -> blocked, note-only on hold)
    const invalidHold: Array<[Obj, ("PUT" | "DELETE")?]> = [
      [{ hold: "yes" }],
      [{ hold: true }, "DELETE"],
      [{ hold: true, blockedBy: ["@gus#1813"] }],
      [{ holdBy: ["@gus#1813"] }, "DELETE"],
      [{ hold: true, holdBy: [] }],
      [{ hold: false, holdBy: ["@gus#1813"] }],
      [{ blocked: true, holdBy: ["@gus#1813"] }],
      [{ blockedBy: ["@gus#1813"], holdBy: ["@gus#1813"] }],
      [{ holdBy: ["bad"] }],
    ]
    for (const [prop, method] of invalidHold) {
      expect((await sendMark(env, prop, method)).status).toBe(400)
    }
    expect(await expectMark(env, { blocked: true, blockedBy: ["@gus#1813"], hold: true }, 400)).toMatchObject({
      error: "blocked and hold cannot both be true",
    })
    expect(await expectMark(env, { hold: true }, 400)).toMatchObject({ error: "holdBy is required when hold is true" })
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(makePrevMark("Running"))
    expect((await sendMark(env, { holdBy: ["@gus#1813"] })).status).toBe(400)
    q.communityMessageMark.getMessageMark.mockResolvedValueOnce(makePrevMark("Running"))
    q.user.getUsersByHandlesInternal.mockResolvedValueOnce([makeHandle("bot_1", "Alli", "0001", "owner_1")])
    expect(await expectMark(env, { hold: true, holdBy: ["@Alli#0001"] }, 400)).toMatchObject({
      error: "holdBy cannot include your own handle",
    })

    // blocked -> hold: requires holdBy, auto-clears blocked/blockedBy, sets following:false, unfollows channel
    const wsBeforeHold = wsPayloads.length
    stepMark(
      makePrevMark("Need decision", "blocked", ["u_gus"]),
      makeMarkResult("Deferred to next week", "hold", ["u_gus"], ts("01:05:10")),
      { clear: true, handles: [GUS_H], following: [] },
    )
    const holdBody = await expectMark(env, { hold: true, holdBy: ["@gus#1813"], note: "Deferred to next week" })
    expectMarkState(holdBody, "hold", ["@gus#1813"], { follow: { state: "unfollowed" } })
    expect("blockedBy" in holdBody).toBe(false)
    expectMarkCall(expect.objectContaining({
      hold: true, holdBy: ["u_gus"], blocked: false, blockedBy: null, following: false, note: "Deferred to next week",
    }))
    expectTaskEvent({ kind: "hold", note: "Deferred to next week", blockedBy: ["u_gus"] })
    await vi.waitFor(() => expect(wsPayloads.length).toBeGreaterThan(wsBeforeHold))

    // Note-only update on held mark preserves hold:true, holdBy, and following:false
    stepMark(
      makePrevMark("Deferred to next week", "hold", ["u_gus"], ts("01:05:10")),
      makeMarkResult("Deferred until Q2", "hold", ["u_gus"], ts("01:05:12")),
      { clear: true, users: [GUS_U], following: [] },
    )
    expectMarkState(await expectMark(env, { note: "Deferred until Q2" }), "hold", ["@gus#1813"])
    expectMarkCall(expect.not.objectContaining({
      following: expect.anything(), hold: expect.anything(), holdBy: expect.anything(), blocked: expect.anything(),
    }))
    expectTaskEvent({ kind: "progress", note: "Deferred until Q2" })

    // Updating holdBy alone while already on hold keeps hold:true + following:false and appends 'hold' event
    stepMark(
      makePrevMark("Deferred until Q2", "hold", ["u_gus"], ts("01:05:12")),
      makeMarkResult("Deferred until Q2", "hold", ["u_jordan"], ts("01:05:13")),
      { clear: true, handles: [JORDAN_H], following: [] },
    )
    expectMarkState(await expectMark(env, { holdBy: ["@jordan#2002"] }), "hold", ["@jordan#2002"])
    expectMarkCall(expect.objectContaining({ holdBy: ["u_jordan"] }))
    expectTaskEvent({ kind: "hold", blockedBy: ["u_jordan"] })

    // hold:false -> resumes running (following:true, clears holdBy:null, resets backoff, appends 'resumed')
    const prevHeldJordan = makePrevMark("Deferred until Q2", "hold", ["u_jordan"], ts("01:05:13"))
    stepMark(prevHeldJordan, makeMarkResult("Back on it", "running", undefined, ts("01:05:14")), {
      clear: true, following: [makeFollowMark()],
    })
    const unholdBody = await expectMark(env, { hold: false, note: "Back on it" })
    expectMarkState(unholdBody, "running", undefined, { follow: followReset() })
    expect("holdBy" in unholdBody).toBe(false)
    expectMarkCall(expect.objectContaining({ hold: false, holdBy: null, following: true }))
    expectTaskEvent({ kind: "resumed", note: "Back on it" })

    // hold -> blocked: clears hold:false & holdBy:null, sets blocked:true + following:true, resets backoff
    stepMark(
      prevHeldJordan,
      makeMarkResult("Need confirmation to restart", "blocked", ["u_gus"], ts("01:05:16")),
      { clear: true, handles: [GUS_H], following: [makeFollowMark(["u_gus"])], users: [GUS_U] },
    )
    const h2bProp = { blocked: true, blockedBy: ["@gus#1813"], note: "Need confirmation to restart" }
    expectMarkState(await expectMark(env, h2bProp), "blocked", ["@gus#1813"], { follow: followReset(["@gus#1813"]) })
    expectMarkCall(expect.objectContaining({
      hold: false, holdBy: null, blocked: true, blockedBy: ["u_gus"], following: true,
    }))
    expectTaskEvent({ kind: "blocked", blockedBy: ["u_gus"] })

    // 3b. Note-only update on already-blocked mark preserves existing blockedBy
    q.communityMessageMark.markMessage.mockClear()
    stepMark(
      makePrevMark("Need decision", "blocked", ["u_gus"], ts("01:05:00"), { following: false }),
      makeMarkResult("Need decision ASAP", "blocked", ["u_gus"], ts("01:05:20"), { following: 0 }),
      { users: [GUS_U] },
    )
    expect(await expectMark(env, { note: "Need decision ASAP" })).toMatchObject({
      blocked: true,
      blockedBy: ["@gus#1813"],
    })
    expectMarkCall(expect.not.objectContaining({ blockedBy: expect.anything() }))

    // 3c. Updating blockedBy while already blocked heals legacy following:false -> following:true + resetBackoff
    stepMark(
      makePrevMark("Need decision ASAP", "blocked", ["u_gus"], ts("01:05:20"), { following: false }),
      makeMarkResult("Need decision ASAP", "blocked", ["u_jordan"], ts("01:05:40")),
      { clear: true, handles: [JORDAN_H], following: [makeFollowMark(["u_jordan"])], users: [JORDAN_U] },
    )
    expectMarkState(await expectMark(env, { blockedBy: ["@jordan#2002"] }), "blocked", ["@jordan#2002"], {
      follow: followReset(["@jordan#2002"]),
    })
    expectMarkCall(expect.objectContaining({ following: true, blockedBy: ["u_jordan"] }))
    expectTaskEvent({ kind: "blocked", blockedBy: ["u_jordan"] })

    // 3d. GET /messages/resolve/properties uses single-wave getMessageMarkWithBlockedByHandles (0 extra user wave)
    q.user.getUsersByIdsInternal.mockClear()
    const mkWithBlk = makePrevMark("Need decision ASAP", "blocked", ["u_jordan"], ts("01:05:40"), { following: false })
    q.communityMessageMark.getMessageMarkWithBlockedByHandles.mockResolvedValueOnce({
      ...mkWithBlk, blockedByHandles: ["@jordan#2002"],
    })
    q.communityMessageMark.listOtherBotMarks.mockResolvedValueOnce(makePeerBotMarks("Blocked", ts("01:05:00")))
    const expectGetMarkProp = async (expected: Obj) => {
      const res = await getProps(env)
      expect(res.status).toBe(200)
      expect(q.user.getUsersByIdsInternal).not.toHaveBeenCalled()
      const props = ((await res.json()) as { properties: Obj[] }).properties
      expect(props.find((p) => p.type === "mark")).toMatchObject({ type: "mark", value: true, ...expected })
    }
    await expectGetMarkProp({
      blocked: true,
      blockedBy: ["@jordan#2002"],
      otherBotMarks: [{ handle: "@Peer#0002", blocked: true, blockedBy: ["@gus#1813"] }],
    })
    q.communityMessageMark.getMessageMarkWithBlockedByHandles.mockResolvedValueOnce({
      ...makePrevMark("Deferred", "hold", ["u_gus"], ts("01:05:45")),
      blockedByHandles: [],
      holdByHandles: ["@gus#1813"],
    })
    q.communityMessageMark.listOtherBotMarks.mockResolvedValueOnce(new Map())
    await expectGetMarkProp({ hold: true, holdBy: ["@gus#1813"] })

    // 4. blocked:false with omitted follow -> resumes following:true, clears blockedBy:null + 'resumed'
    stepMark(mkWithBlk, makeMarkResult("Got answer", "running", undefined, ts("01:06:00")))
    const resumedBody = await expectMark(env, { blocked: false, note: "Got answer" })
    expect(resumedBody.blocked).toBe(false)
    expect("blockedBy" in resumedBody).toBe(false)
    expectMarkCall(expect.objectContaining({ blocked: false, following: true, blockedBy: null }))
    expectTaskEvent({ kind: "resumed", note: "Got answer", blockedBy: null })

    // 5. legacy follow-only payload -> silently tolerated (N->N+1), ignored (no following mutation), 0 task events
    const prevGot = makePrevMark("Got answer", "running", [], ts("01:06:00"))
    stepMark(prevGot, { following: 1, blocked: false, note: "Got answer", updatedAt: ts("01:07:00") }, { clear: true })
    expect((await sendMark(env, { follow: false })).status).toBe(200)
    expectMarkCall(expect.not.objectContaining({ following: expect.anything() }))
    expect(q.communityBotTask.appendBotTaskEvent).not.toHaveBeenCalled()

    // 5b. note: null clear -> broadcasts WS_EVENTS.BOT_TASK_UPDATE without appending a progress event (P2-3)
    const wsBeforeClear = wsPayloads.length
    stepMark(prevGot, makeMarkResult(null, "running", undefined, ts("01:07:30")), { clear: true })
    expect((await sendMark(env, { note: null })).status).toBe(200)
    expect(q.communityBotTask.appendBotTaskEvent).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(wsPayloads.length).toBeGreaterThan(wsBeforeClear))

    // 6. remove -> appends 'done' with preserved note
    q.communityMessageMark.unmarkMessage.mockResolvedValueOnce({ following: 1, note: "Got answer" })
    expect((await sendMark(env, {}, "DELETE")).status).toBe(200)
    expectTaskEvent({ kind: "done", note: "Got answer" })
  })

  it("serves GET /tasks (empty, blocked, running, done + clipping) and GET /tasks/:messageId (hydrated, canReply, archived, 403/404)", async () => {
    const env = makeApiEnv(SECRET)

    // Empty when owner has no bots
    q.communityBot.listBotsForOwner.mockResolvedValueOnce([])
    q.communityAgentInbox.listAccessVisibleAnchorScopeForUser.mockResolvedValueOnce({ anchorChannelIds: [] })
    expect(await (await req.human("GET", "/api/community/bots/tasks", { env })).json()).toEqual({ tasks: [] })

    // Populated multi-bot list (owned bots only): owner human, other human teammate, bot-authored blockedBy-owner
    q.communityBot.listBotsForOwner.mockResolvedValue([
      { id: "bot_1", name: "Alli", image: null, avatarVersion: 0 },
      { id: "bot_2", name: "Sam", image: null, avatarVersion: 0 },
    ])
    q.communityAgentInbox.listAccessVisibleAnchorScopeForUser.mockResolvedValue({ anchorChannelIds: ["ch_1"] })
    const longLine = "A".repeat(300)
    const holdContent = [
      "<!-- hidden -->",
      '||secret|| [[> #7 "ship"]] @Alice#1234 [alook-ui](x) $$a + b$$',
      "Second line",
    ].join("\n")
    q.communityBotTask.listOwnerBotTaskData.mockResolvedValue({
      activeMarks: [
        makeListMark("msg_1", 41, `${longLine}\nDetails`, {
          note: longLine, blocked: 1, blockedBy: '["owner_1"]', updatedAt: ts("01:10:00"),
          authorId: "owner_1", authorName: "Gus", authorImage: "avatar:beam:Gus", authorAvatarVersion: 0,
        }),
        makeListMark("msg_2", 42, "   ", {
          botId: "bot_2", createdAt: ts("01:02:00"), updatedAt: null, messageCreatedAt: ts("01:00:00"),
        }),
        makeListMark("msg_hold", 43, holdContent, {
          note: "Deferred to Q2", hold: 1, holdBy: '["owner_1"]', createdAt: ts("01:01:00"), updatedAt: ts("01:09:00"),
          messageCreatedAt: ts("00:59:00"), authorId: "u_nina",
          authorName: null, authorImage: null, authorAvatarVersion: null,
        }),
        makeListMark("msg_bot_blk_owner", 44, "Bot message needing owner", {
          messageAuthorIsVisibleBot: 1, note: "Need owner OK", blocked: 1, blockedBy: '["owner_1"]',
          createdAt: ts("01:00:30"), updatedAt: ts("01:09:30"), messageCreatedAt: ts("00:58:00"),
          authorId: "bot_2", authorName: "Sam", authorImage: null, authorAvatarVersion: 0,
        }),
        makeListMark("msg_bot_run", 45, "Should be excluded", {
          messageAuthorIsVisibleBot: 1, note: "Bot running",
          createdAt: ts("01:03:00"), updatedAt: ts("01:08:00"), messageCreatedAt: ts("00:57:00"),
        }),
        makeListMark("msg_bot_blk_other", 46, "Prefix mismatch must be excluded", {
          messageAuthorIsVisibleBot: 1, note: "Blocked by other", blocked: 1, blockedBy: '["owner_1_extra"]',
          createdAt: ts("01:03:30"), updatedAt: ts("01:08:30"), messageCreatedAt: ts("00:57:30"),
        }),
        makeListMark("msg_1", 41, "Human task", {
          botId: "bot_foreign_peer", note: "Foreign peer", createdAt: ts("01:03:00"), updatedAt: ts("01:07:00"),
        }),
      ],
      recentDoneEvents: [
        makeDoneEvent("msg_1", 41, "QA complete", {
          botId: "bot_2", createdAt: ts("01:08:00"), messageContent: "Owner task",
        }),
        makeDoneEvent("msg_3", 39, "Shipped", {
          messageContent: "Completed human task", messageCreatedAt: ts("00:10:00"),
        }),
        makeDoneEvent("msg_bot_done", 47, "Visible-bot done excluded", {
          messageAuthorIsVisibleBot: 1, createdAt: ts("00:45:00"),
          messageContent: "Bot done", messageCreatedAt: ts("00:15:00"),
        }),
      ],
    })

    q.user.getUsersByIdsInternal.mockResolvedValueOnce([OWNER_U])
    const listRes = await req.human("GET", "/api/community/bots/tasks", { env })
    expect(listRes.status).toBe(200)
    expect(q.communityUserProfile.resolveHiddenBotIds).not.toHaveBeenCalled()
    expect(q.user.getUsersByIdsInternal).toHaveBeenCalledTimes(1)
    expect(q.user.getUsersByIdsInternal).toHaveBeenCalledWith(expect.anything(), ["owner_1"])
    const listBody = (await listRes.json()) as { tasks: TaskListItem[] }
    expect(listBody.tasks.map((t) => [t.id, t.status])).toEqual([
      ["msg_1", "blocked"], ["msg_bot_blk_owner", "blocked"],
      ["msg_2", "running"], ["msg_hold", "hold"], ["msg_3", "done"],
    ])
    expect(listBody.tasks[0]!.author).toEqual({ id: "owner_1", name: "Gus", avatar: "avatar:beam:Gus" })
    expectNoBotKeys(listBody.tasks[0]!.author!)
    expect(listBody.tasks[1]!.author).toEqual({ id: "bot_2", name: "Sam", avatar: "S" })
    expect(listBody.tasks[2]!.author).toBeUndefined()
    expect(listBody.tasks[3]!.author).toEqual({ id: "u_nina", name: "Unknown", avatar: "U" })
    const gusRef = [{ id: "owner_1", name: "Gus", avatar: "G" }]
    expect(listBody.tasks[0]!.blockedBy).toEqual(gusRef)
    expect(listBody.tasks[0]!.participants[0]!.blockedBy).toEqual(gusRef)
    expect(listBody.tasks[3]!.holdBy).toEqual(gusRef)
    expect(listBody.tasks[3]!.participants[0]!.holdBy).toEqual(gusRef)
    expectNoBotKeys(listBody.tasks[3]!.holdBy![0]!)
    expectNoBotKeys(listBody.tasks[0]!.blockedBy![0]!)
    expect(listBody.tasks[0]!.title.length).toBeLessThanOrEqual(120)
    expect(listBody.tasks[0]!.latestNote!.length).toBeLessThanOrEqual(280)
    expect(listBody.tasks[2]!.title).toBe("Untitled task")
    expect(listBody.tasks[3]!.title).toBe("[Spoiler] “ship” @Alice Math: a + b")
    expect(listBody.tasks[0]!.participants.map((p) => [p.botId, p.status])).toEqual([["bot_1", "blocked"], ["bot_2", "done"]])
    expect(listBody.tasks[0]!.participants.some((p) => p.botId === "bot_foreign_peer")).toBe(false)

    // Bot-token rejection: human-only endpoint rejects bot runner keys (401) even with valid contract header
    expect(
      (await req.bot("GET", "/api/community/bots/tasks", {
        env, headers: { "X-Alook-Community-Contract": String(BUSINESS_SCHEMA_VERSION) },
      })).status,
    ).toBe(401)

    // Detail: 404 when deleted/missing or channel access denied
    q.communityMessage.getMessage.mockResolvedValueOnce(null)
    expect((await getTask(env, "missing")).status).toBe(404)
    q.communityMessage.getMessage.mockResolvedValueOnce(
      msgRow("msg_secret", "secret", 1, { channelId: "ch_secret", authorId: "u_other", authorIsVisibleBot: 0 }),
    )
    mockRequireMessageSurfaceAccess.mockResolvedValueOnce({ ok: false, status: 403, error: "forbidden" })
    expect((await getTask(env, "msg_secret")).status).toBe(404)

    // Visible bot-authored message with running/hold/blocked-by-other/done mark -> 404 on detail!
    mockDetail("msg_bot_run", "Bot msg", 3, {
      msg: { authorId: "bot_2", authorIsVisibleBot: 1, authorName: "Sam", createdAt: ts("00:00:00") },
      detail: {
        activeMarks: [
          makeActiveMark("bot_1", "Running", { hold: 0, blockedBy: null }),
          makeActiveMark("bot_2", "Blocked by someone else", { blocked: 1, hold: 0, blockedBy: '["u_other"]' }),
        ],
        doneEvents: [{ id: "e_d", botId: "bot_1", note: "Done", createdAt: ts("01:06:00") }],
      },
    })
    expect((await getTask(env, "msg_bot_run")).status).toBe(404)
    expect(q.communityBotTask.getOwnerBotTaskDetailData).toHaveBeenLastCalledWith(
      expect.anything(), expect.objectContaining({ includeDoneEvents: false }),
    )

    // Other human teammate (or hidden foreign bot) message marked running by owned bot -> 200 on detail!
    mockDetail("msg_teammate_human", "Teammate human request", 4, {
      msg: { authorId: "u_other", authorIsVisibleBot: 0, authorName: "Teammate", createdAt: ts("00:00:00") },
      detail: { activeMarks: [makeActiveMark("bot_1", "Helping teammate", { hold: 0, blockedBy: null })] },
    })
    expect((await getTask(env, "msg_teammate_human")).status).toBe(200)
    expect(q.communityBotTask.getOwnerBotTaskDetailData).toHaveBeenLastCalledWith(
      expect.anything(), expect.objectContaining({ includeDoneEvents: true }),
    )

    // P1-4: 404 when only non-'done' orphan events exist without active marks (never fabricates 'done')
    mockDetail("msg_orphan", "hello", 2, {
      msg: { createdAt: ts("00:00:00") },
      detail: {
        activeMarks: [],
        events: [makeTaskEvent("e_orphan", "bot_1", "progress", "Stale progress", ts("00:50:00"))],
      },
    })
    expect((await getTask(env, "msg_orphan")).status).toBe(404)

    // Detail: 200 hydrated with owned-bot participants only, replies, events, blockedBy/holdBy, 0 authorIsBot leak
    q.user.getUsersByIdsInternal.mockClear()
    q.communityAttachment.listByMessageIds.mockClear()
    const peerAct = makeActiveMark("bot_foreign_peer", "Peer work", {
      hold: 1, blockedBy: null, holdBy: '["u_secret"]', createdAt: ts("01:02:00"), updatedAt: ts("01:07:00"),
    })
    const b1Act = makeActiveMark("bot_1", "Need input", {
      blocked: 1, blockedBy: '["owner_1","u_teammate"]', updatedAt: ts("01:10:00"),
    })
    mockDetail("msg_1", "Ship Phase 2", 41, {
      msg: { authorName: "Gus", createdAt: ts("00:55:00") },
      detail: {
        activeMarks: [b1Act, peerAct],
        doneEvents: [{ id: "e1", botId: "bot_2", note: "QA done", createdAt: ts("01:08:00") }],
        events: [
          makeTaskEvent("e1", "bot_2", "done", "QA done", ts("01:08:00"), null),
          makeTaskEvent("e_peer", "bot_foreign_peer", "hold", "Foreign hold", ts("01:09:00"), '["u_secret"]'),
          makeTaskEvent("e2", "bot_1", "blocked", "Need input", ts("01:10:00"), '["owner_1"]'),
        ],
        directReplies: [
          replyRow("r1", "Go with A", 42, { authorName: "Gus", replyToId: "msg_1", createdAt: ts("01:09:00") }),
        ],
        threadReplies: [
          replyRow("r2", "Thread note", 1, {
            channelId: "th_1", authorId: "bot_1", authorName: "Alli", createdAt: ts("01:11:00"),
          }),
        ],
        threadArchived: true,
      },
    })
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([makeUser("u_teammate", "Maya", "2222")])

    const detailBody = await expectTask(env, "msg_1")
    expect(q.user.getUsersByIdsInternal).toHaveBeenCalledTimes(1)
    expect(q.user.getUsersByIdsInternal).toHaveBeenCalledWith(expect.anything(), ["u_teammate"])
    expect(q.communityAttachment.listByMessageIds).not.toHaveBeenCalled()
    expect(q.communityUserProfile.resolveHiddenBotIds).not.toHaveBeenCalled()
    expect(detailBody.task.status).toBe("blocked")
    expect(detailBody.task.author).toEqual({ id: "owner_1", name: "Gus", avatar: "G" })
    expectNoBotKeys(detailBody.task.author!)
    expect(detailBody.task.blockedBy).toEqual([
      { id: "owner_1", name: "Gus", avatar: "G" },
      { id: "u_teammate", name: "Maya", avatar: "M" },
    ])
    expect(detailBody.events[1]!.blockedBy).toEqual(gusRef)
    expectNoBotKeys(detailBody.task.blockedBy![0]!)
    expect(detailBody.task.participants.map((p) => [p.botId, p.status])).toEqual([["bot_1", "blocked"], ["bot_2", "done"]])
    expect(detailBody.task.participants.some((p) => p.botId === "bot_foreign_peer")).toBe(false)
    expect(detailBody.sourceMessage.id).toBe("msg_1")
    expect("authorIsBot" in detailBody.sourceMessage).toBe(false)
    expect(detailBody.replies.every((r) => !("authorIsBot" in r))).toBe(true)
    expect(detailBody.replies.map((r) => r.id)).toEqual(["r1", "r2"])
    expect(detailBody.events.map((e) => e.botId)).toEqual(["bot_2", "bot_1"])
    expect(detailBody.canReply).toBe(true)

    expect((await getTask(env, "msg_1?before=badcursor")).status).toBe(400)
    expect((await getTask(env, "msg_1?limit=0")).status).toBe(400)

    // Forum post task WITH child thread -> replyChannelId === th_post & canReply === true
    const forumCh = { id: "ch_forum", name: "roadmap", type: "forum" }
    mockDetail("msg_forum", "Forum post task", 10, {
      msg: {
        channelId: "ch_forum", replyToId: "msg_parent", clientNonce: "viewer-nonce-1",
        embeds: JSON.stringify([
          { title: "Spec" },
          { kind: "pii_redactions", items: [{ filterName: "SecretKey" }] },
          { kind: "bot_trigger_request", payload: { id: "bt1" } },
        ]),
      },
      ch: forumCh,
      detail: {
        activeMarks: [makeActiveMark("bot_1", "Drafting")],
        events: [makeTaskEvent("ev_1", "bot_1", "marked", "Started", ts("01:00:00"))],
        threadReplies: [
          replyRow("tr_1", "First post reply", 1, { channelId: "th_post", clientNonce: "n_owner_reply", embeds: null }),
          replyRow("tr_2", "Second post reply", 2, {
            channelId: "th_post", authorId: "bot_1", authorName: "Alli", replyToId: "tr_old_page",
            clientNonce: "other-author-nonce", createdAt: ts("01:02:00"), hasAttachments: true,
            embeds: JSON.stringify([
              { url: "https://alook.ai" },
              { kind: "pii_redactions", items: [{ filterName: "BotSecret" }] },
            ]),
          }),
        ],
        threadChannelId: "th_post",
        sourceAttachments: [],
        sourceReplyTo: {
          id: "msg_parent", channelId: "ch_forum", authorId: "owner_1",
          authorName: "Owner", content: "Parent context",
        },
      },
    })
    q.communityAttachment.listByMessageIds.mockResolvedValueOnce([{
      id: "att_1", messageId: "tr_2", targetId: "th_post", filename: "shot.png",
      r2Key: "k/shot.png", contentType: "image/png", size: 2048, width: 320, height: 200,
    }])
    q.communityMessage.getMessagesByIdsInChannels.mockResolvedValueOnce([
      msgRow("tr_old_page", "Older thread reply", 0, { channelId: "th_post" }),
    ])
    const forumPage1 = await expectTask(env, "msg_forum?limit=2")
    expect(forumPage1).toMatchObject({
      canReply: true,
      replyChannelId: "th_post",
      threadChannelId: "th_post",
      hasMoreOlder: true,
      nextBeforeCursor: "2026-12-22T01:01:00.000Z|tr_1",
    })
    expect(forumPage1.sourceMessage.clientNonce).toBe("viewer-nonce-1")
    expect(forumPage1.sourceMessage.replyTo?.id).toBe("msg_parent")
    expect(forumPage1.sourceMessage.embeds).toEqual([{ title: "Spec" }])
    expect(forumPage1.replies.map((r) => r.id)).toEqual(["tr_1", "tr_2"])
    expect(forumPage1.replies[0]!.clientNonce).toBe("n_owner_reply")
    expect(forumPage1.replies[1]!.clientNonce).toBeUndefined()
    expect(forumPage1.replies[1]!.replyTo).toEqual({
      id: "tr_old_page", authorId: "owner_1", authorName: "Owner", text: "Older thread reply",
    })
    expect(q.communityAttachment.listByMessageIds).toHaveBeenLastCalledWith(expect.anything(), ["tr_2"])
    expect(forumPage1.replies[1]!.attachments).toHaveLength(1)
    expect(forumPage1.replies[1]!.embeds).toEqual([{ url: "https://alook.ai" }])
    expect(forumPage1.events).toEqual([])

    // Archived parent forum channel disables reply even when child thread itself is not archived
    mockDetail("msg_arch_forum", "Archived forum", 12, {
      msg: { channelId: "ch_forum_arch" },
      ch: { id: "ch_forum_arch", name: "old-roadmap", type: "forum", archived: true },
      detail: { threadChannelId: "th_unarchived" },
    })
    expect(await expectTask(env, "msg_arch_forum")).toMatchObject({ replyChannelId: "th_unarchived", canReply: false })

    // Same-millisecond pagination uses strict binary total order (createdAt DESC, id DESC)
    const sameMs = ts("03:00:00")
    const sameMsReplies = [
      replyRow("a", "a", 3, { replyToId: "msg_same_ms", createdAt: sameMs }),
      replyRow("B", "B", 2, { replyToId: "msg_same_ms", createdAt: sameMs }),
      replyRow("z", "z", 1, { replyToId: "msg_same_ms", createdAt: sameMs }),
    ]
    const collectedSameMsIds: string[] = []
    let cursor: string | null = null
    for (let p = 0; p < 3; p += 1) {
      mockDetail("msg_same_ms", "Same ms", 0, {
        msg: { createdAt: ts("00:00:00") },
        detail: {
          activeMarks: [makeActiveMark("bot_1", "Working", { createdAt: ts("00:01:00"), updatedAt: ts("00:05:00") })],
          directReplies: sameMsReplies,
        },
      })
      const qs: string = cursor
        ? `msg_same_ms?limit=1&before=${encodeURIComponent(cursor)}`
        : "msg_same_ms?limit=1"
      const body: { replies: Array<{ id: string }>; nextBeforeCursor: string | null } = await expectTask(env, qs)
      collectedSameMsIds.push(...body.replies.map((r) => r.id))
      cursor = body.nextBeforeCursor
    }
    expect(collectedSameMsIds).toEqual(["z", "a", "B"])
    expect(cursor).toBeNull()

    // Page 2 using nextBeforeCursor returns older event ev_1 with hasMoreOlder=false
    mockDetail("msg_forum", "Forum post task", 10, {
      msg: { channelId: "ch_forum" },
      ch: forumCh,
      detail: {
        activeMarks: [makeActiveMark("bot_1", "Drafting")],
        events: [makeTaskEvent("ev_1", "bot_1", "marked", "Started", ts("01:00:00"))],
        threadChannelId: "th_post",
      },
    })
    const page2Qs = `msg_forum?limit=2&before=${encodeURIComponent(forumPage1.nextBeforeCursor!)}`
    const forumPage2 = await expectTask(env, page2Qs)
    expect(forumPage2).toMatchObject({ hasMoreOlder: false, nextBeforeCursor: null, replies: [] })
    expect(forumPage2.events.map((e) => e.id)).toEqual(["ev_1"])

    // Reject 404 when no owned bot exists in marks or doneEvents (only foreign peer)
    mockDetail("msg_unbound_only", "Unbound bot task", 25, {
      detail: { activeMarks: [makeActiveMark("peer_visible", "Peer working")] },
    })
    expect((await getTask(env, "msg_unbound_only")).status).toBe(404)

    // Forum post task WITHOUT child thread -> replyChannelId=null & canReply=false
    mockDetail("msg_forum_nothread", "Orphan forum opener", 11, { msg: { channelId: "ch_forum" }, ch: forumCh })
    expect(await expectTask(env, "msg_forum_nothread")).toMatchObject({
      canReply: false, replyChannelId: null, threadChannelId: null, threadArchived: false,
    })

    // Hidden-as-human bot message (authorIsVisibleBot: 0) normalizes /api/community/bots/ avatar -> /users/
    mockDetail("msg_hid_src", "Hidden bot opener", 50, {
      msg: {
        authorId: "bot_hidden_src", authorIsVisibleBot: 0, authorName: "HiddenSrc",
        authorImage: "/api/community/bots/bot_hidden_src/avatar?v=2", authorAvatarVersion: 2, createdAt: ts("02:00:00"),
      },
      detail: {
        activeMarks: [makeActiveMark("bot_1", "Need owner OK", {
          blocked: 1, blockedBy: '["owner_1"]', createdAt: ts("02:01:00"), updatedAt: ts("02:01:00"),
        })],
        directReplies: [replyRow("r_hid", "Hidden reply", 51, {
          authorId: "bot_hidden_reply", authorName: "HiddenReply",
          authorImage: "/api/community/bots/bot_hidden_reply/avatar?v=4", authorAvatarVersion: 4,
          replyToId: "msg_hid_src", createdAt: ts("02:02:00"),
        })],
      },
    })
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([OWNER_U])
    const hidBody = await expectTask(env, "msg_hid_src")
    expect(hidBody.sourceMessage.authorAvatar).toBe("/api/community/users/bot_hidden_src/avatar?v=2")
    expect(hidBody.replies[0]?.authorAvatar).toBe("/api/community/users/bot_hidden_reply/avatar?v=4")
    expect("authorIsBot" in hidBody.sourceMessage).toBe(false)
    expect("authorIsVisibleBot" in hidBody.sourceMessage).toBe(false)
    expect("authorIsBot" in (hidBody.replies[0] ?? {})).toBe(false)

    // Text channel unarchived + child side thread archived -> canReply=true & threadArchived=true
    mockDetail("msg_arch_thread", "Text task with archived side thread", 30, {
      detail: { threadChannelId: "th_archived", threadArchived: true },
    })
    expect(await expectTask(env, "msg_arch_thread")).toMatchObject({
      canReply: true, replyChannelId: "ch_1", threadChannelId: "th_archived", threadArchived: true,
    })

    // Visible blocker pointing to hidden bot normalizes avatar -> /users/ with 0 isBot / #NNNN leak
    q.user.getUsersByIdsInternal.mockClear()
    q.communityAgentInbox.listAccessVisibleAnchorScopeForUser.mockResolvedValueOnce({ anchorChannelIds: ["ch_1"] })
    q.communityBotTask.listOwnerBotTaskData.mockResolvedValueOnce({
      activeMarks: [makeListMark("msg_hmb", 60, "Hide my bots blocker test", {
        note: "Waiting on hidden bot", blocked: 1,
        blockedBy: '["bot_hidden_blocker"]', messageCreatedAt: ts("00:50:00"),
      })],
      recentDoneEvents: [],
    })
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([makeUser("bot_hidden_blocker", "GhostBot", "8888", {
      image: "/api/community/bots/bot_hidden_blocker/avatar?v=3", avatarVersion: 3, isBot: true, ownerUserId: "u_other",
    })])
    const hmbListRes = await req.human("GET", "/api/community/bots/tasks", { env })
    expect(hmbListRes.status).toBe(200)
    const hmbListJson = (await hmbListRes.json()) as { tasks: TaskListItem[] }
    expect(hmbListJson.tasks[0]?.participants.map((p) => p.botId)).toEqual(["bot_1"])
    expect(hmbListJson.tasks[0]?.blockedBy).toEqual([
      { id: "bot_hidden_blocker", name: "GhostBot", avatar: "/api/community/users/bot_hidden_blocker/avatar?v=3" },
    ])
    expect(JSON.stringify(hmbListJson)).not.toContain("isBot")
    expect(JSON.stringify(hmbListJson)).not.toContain("#8888")

    // Off-page older 'blocked' event's blockedBy ID is NOT hydrated when sliced to limit=1
    q.user.getUsersByIdsInternal.mockClear()
    mockDetail("msg_hmb", "Hide my bots blocker test", 60, {
      detail: {
        activeMarks: [makeActiveMark("bot_1", "Running", { blockedBy: null, updatedAt: ts("01:10:00") })],
        events: [
          makeTaskEvent("ev_old_blocked", "bot_1", "blocked", "Old block", ts("01:01:00"), '["u_offpage_blocker"]'),
          makeTaskEvent("ev_new_resumed", "bot_1", "resumed", "Resumed", ts("01:10:00"), null),
        ],
      },
    })
    expect((await getTask(env, "msg_hmb?limit=1")).status).toBe(200)
    expect(q.user.getUsersByIdsInternal).not.toHaveBeenCalled()
  })

  it("gates appendBotTaskEvent and BOT_TASK_UPDATE WS on bot-authored messages while keeping all human-authored messages (owner + teammates)", async () => {
    const { env, wsPayloads: wsEvents } = createWsEnv(true)
    const prevBot = (note: string, state: MarkState = "running", by: string[] = [], at = ts("02:00:00")) =>
      makePrevMark(note, state, by, at, { id: "mk_o" })
    type GateCase = {
      seq?: number
      prop?: Obj
      prev?: Obj | null
      next?: Obj
      unmark?: Obj
      handles?: Obj[]
      users?: Obj[]
      clear?: boolean
      event?: Obj | null
      ws?: { count: number; messageId?: string; state?: string }
    }
    const runGate = async (gateCase: GateCase) => {
      if (gateCase.clear) q.communityBotTask.appendBotTaskEvent.mockClear()
      if (gateCase.unmark) {
        q.communityMessageMark.unmarkMessage.mockResolvedValueOnce(gateCase.unmark)
        expect((await sendMark(env, {}, "DELETE", gateCase.seq ?? 9)).status).toBe(200)
      } else {
        stepMark(gateCase.prev ?? null, gateCase.next!, {
          handles: gateCase.handles,
          users: gateCase.users,
          clear: gateCase.clear,
        })
        expect((await sendMark(env, gateCase.prop ?? {}, "PUT", gateCase.seq ?? 9)).status).toBe(200)
      }
      if (gateCase.event) expectTaskEvent(gateCase.event)
      else if (gateCase.event === null) expect(q.communityBotTask.appendBotTaskEvent).not.toHaveBeenCalled()
      if (gateCase.ws?.count === 0) {
        expect(wsEvents).toEqual([])
      } else if (gateCase.ws) {
        const { count, messageId, state } = gateCase.ws
        await vi.waitFor(() => expect(wsEvents).toHaveLength(count))
        if (messageId !== undefined || state !== undefined) {
          expect(wsEvents[count - 1]).toMatchObject({
            type: "community:bot_task.update",
            ...(messageId !== undefined ? { messageId } : {}),
            ...(state !== undefined ? { state } : {}),
          })
        }
      }
    }
    const teammateRef = resolvedRef({ messageId: "msg_teammate", authorId: "u_teammate" })

    // (2) Other human teammate (or hidden-as-human bot) message -> writes task events AND emits BOT_TASK_UPDATE
    mockResolveMessageRefForBot.mockResolvedValueOnce(teammateRef)
    await runGate({
      seq: 8,
      prop: { note: "Helping teammate" },
      next: makeMarkResult("Helping teammate", "running", undefined, ts("01:59:00")),
      event: { messageId: "msg_teammate", kind: "marked" },
      ws: { count: 1, messageId: "msg_teammate", state: "running" },
    })
    expect(mockResolveMessageRefForBot).toHaveBeenLastCalledWith(
      expect.anything(), "bot_1", expect.anything(),
      expect.objectContaining({ requireSurfaceAccess: true, visibilityForUserId: "owner_1" }),
    )
    mockResolveMessageRefForBot.mockResolvedValueOnce(teammateRef)
    await runGate({
      seq: 8,
      clear: true,
      unmark: { following: 1, blocked: 0, blockedBy: null, note: "Done for teammate" },
      event: { messageId: "msg_teammate", kind: "done" },
      ws: { count: 2 },
    })
    wsEvents.length = 0
    q.communityBotTask.appendBotTaskEvent.mockClear()

    mockResolveMessageRefForBot.mockResolvedValue(
      resolvedRef({ messageId: "msg_bot", authorId: "bot_2", authorIsVisibleBot: true }),
    )

    const prevOwnerBlk = prevBot("Need owner decision", "blocked", ["owner_1"], ts("02:02:00"))
    const botCases: GateCase[] = [
      // (3a) Visible bot-authored message marked running -> 0 appendBotTaskEvent, 0 BOT_TASK_UPDATE WS
      {
        prop: { note: "Working" },
        next: makeMarkResult("Working", "running", undefined, ts("02:00:00")),
        event: null,
        ws: { count: 0 },
      },
      // (3b) Visible bot-authored message marked hold: true, holdBy: [@gus#1813] -> 0 event, 0 WS
      {
        prop: { hold: true, holdBy: ["@gus#1813"], note: "Deferred" },
        prev: prevBot("Working"),
        next: makeMarkResult("Deferred", "hold", ["owner_1"], ts("02:00:30")),
        handles: [OWNER_H],
        event: null,
        ws: { count: 0 },
      },
      // (3c) Visible bot-authored message marked blockedBy someone else -> 0 event, 0 WS
      {
        prop: { blocked: true, blockedBy: ["@teammate#2001"], note: "Waiting on teammate" },
        prev: prevBot("Working"),
        next: makeMarkResult("Waiting on teammate", "blocked", ["u_teammate"], ts("02:01:00")),
        handles: [TEAMMATE_H],
        event: null,
        ws: { count: 0 },
      },
      // (3d) Visible bot-authored message unmarked while NOT blockedBy owner -> 0 event, 0 WS
      {
        unmark: { following: 1, blocked: 1, blockedBy: '["u_teammate"]', note: "Waiting on teammate" },
        event: null,
        ws: { count: 0 },
      },
      // (4a) Visible bot-authored message ENTERING blockedBy: [owner_1] -> 'blocked' event + WS
      {
        prop: { blocked: true, blockedBy: ["@gus#1813"], note: "Need owner decision" },
        next: makeMarkResult("Need owner decision", "blocked", ["owner_1"], ts("02:02:00")),
        handles: [OWNER_H],
        event: { kind: "blocked", blockedBy: ["owner_1"] },
        ws: { count: 1, messageId: "msg_bot", state: "blocked" },
      },
      // (4b) Note progress update while STAYING blockedBy: [owner_1] -> 'progress' event + WS blocked
      {
        clear: true,
        prop: { note: "Still waiting after retry" },
        prev: prevOwnerBlk,
        next: makeMarkResult("Still waiting after retry", "blocked", ["owner_1"], ts("02:02:30")),
        users: [OWNER_U],
        event: { kind: "progress", note: "Still waiting after retry" },
        ws: { count: 2, messageId: "msg_bot", state: "blocked" },
      },
      // (4c) Exiting blockedBy: [owner_1] via blocked: false -> skips event, emits WS done
      {
        clear: true,
        prop: { blocked: false, note: "Unblocked" },
        prev: prevOwnerBlk,
        next: makeMarkResult("Unblocked", "running", undefined, ts("02:03:00")),
        event: null,
        ws: { count: 3, messageId: "msg_bot", state: "done" },
      },
      // (4d) Exiting blockedBy: [owner_1] via hold: true -> skips event, emits WS done
      {
        clear: true,
        prop: { hold: true, holdBy: ["@gus#1813"], note: "Deferred" },
        prev: prevOwnerBlk,
        next: makeMarkResult("Deferred", "hold", ["owner_1"], ts("02:03:30")),
        handles: [OWNER_H],
        event: null,
        ws: { count: 4, messageId: "msg_bot", state: "done" },
      },
      // (4e) Exiting blockedBy via partial removal [owner_1, u_teammate] -> [u_teammate] -> skips event, WS done
      {
        clear: true,
        prop: { blockedBy: ["@teammate#2001"], note: "Only waiting on teammate now" },
        prev: prevBot("Waiting on both", "blocked", ["owner_1", "u_teammate"], ts("02:02:00")),
        next: makeMarkResult("Only waiting on teammate now", "blocked", ["u_teammate"], ts("02:04:00")),
        handles: [TEAMMATE_H],
        event: null,
        ws: { count: 5, messageId: "msg_bot", state: "done" },
      },
      // (4f) Exiting blockedBy: [owner_1] via DELETE unmark -> skips event, emits WS done
      {
        clear: true,
        unmark: { following: 1, blocked: 1, blockedBy: '["owner_1"]', note: "Resolved" },
        event: null,
        ws: { count: 6, messageId: "msg_bot", state: "done" },
      },
      // (4g) P2-1 TOCTOU guard: committed returnedMark overrides stale prevMark when concurrent writer set owner_1
      {
        clear: true,
        prop: { note: "Fresh note" },
        prev: prevBot("Old note", "running", [], ts("02:04:10")),
        next: makeMarkResult("Fresh note", "blocked", ["owner_1"], ts("02:04:20")),
        users: [OWNER_U],
        event: { kind: "progress", note: "Fresh note" },
        ws: { count: 7 },
      },
    ]
    for (const gateCase of botCases) {
      await runGate(gateCase)
    }
  })

  it("keeps canReply=true for archived forum post tasks while rejecting archived non-forum targets", async () => {
    const env = makeApiEnv(SECRET)
    const ownedBots = [{ id: "bot_1", name: "Alli", image: null, avatarVersion: 0 }]
    const holdDetail = {
      activeMarks: [makeActiveMark("bot_1", "Waiting on input", {
        blockedBy: null, hold: 1, holdBy: '["owner_1"]',
        createdAt: ts("01:00:00", "2026-12-29"), updatedAt: ts("01:00:00", "2026-12-29"),
      })],
      sourceAttachments: [], sourceReplyTo: null,
    }
    const forumParent = {
      id: "ch_forum", type: "forum", name: "ideas", serverId: "srv_1",
      parentChannelId: null, parentMessageId: null, archived: 0,
    }
    const archForumTh = {
      id: "th_forum_arch", type: "thread", name: "Archived post",
      parentChannelId: "ch_forum", parentMessageId: "msg_forum_opener", archived: 1,
    }
    const chat = (channelId: string, hms = "01:00:00") => ({
      channelId, authorName: "Gus", authorIsVisibleBot: false, type: "chat", createdAt: ts(hms, "2026-12-29"),
    })

    q.communityBot.listBotsForOwner.mockResolvedValue(ownedBots)
    q.user.getUsersByIdsInternal.mockResolvedValue([
      { id: "owner_1", name: "gus", discriminator: "1813", image: null, avatarVersion: 0 },
    ])

    // 1. Source message is a forum post opener whose child thread is archived -> canReply: true
    mockDetail("msg_forum_opener", "Archived forum post opener", 2, {
      msg: chat("ch_forum"), ch: forumParent,
      detail: { ...holdDetail, threadChannelId: "th_forum_arch", threadArchived: true },
    })
    expect(await expectTask(env, "msg_forum_opener")).toMatchObject({
      canReply: true, replyChannelId: "th_forum_arch", threadArchived: true,
    })

    // 2. Source message is a reply inside an archived forum post -> canReply: true
    mockDetail("msg_forum_reply", "Reply in archived forum post", 5, {
      msg: chat("th_forum_arch", "01:05:00"), ch: archForumTh,
      access: { parentChannel: forumParent }, detail: holdDetail,
    })
    expect(await expectTask(env, "msg_forum_reply")).toMatchObject({ canReply: true, replyChannelId: "th_forum_arch" })

    // 3. Read-only archived forum post (canSend: false) still denies canReply
    mockDetail("msg_forum_ro", "Read-only archived forum post", 6, {
      msg: chat("th_forum_arch", "01:06:00"), ch: archForumTh,
      access: { canSend: false, parentChannel: forumParent }, detail: holdDetail,
    })
    expect(await expectTask(env, "msg_forum_ro")).toMatchObject({ canReply: false })

    // 4. Archived non-forum text side thread still returns canReply: false
    mockDetail("msg_text_thread", "Archived text side thread", 2, {
      msg: chat("th_text_arch", "01:07:00"),
      ch: {
        id: "th_text_arch", type: "thread", name: "Old side thread",
        parentChannelId: "ch_text", parentMessageId: "msg_text_root", archived: 1,
      },
      access: {
        parentChannel: {
          id: "ch_text", type: "text", name: "general", serverId: "srv_1",
          parentChannelId: null, parentMessageId: null, archived: 0,
        },
      },
      detail: holdDetail,
    })
    expect(await expectTask(env, "msg_text_thread")).toMatchObject({ canReply: false })

    // Wave-2 ownerUser hydration resolves owner blocker on teammate-authored task with 0 Wave-3 D1 calls
    q.user.getUsersByIdsInternal.mockClear()
    q.communityAttachment.listByMessageIds.mockClear()
    q.communityMessage.getMessagesByIdsInChannels.mockClear()
    q.communityBot.listBotsForOwner.mockResolvedValueOnce(ownedBots)
    mockDetail("msg_single_wave", "Review release notes", 9, {
      msg: {
        authorId: "u_teammate", authorName: "Teammate",
        authorIsVisibleBot: 0, createdAt: ts("01:00:00", "2026-12-30"),
      },
      ch: { name: "general" },
      detail: {
        ownerUser: { id: "owner_1", name: "Gus", image: null, avatarVersion: 0 },
        activeMarks: [makeActiveMark("bot_1", "Waiting on Gus", {
          blocked: 1, hold: 0, blockedBy: '["owner_1"]', holdBy: null,
          createdAt: ts("01:01:00", "2026-12-30"), updatedAt: ts("01:02:00", "2026-12-30"),
        })],
        events: [
          makeTaskEvent("ev_1", "bot_1", "blocked", "Waiting on Gus", ts("01:02:00", "2026-12-30"), '["owner_1"]'),
        ],
        sourceAttachments: [], sourceReplyTo: null,
      },
    })
    expect(await expectTask(env, "msg_single_wave")).toMatchObject({
      task: { status: "blocked", blockedBy: [{ id: "owner_1", name: "Gus", avatar: "G" }] },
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
        v: 1, ownerUserId: "owner_1", scope: "message:send",
        cert: { allowedScopes: ["message:send"], deviceLabel: "MacBook Pro" },
      },
    }
    const hiddenBotAuthEmbed = {
      kind: "owner_message_auth",
      envelope: {
        v: 1, ownerUserId: "owner_2", machineId: "m_hidden_1", scope: "bot:message",
        cert: { allowedScopes: ["bot:message"], deviceLabel: "Hidden Daemon" },
      },
    }
    const piiEmbed = { kind: "pii_redactions", spans: [{ start: 0, end: 5 }] }
    const triggerEmbed = { kind: "bot_trigger_request", payload: { requestId: "tr_1" } }
    const publicEmbed = { kind: "link_preview", url: "https://example.com" }

    q.communityBot.listBotsForOwner.mockResolvedValue([{ id: "bot_1", name: "Alli", image: null, avatarVersion: 0 }])
    q.user.getUsersByIdsInternal.mockResolvedValue([
      { id: "owner_1", name: "gus", discriminator: "1813", image: null, avatarVersion: 0 },
      { id: "bot_hidden", name: "StealthBot", discriminator: "6011", image: null, avatarVersion: 0 },
    ])

    mockDetail("msg_signed_src", "Signed source task", 10, {
      msg: {
        channelId: "ch_pub", authorName: "Gus", type: "chat", authorIsVisibleBot: false,
        embeds: JSON.stringify([ownerAuthEmbed, piiEmbed, triggerEmbed, publicEmbed]),
        createdAt: ts("01:00:00", "2026-12-30"),
      },
      ch: { id: "ch_pub", name: "general", parentMessageId: null, archived: 0 },
      detail: {
        activeMarks: [makeActiveMark("bot_1", "Working", {
          blockedBy: null, hold: 0, holdBy: null,
          createdAt: ts("01:00:00", "2026-12-30"), updatedAt: ts("01:01:00", "2026-12-30"),
        })],
        directReplies: [replyRow("msg_reply_hidden_bot", "Hidden bot signed reply", 11, {
          channelId: "ch_pub", authorId: "bot_hidden", authorName: "StealthBot", type: "chat",
          replyToId: "msg_signed_src", createdAt: ts("01:02:00", "2026-12-30"),
          embeds: JSON.stringify([hiddenBotAuthEmbed, piiEmbed, triggerEmbed, publicEmbed]),
        })],
        threadReplies: [replyRow("msg_thread_reply_signed", "Owner signed thread reply", 1, {
          channelId: "th_pub", authorName: "Gus", type: "chat", createdAt: ts("01:03:00", "2026-12-30"),
          embeds: JSON.stringify([ownerAuthEmbed, piiEmbed]),
        })],
        threadChannelId: "th_pub", sourceAttachments: [], sourceReplyTo: null,
      },
    })

    const body = await expectTask(env, "msg_signed_src")
    expect(body.sourceMessage.embeds).toEqual([publicEmbed])
    expect(body.replies).toHaveLength(2)
    expect(body.replies[0]!.embeds).toEqual([publicEmbed])
    expect(body.replies[1]!.embeds).toBeUndefined()
    const serialized = JSON.stringify(body)
    const forbidden = ["owner_message_auth", "bot:message", "m_hidden_1", "pii_redactions", "bot_trigger_request"]
    for (const token of forbidden) {
      expect(serialized).not.toContain(token)
    }
  })
})
