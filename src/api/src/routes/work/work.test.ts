import {
  COMMUNITY_BOT_ACTOR_HEADER,
  COMMUNITY_CONTRACT_HEADER,
  WORK_LOCAL_MACHINE_HEADER,
  WS_EVENTS,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { makeHumanSession, makeSignedSessionCookie, mockSharedDbQueries } from "../route-test-helpers"
import {
  API_SESSION_ACCOUNT_HEADER,
  API_SESSION_ACCOUNT_MISMATCH_HEADER,
} from "../../services/session-auth"
import type { ApiEnv } from "../../types"

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
  getSessionWithUserByToken: vi.fn(),
  deleteSessionById: vi.fn(),
  getMachineByIdForUser: vi.fn(),
  listOwnedAttachmentsByIds: vi.fn(),
  listWorkProjectsForOwner: vi.fn(),
  getWorkProjectForOwner: vi.fn(),
  upsertWorkProject: vi.fn(),
  updateWorkProject: vi.fn(),
  deleteWorkProject: vi.fn(),
  listWorkThreadsForOwner: vi.fn(),
  getWorkThreadForOwner: vi.fn(),
  createWorkThread: vi.fn(),
  updateWorkThreadMeta: vi.fn(),
  startWorkTurn: vi.fn(),
  failWorkTurn: vi.fn(),
  setWorkThreadWaitingInput: vi.fn(),
  enqueueWorkPrompt: vi.fn(),
  dequeueWorkPrompt: vi.fn(),
  getWorkThreadDailyUsage: vi.fn(),
  getWorkThreadMessageForRetry: vi.fn(),
  listFailedWorkTurnMessagesAfterSeq: vi.fn(),
  softDeleteMessage: vi.fn(),
  deleteChannelWithMedia: vi.fn(),
  createCommunityMessage: vi.fn(),
  getCommunityMessageReplay: vi.fn(),
  broadcastToUserSafe: vi.fn(),
  dispatchWorkCommand: vi.fn(),
  fetchLiveWorkTurn: vi.fn(),
  scheduleWorkSessionClose: vi.fn(),
}))

vi.mock("../../services/db", () => ({
  getDb: mocks.getDb,
  getPrimaryDb: mocks.getPrimaryDb,
  withD1Retry: (op: () => unknown) => op(),
}))

vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    session: {
      getSessionWithUserByToken: mocks.getSessionWithUserByToken,
      deleteSessionById: mocks.deleteSessionById,
    },
    communityMachine: { getMachineByIdForUser: mocks.getMachineByIdForUser },
    communityAttachment: { listOwnedAttachmentsByIds: mocks.listOwnedAttachmentsByIds },
    communityWorkThread: {
      listWorkProjectsForOwner: mocks.listWorkProjectsForOwner,
      getWorkProjectForOwner: mocks.getWorkProjectForOwner,
      upsertWorkProject: mocks.upsertWorkProject,
      updateWorkProject: mocks.updateWorkProject,
      deleteWorkProject: mocks.deleteWorkProject,
      listWorkThreadsForOwner: mocks.listWorkThreadsForOwner,
      getWorkThreadForOwner: mocks.getWorkThreadForOwner,
      createWorkThread: mocks.createWorkThread,
      updateWorkThreadMeta: mocks.updateWorkThreadMeta,
      startWorkTurn: mocks.startWorkTurn,
      failWorkTurn: mocks.failWorkTurn,
      setWorkThreadWaitingInput: mocks.setWorkThreadWaitingInput,
      enqueueWorkPrompt: mocks.enqueueWorkPrompt,
      dequeueWorkPrompt: mocks.dequeueWorkPrompt,
      getWorkThreadDailyUsage: mocks.getWorkThreadDailyUsage,
      getWorkThreadMessageForRetry: mocks.getWorkThreadMessageForRetry,
      listFailedWorkTurnMessagesAfterSeq: mocks.listFailedWorkTurnMessagesAfterSeq,
    },
    communityMessageDelete: { softDeleteMessage: mocks.softDeleteMessage },
    communityDeleteMedia: { deleteChannelWithMedia: mocks.deleteChannelWithMedia },
  }),
)

vi.mock("../../services/message-create", () => ({
  createCommunityMessage: mocks.createCommunityMessage,
  getCommunityMessageReplay: mocks.getCommunityMessageReplay,
  postChannelSystemMessage: vi.fn(),
}))

vi.mock("../../services/fanout", () => ({
  broadcastToUserSafe: mocks.broadcastToUserSafe,
  broadcastDeliveriesSafe: vi.fn(),
  fanOutIdentityUpdate: vi.fn(),
  fanOutProfileUpdate: vi.fn(),
  fanOutStatusUpdate: vi.fn(),
  fanOutToChannel: vi.fn(),
  fanOutToServerMembers: vi.fn(),
  fanOutToUsers: vi.fn(),
  publishServerMemberLeaves: vi.fn(),
}))

vi.mock("../../services/work-thread", () => ({
  dispatchWorkCommand: mocks.dispatchWorkCommand,
  fetchLiveWorkTurn: mocks.fetchLiveWorkTurn,
  scheduleWorkSessionClose: mocks.scheduleWorkSessionClose,
}))

import { app } from "../../app"

const SECRET = "work-routes-test-secret"
const testEnv = { DB: {} as D1Database, BETTER_AUTH_SECRET: SECRET } as ApiEnv
const AUTH_HEADERS = { Cookie: makeSignedSessionCookie(SECRET, "tok_owner") }

function workReq(
  method: string,
  path: string,
  opts?: { body?: unknown; rawBody?: string; headers?: Record<string, string>; auth?: boolean },
) {
  const headers: Record<string, string> = { ...(opts?.auth === false ? {} : AUTH_HEADERS), ...opts?.headers }
  let body = opts?.rawBody
  if (opts?.body !== undefined) {
    headers["Content-Type"] ??= "application/json"
    body = JSON.stringify(opts.body)
  }
  const url = path.startsWith("http") ? path : `https://alook.ai${path}`
  return app.request(url, { method, headers, ...(body !== undefined ? { body } : {}) }, testEnv)
}

const getWork = (path: string, headers?: Record<string, string>) => workReq("GET", path, { headers })
const postWork = (path: string, body?: unknown, headers?: Record<string, string>) =>
  workReq("POST", path, { body, headers })
const localPostWork = (path: string, body: unknown, machineId = "mach-1") =>
  postWork(path, body, { [WORK_LOCAL_MACHINE_HEADER]: machineId })
const patchWork = (path: string, body: unknown) => workReq("PATCH", path, { body })
const deleteWork = (path: string) => workReq("DELETE", path)

const sampleProject = {
  id: "proj-1",
  ownerUserId: "owner-1",
  machineId: "mach-1",
  name: "alook",
  cwd: "/repo",
  gitBranch: "main",
  defaultRuntime: "claude",
  defaultModel: "claude-sonnet-4-6",
  defaultEffort: "medium",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
}

const sampleThread = {
  channelId: "wt-1",
  ownerUserId: "owner-1",
  title: "Fix tests",
  projectId: null,
  machineId: "mach-1",
  cwd: "/repo",
  gitBranch: "main",
  runtime: "claude",
  model: "claude-sonnet-4-6",
  effort: "medium",
  externalSessionId: null,
  status: "idle" as const,
  activeTurnId: null,
  lastError: null,
  lastMessageAt: null,
  queuedPrompts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
}

const softDeleteResult = (deletedAt: string, lastMessageAt: string) => ({
  deleted: true,
  deletedAt,
  lastMessageAt,
  wasPinned: false,
  deletedThreadId: null,
  readStateRevisions: [],
  orphanedR2Keys: [],
})

describe("Hono /api/work/* routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "owner-1", email: "owner@example.test" }),
    )
    mocks.broadcastToUserSafe.mockResolvedValue(undefined)
  })

  it("enforces fail-closed auth before body parsing and returns plain JSON errors outside /api/community/*", async () => {
    const cmkWithCookie = await workReq("POST", "/api/work/threads/wt-1/send", {
      headers: { Authorization: "Bearer cmk_secret", "Content-Type": "application/json" },
      rawBody: "{invalid-json",
    })
    expect(cmkWithCookie.status).toBe(403)
    expect(cmkWithCookie.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()
    await expect(cmkWithCookie.json()).resolves.toEqual({
      error: "forbidden: not available to work threads",
    })
    expect(mocks.getSessionWithUserByToken).not.toHaveBeenCalled()

    const botActor = await workReq("POST", "/api/work/projects", {
      headers: { [COMMUNITY_BOT_ACTOR_HEADER]: "bot-1", "Content-Type": "application/json" },
      rawBody: "{invalid-json",
    })
    expect(botActor.status).toBe(403)
    await expect(botActor.json()).resolves.toEqual({
      error: "bot selection is not supported by this endpoint",
    })

    const bearerAl = await workReq("GET", "/api/work/usage", {
      auth: false,
      headers: { Authorization: "Bearer al_legacy" },
    })
    expect(bearerAl.status).toBe(401)
    await expect(bearerAl.json()).resolves.toEqual({ error: "invalid token" })

    const mismatch = await getWork("/api/work/projects", { [API_SESSION_ACCOUNT_HEADER]: "other-user" })
    expect(mismatch.status).toBe(409)
    expect(mismatch.headers.get(API_SESSION_ACCOUNT_MISMATCH_HEADER)).toBe("1")

    const unauth = await workReq("GET", "/api/work/threads", { auth: false })
    expect(unauth.status).toBe(401)
    await expect(unauth.json()).resolves.toEqual({ error: "unauthorized" })
  })

  it("handles /api/work/projects CRUD, check-cwd, and list-dirs", async () => {
    mocks.listWorkProjectsForOwner.mockResolvedValueOnce([sampleProject])
    const listRes = await getWork("/api/work/projects")
    expect(listRes.status).toBe(200)
    expect(listRes.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()
    await expect(listRes.json()).resolves.toEqual({ projects: [sampleProject] })

    const badCreate = await postWork("/api/work/projects", { machineId: "mach-1", name: "" })
    expect(badCreate.status).toBe(400)

    mocks.getMachineByIdForUser.mockResolvedValueOnce(null)
    const missingMachine = await postWork("/api/work/projects", { machineId: "mach-missing", name: "alook", cwd: "/repo" })
    expect(missingMachine.status).toBe(404)

    mocks.getMachineByIdForUser.mockResolvedValueOnce({ id: "mach-1", status: "online" })
    mocks.upsertWorkProject.mockResolvedValueOnce(sampleProject)
    const createRes = await postWork("/api/work/projects", { machineId: "mach-1", name: "alook", cwd: "/repo" })
    expect(createRes.status).toBe(201)
    await expect(createRes.json()).resolves.toEqual({ project: sampleProject })

    mocks.updateWorkProject.mockResolvedValueOnce({ ...sampleProject, name: "renamed" })
    const patchRes = await patchWork("/api/work/projects/proj-1", { name: "renamed" })
    expect(patchRes.status).toBe(200)
    await expect(patchRes.json()).resolves.toMatchObject({ project: { name: "renamed" } })

    mocks.updateWorkProject.mockResolvedValueOnce(null)
    const patch404 = await patchWork("/api/work/projects/proj-missing", { name: "renamed" })
    expect(patch404.status).toBe(404)

    mocks.deleteWorkProject.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect((await deleteWork("/api/work/projects/proj-1")).status).toBe(204)
    expect((await deleteWork("/api/work/projects/proj-missing")).status).toBe(404)

    mocks.getMachineByIdForUser.mockResolvedValue({ id: "mach-1", status: "online" })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({
      ok: true,
      data: { ok: true, exists: true, isGitRepo: true, gitBranch: "main" },
    })
    const cwdRes = await postWork("/api/work/projects/check-cwd", { machineId: "mach-1", cwd: "/repo" })
    expect(cwdRes.status).toBe(200)
    await expect(cwdRes.json()).resolves.toEqual({
      ok: true,
      exists: true,
      isGitRepo: true,
      gitBranch: "main",
    })

    mocks.dispatchWorkCommand.mockResolvedValueOnce({
      ok: false,
      status: 503,
      error: "Machine dispatch unavailable",
    })
    expect((await postWork("/api/work/projects/check-cwd", { machineId: "mach-1", cwd: "/repo" })).status).toBe(503)

    mocks.dispatchWorkCommand.mockResolvedValueOnce({
      ok: true,
      data: { ok: true, baseDir: "~", entries: [{ name: "Desktop", path: "~/Desktop", isGitRepo: false }] },
    })
    const dirsRes = await postWork("/api/work/projects/list-dirs", { machineId: "mach-1", prefix: "～/Des" })
    expect(dirsRes.status).toBe(200)
    await expect(dirsRes.json()).resolves.toEqual({
      ok: true,
      baseDir: "~",
      entries: [{ name: "Desktop", path: "~/Desktop", isGitRepo: false }],
    })
    expect(mocks.dispatchWorkCommand).toHaveBeenLastCalledWith(
      expect.anything(),
      "mach-1",
      expect.objectContaining({ type: "work:list_dirs", prefix: "～/Des" }),
    )
  })

  it("handles /api/work/threads list/create/patch/delete, live, queue dequeue, respond, and stop", async () => {
    mocks.listWorkProjectsForOwner.mockResolvedValueOnce([sampleProject])
    mocks.listWorkThreadsForOwner.mockResolvedValueOnce([sampleThread])
    const listRes = await getWork("/api/work/threads?includeArchived=1")
    expect(listRes.status).toBe(200)
    expect(mocks.listWorkThreadsForOwner).toHaveBeenCalledWith(expect.anything(), "owner-1", {
      includeArchived: true,
    })

    mocks.getWorkProjectForOwner.mockResolvedValueOnce(sampleProject)
    mocks.createWorkThread.mockResolvedValueOnce({ ...sampleThread, projectId: "proj-1" })
    const createRes = await postWork("/api/work/threads", { projectId: "proj-1", runtime: "claude", title: "Fix tests" })
    expect(createRes.status).toBe(201)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      expect.objectContaining({ type: WS_EVENTS.WORK_THREAD_UPDATED, channelId: "wt-1" }),
    )

    mocks.updateWorkThreadMeta.mockResolvedValueOnce({ ok: false, reason: "thread_started" })
    const patchStarted = await patchWork("/api/work/threads/wt-1", { runtime: "codex-app" })
    expect(patchStarted.status).toBe(400)
    await expect(patchStarted.json()).resolves.toEqual({
      error: "Cannot change agent after a thread has started",
    })

    mocks.updateWorkThreadMeta.mockResolvedValueOnce({ ok: false, reason: "turn_active" })
    expect((await patchWork("/api/work/threads/wt-1", { runtime: "codex-app" })).status).toBe(409)

    mocks.updateWorkThreadMeta.mockResolvedValueOnce({
      ok: true,
      thread: { ...sampleThread, runtime: "codex-app" },
      runtimeChanged: true,
      previousActiveTurnId: null,
    })
    expect((await patchWork("/api/work/threads/wt-1", { runtime: "codex-app" })).status).toBe(200)
    expect(mocks.scheduleWorkSessionClose).toHaveBeenCalledWith(expect.anything(), undefined, "mach-1", "wt-1")

    const archivedRunning = {
      ...sampleThread,
      status: "running" as const,
      activeTurnId: "turn_arch_1",
      archivedAt: "2026-01-01T00:01:00.000Z",
    }
    mocks.updateWorkThreadMeta.mockResolvedValueOnce({
      ok: true,
      thread: archivedRunning,
      runtimeChanged: false,
      previousActiveTurnId: "turn_arch_1",
    })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 0, unsupported: 0 } })
    mocks.failWorkTurn.mockResolvedValueOnce({
      ...archivedRunning,
      status: "failed" as const,
      activeTurnId: null,
      lastError: "Thread archived while machine was offline",
    })
    expect((await patchWork("/api/work/threads/wt-1", { archived: true })).status).toBe(200)
    expect(mocks.failWorkTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ channelId: "wt-1", turnId: "turn_arch_1" }),
    )

    mocks.getWorkThreadForOwner.mockResolvedValueOnce({ ...sampleThread, status: "running", activeTurnId: "turn-9" })
    mocks.fetchLiveWorkTurn.mockResolvedValueOnce({
      channelId: "wt-1",
      turnId: "turn-9",
      runtime: "claude",
      streamSeq: 2,
      blocks: [{ kind: "text", text: "streaming" }],
      startedAt: "2026-01-01T00:00:00.000Z",
    })
    const liveRes = await getWork("/api/work/threads/wt-1/live")
    expect(liveRes.status).toBe(200)
    await expect(liveRes.json()).resolves.toMatchObject({ live: { turnId: "turn-9", streamSeq: 2 } })

    mocks.dequeueWorkPrompt.mockResolvedValueOnce(sampleThread)
    expect((await deleteWork("/api/work/threads/wt-1/queue/q-1")).status).toBe(200)

    const waitingThread = { ...sampleThread, status: "waiting_input" as const, activeTurnId: "turn_wait_1" }
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(waitingThread)
    mocks.getMachineByIdForUser.mockResolvedValueOnce({ id: "mach-1", status: "online" })
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce({ ...waitingThread, status: "running" as const })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 0, unsupported: 0 } })
    const localRespond = await localPostWork("/api/work/threads/wt-1/respond", {
      requestId: "req-1",
      turnId: "turn_wait_1",
      optionId: "allow",
      approved: true,
      localDispatched: true,
    })
    expect(localRespond.status).toBe(200)
    await expect(localRespond.json()).resolves.toEqual({ ok: true, localDispatched: true })
    expect(mocks.dispatchWorkCommand).toHaveBeenLastCalledWith(
      expect.anything(),
      "mach-1",
      expect.objectContaining({ type: "work:respond", skipDaemonForward: true }),
    )

    mocks.getWorkThreadForOwner.mockResolvedValueOnce(waitingThread)
    mocks.getMachineByIdForUser.mockResolvedValueOnce({ id: "mach-1", status: "online" })
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce(null)
    const staleRespond = await localPostWork("/api/work/threads/wt-1/respond", {
      requestId: "req-1",
      turnId: "turn_wait_1",
      approved: true,
      localDispatched: true,
    })
    expect(staleRespond.status).toBe(409)

    mocks.getWorkThreadForOwner.mockResolvedValueOnce(waitingThread)
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 0, unsupported: 0 } })
    const offlineRespond = await postWork("/api/work/threads/wt-1/respond", {
      requestId: "req-1",
      turnId: "turn_wait_1",
      approved: true,
    })
    expect(offlineRespond.status).toBe(503)

    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread)
    const idleStop = await postWork("/api/work/threads/wt-1/stop")
    expect(idleStop.status).toBe(200)
    await expect(idleStop.json()).resolves.toMatchObject({ stopped: false })

    mocks.getWorkThreadForOwner.mockResolvedValueOnce({
      ...sampleThread,
      status: "running",
      activeTurnId: "turn-stop-1",
    })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 0, unsupported: 0 } })
    mocks.failWorkTurn.mockResolvedValueOnce({
      ...sampleThread,
      status: "failed",
      activeTurnId: null,
      lastError: "Stopped while machine offline",
    })
    const offlineStop = await postWork("/api/work/threads/wt-1/stop")
    expect(offlineStop.status).toBe(200)
    await expect(offlineStop.json()).resolves.toMatchObject({ stopped: true, thread: { status: "failed" } })

    mocks.broadcastToUserSafe.mockClear()
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread)
    mocks.deleteChannelWithMedia.mockResolvedValueOnce({ deleted: true, readStateRevisions: [] })
    expect((await deleteWork("/api/work/threads/wt-1")).status).toBe(204)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      expect.objectContaining({ type: WS_EVENTS.CHANNEL_DELETE, channelId: "wt-1" }),
    )
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      expect.objectContaining({ type: WS_EVENTS.WORK_THREAD_UPDATED, deleted: true }),
    )
  })

  it("enforces POST /api/work/threads/:id/send invariants across send, queue, steer, replay, rollback, runtime lock, and localDispatched", async () => {
    mocks.getWorkThreadForOwner.mockResolvedValue(sampleThread)
    mocks.getMachineByIdForUser.mockResolvedValue({ id: "mach-1", status: "online" })

    expect((await postWork("/api/work/threads/wt-1/send", { content: "   " })).status).toBe(400)

    expect((await localPostWork("/api/work/threads/wt-1/send", { content: "local", localDispatched: true })).status).toBe(400)

    mocks.getWorkThreadForOwner.mockResolvedValueOnce({ ...sampleThread, externalSessionId: "ext-1" })
    expect((await postWork("/api/work/threads/wt-1/send", { content: "switch", runtime: "codex-app" })).status).toBe(400)
    expect(mocks.startWorkTurn).not.toHaveBeenCalled()

    mocks.getCommunityMessageReplay.mockResolvedValueOnce({
      ok: true,
      deduped: true,
      row: { id: "m-1", seq: 1, channelId: "wt-1", createdAt: "2026-01-01T00:00:00.000Z" },
      attachments: [],
    })
    expect((await postWork("/api/work/threads/wt-1/send", { content: "hi", clientNonce: "cn-1" })).status).toBe(200)
    expect(mocks.startWorkTurn).not.toHaveBeenCalled()
    expect(mocks.createCommunityMessage).not.toHaveBeenCalled()

    mocks.getCommunityMessageReplay.mockResolvedValueOnce({
      ok: false,
      status: 409,
      error: "clientNonce already used in another channel",
    })
    const crossNonceRes = await postWork("/api/work/threads/wt-1/send", { content: "hi", clientNonce: "cn-other" })
    expect(crossNonceRes.status).toBe(409)
    expect(await crossNonceRes.json()).toEqual({ error: "clientNonce already used in another channel" })
    expect(mocks.startWorkTurn).not.toHaveBeenCalled()
    expect(mocks.createCommunityMessage).not.toHaveBeenCalled()

    mocks.getWorkThreadForOwner.mockResolvedValueOnce({ ...sampleThread, status: "running", activeTurnId: "t-busy" })
    mocks.getCommunityMessageReplay.mockResolvedValueOnce(null)
    expect((await postWork("/api/work/threads/wt-1/send", { content: "busy", clientNonce: "cn-2" })).status).toBe(409)
    expect(mocks.createCommunityMessage).not.toHaveBeenCalled()

    mocks.startWorkTurn.mockResolvedValueOnce({ rejected: "thread_started" })
    expect((await postWork("/api/work/threads/wt-1/send", { content: "race", runtime: "codex-app" })).status).toBe(400)

    const prevState = {
      status: "idle" as const,
      lastError: null,
      runtime: sampleThread.runtime,
      model: sampleThread.model,
      effort: sampleThread.effort,
      externalSessionId: null,
    }
    mocks.startWorkTurn.mockResolvedValueOnce({
      thread: { ...sampleThread, status: "running", activeTurnId: "t-roll" },
      previous: prevState,
    })
    mocks.createCommunityMessage.mockResolvedValueOnce({ ok: false, status: 400, error: "invalid attachment" })
    mocks.failWorkTurn.mockResolvedValueOnce(sampleThread)
    expect((await postWork("/api/work/threads/wt-1/send", { content: "bad", attachments: ["att-missing"] })).status).toBe(400)
    expect(mocks.failWorkTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: "idle", error: null, restore: expect.objectContaining({ runtime: "claude" }) }),
    )

    const busyThread = { ...sampleThread, status: "running" as const, activeTurnId: "t-live" }
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(busyThread).mockResolvedValueOnce(sampleThread)
    mocks.enqueueWorkPrompt.mockResolvedValueOnce({ ok: false, reason: "not_busy" })
    mocks.startWorkTurn.mockResolvedValueOnce({
      thread: { ...sampleThread, title: "", status: "running", activeTurnId: "t-fall" },
      previous: prevState,
    })
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: true,
      row: { id: "m-fall", seq: 2, channelId: "wt-1", content: "follow up\nmore", createdAt: "2026-01-01T00:00:00.000Z" },
      attachments: [],
    })
    mocks.updateWorkThreadMeta.mockResolvedValueOnce({
      ok: true,
      thread: { ...sampleThread, title: "follow up", status: "running", activeTurnId: "t-fall" },
    })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 1, unsupported: 0 } })
    expect((await postWork("/api/work/threads/wt-1/send", { content: "follow up\nmore", mode: "queue" })).status).toBe(201)
    expect(mocks.updateWorkThreadMeta).toHaveBeenCalledWith(expect.anything(), "owner-1", "wt-1", { title: "follow up" })

    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread)
    expect((await postWork("/api/work/threads/wt-1/send", { content: "steer idle", mode: "steer" })).status).toBe(409)

    const order: string[] = []
    mocks.broadcastToUserSafe.mockClear()
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread).mockResolvedValueOnce(sampleThread)
    mocks.getCommunityMessageReplay
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        ok: true,
        deduped: true,
        row: { id: "m-done", seq: 4, channelId: "wt-1", createdAt: "2026-01-01T00:00:00.000Z" },
        attachments: [],
      })
    mocks.createCommunityMessage.mockImplementationOnce(async () => {
      order.push("createCommunityMessage")
      return {
        ok: true,
        row: { id: "m-u", seq: 3, channelId: "wt-1", content: "fast local", createdAt: "2026-01-01T00:00:00.000Z" },
        attachments: [],
      }
    })
    mocks.startWorkTurn.mockImplementationOnce(async () => {
      order.push("startWorkTurn")
      return null
    })
    const localFastDone = await localPostWork("/api/work/threads/wt-1/send", {
      content: "fast local",
      turnId: "turn_fast_1234",
      localDispatched: true,
    })
    expect(localFastDone.status).toBe(200)
    await expect(localFastDone.json()).resolves.toMatchObject({
      turnId: "turn_fast_1234",
      deduped: true,
      localDispatched: true,
    })
    expect(order).toEqual(["createCommunityMessage", "startWorkTurn"])
    expect(mocks.createCommunityMessage).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ clientNonce: "srv:work-local-user:turn_fast_1234" }),
    )
    expect(mocks.broadcastToUserSafe).not.toHaveBeenCalled()

    // Verified localDispatched turn persists user message, auto-titles blank thread, broadcasts thread update, and seeds Machine DO with skipDaemonForward: true
    mocks.broadcastToUserSafe.mockClear()
    mocks.dispatchWorkCommand.mockClear()
    const untitledThread = { ...sampleThread, title: "" }
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(untitledThread)
    mocks.getCommunityMessageReplay.mockResolvedValueOnce(null)
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: true,
      row: { id: "m-local-1", seq: 5, channelId: "wt-1", content: "Local prompt\nsecond line", createdAt: "2026-01-01T00:00:05.000Z" },
      attachments: [],
    })
    mocks.startWorkTurn.mockResolvedValueOnce({
      thread: { ...untitledThread, status: "running", activeTurnId: "turn_local_seed_1" },
      previous: prevState,
    })
    mocks.updateWorkThreadMeta.mockResolvedValueOnce({
      ok: true,
      thread: { ...untitledThread, title: "Local prompt", status: "running", activeTurnId: "turn_local_seed_1" },
    })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 0, unsupported: 0, skipped: true } })
    const localSeedRes = await localPostWork("/api/work/threads/wt-1/send", {
      content: "Local prompt\nsecond line",
      turnId: "turn_local_seed_1",
      localDispatched: true,
    })
    expect(localSeedRes.status).toBe(201)
    await expect(localSeedRes.json()).resolves.toMatchObject({
      turnId: "turn_local_seed_1",
      localDispatched: true,
      thread: { title: "Local prompt", status: "running", activeTurnId: "turn_local_seed_1" },
    })
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      expect.objectContaining({ type: WS_EVENTS.WORK_THREAD_UPDATED, channelId: "wt-1" }),
    )
    expect(mocks.dispatchWorkCommand).toHaveBeenCalledWith(
      testEnv,
      "mach-1",
      expect.objectContaining({
        type: "work:send",
        channelId: "wt-1",
        turnId: "turn_local_seed_1",
        prompt: "Local prompt\nsecond line",
        skipDaemonForward: true,
      }),
    )
  })

  it("serves GET /api/work/usage on read-replica getDb and clamps days to 1..30", async () => {
    const sampleUsage = {
      days: [],
      totals: { input: 0, output: 0, cache: 0, activeMs: 0 },
      breakdowns: [],
      windowDays: 30,
    }
    mocks.getWorkThreadDailyUsage.mockResolvedValue(sampleUsage)

    for (const [query, expectedDays] of [
      ["", 30],
      ["?days=7", 7],
      ["?days=0", 1],
      ["?days=-5", 1],
      ["?days=999", 30],
      ["?days=abc", 30],
    ] as const) {
      const res = await getWork(`/api/work/usage${query}`)
      expect(res.status).toBe(200)
      expect(mocks.getWorkThreadDailyUsage).toHaveBeenLastCalledWith(
        { kind: "read-db" },
        "owner-1",
        { days: expectedDays },
      )
    }
  })

  it("emits non-passive community:unread.bump on archive, unarchive, delete, local respond, and offline waiting_input stop", async () => {
    // 1. PATCH title only -> does NOT emit UNREAD_BUMP
    mocks.updateWorkThreadMeta.mockResolvedValueOnce({ ok: true, thread: { ...sampleThread, title: "Renamed" }, runtimeChanged: false })
    expect((await patchWork("/api/work/threads/wt-1", { title: "Renamed" })).status).toBe(200)
    expect(mocks.broadcastToUserSafe).not.toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      expect.objectContaining({ type: WS_EVENTS.UNREAD_BUMP }),
    )

    // 2. PATCH archived: true -> emits non-passive UNREAD_BUMP
    mocks.broadcastToUserSafe.mockClear()
    mocks.updateWorkThreadMeta.mockResolvedValueOnce({
      ok: true,
      thread: { ...sampleThread, archivedAt: "2026-01-01T00:00:00.000Z" },
      runtimeChanged: false,
    })
    expect((await patchWork("/api/work/threads/wt-1", { archived: true })).status).toBe(200)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      { type: WS_EVENTS.UNREAD_BUMP, userId: "owner-1", channelId: "wt-1" },
    )

    // 3. DELETE thread -> emits non-passive UNREAD_BUMP
    mocks.broadcastToUserSafe.mockClear()
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread)
    mocks.deleteChannelWithMedia.mockResolvedValueOnce({ deleted: true, readStateRevisions: [] })
    expect((await deleteWork("/api/work/threads/wt-1")).status).toBe(204)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      { type: WS_EVENTS.UNREAD_BUMP, userId: "owner-1", channelId: "wt-1" },
    )

    // 4. POST /respond with localDispatched: true -> emits non-passive UNREAD_BUMP
    mocks.broadcastToUserSafe.mockClear()
    mocks.getWorkThreadForOwner.mockResolvedValueOnce({ ...sampleThread, status: "waiting_input" as const, activeTurnId: "turn-w1" })
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce({ ...sampleThread, status: "running" as const, activeTurnId: "turn-w1" })
    const localRespondRes = await localPostWork("/api/work/threads/wt-1/respond", {
      requestId: "req-1",
      turnId: "turn-w1",
      decision: "allow",
      localDispatched: true,
    })
    expect(localRespondRes.status).toBe(200)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      { type: WS_EVENTS.UNREAD_BUMP, userId: "owner-1", channelId: "wt-1" },
    )

    // 5. POST /stop on offline waiting_input thread -> emits non-passive UNREAD_BUMP
    mocks.broadcastToUserSafe.mockClear()
    mocks.getWorkThreadForOwner.mockResolvedValueOnce({ ...sampleThread, status: "waiting_input" as const, activeTurnId: "turn-w2" })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 0, unsupported: 0 } })
    mocks.failWorkTurn.mockResolvedValueOnce({ ...sampleThread, status: "failed" as const, activeTurnId: null })
    expect((await postWork("/api/work/threads/wt-1/stop")).status).toBe(200)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      { type: WS_EVENTS.UNREAD_BUMP, userId: "owner-1", channelId: "wt-1" },
    )
  })

  it("handles retryMessageId without duplicating user messages, clears failed assistant turns after dispatch, and preserves error bubbles on failed dispatch", async () => {
    const failedThread = {
      ...sampleThread,
      status: "failed" as const,
      activeTurnId: null,
      lastError: "Rate limited",
      lastMessageAt: "2026-01-01T00:00:10.000Z",
    }
    const failedPrev = {
      status: "failed" as const,
      lastError: "Rate limited",
      runtime: failedThread.runtime,
      model: failedThread.model,
      effort: failedThread.effort,
      externalSessionId: null,
    }
    const claimRetryTurn = (activeTurnId: string) => ({
      thread: { ...failedThread, status: "running", activeTurnId, lastError: null },
      previous: failedPrev,
    })
    const retryAttachment = { id: "att-1", filename: "trace.png", contentType: "image/png", size: 2048 }
    const humanRetryMsg = {
      id: "m-user-1",
      channelId: "wt-1",
      seq: 3,
      authorId: "owner-1",
      content: "",
      type: "default",
      embeds: undefined,
      clientNonce: "cn-orig-1",
      createdAt: "2026-01-01T00:00:08.000Z",
      deletedAt: null,
      attachments: [retryAttachment],
      hasNewerHumanMessage: false,
    }

    mocks.getMachineByIdForUser.mockResolvedValue({ id: "mach-1", status: "online" })

    // 1. Rejects retryMessageId with mode steer/queue at schema level (400)
    expect((await postWork("/api/work/threads/wt-1/send", { content: "x", mode: "steer", retryMessageId: "m-user-1" })).status).toBe(400)

    // 2. Rejects retryMessageId when thread is not failed (409)
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce(humanRetryMsg)
    expect((await postWork("/api/work/threads/wt-1/send", { content: "", retryMessageId: "m-user-1" })).status).toBe(409)
    expect(mocks.startWorkTurn).not.toHaveBeenCalled()
    expect(mocks.createCommunityMessage).not.toHaveBeenCalled()

    // 3. Rejects missing / cross-channel retryMessageId (404)
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(failedThread)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce(null)
    expect((await postWork("/api/work/threads/wt-1/send", { content: "", retryMessageId: "m-missing" })).status).toBe(404)

    // 4. Rejects retrying a work_turn assistant message (400)
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(failedThread)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce({
      ...humanRetryMsg,
      id: "m-turn-fail",
      content: "Error output",
      clientNonce: "srv:work-turn:t-old",
      embeds: [{ kind: "work_turn", turnId: "t-old", runtime: "claude", status: "failed", blocks: [] }],
      attachments: [],
    })
    expect((await postWork("/api/work/threads/wt-1/send", { content: "", retryMessageId: "m-turn-fail" })).status).toBe(400)

    // 5. Cloud dispatch failure (503) rolls back claim and does NOT delete the failed error bubble
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(failedThread)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce(humanRetryMsg)
    mocks.startWorkTurn.mockResolvedValueOnce(claimRetryTurn("t-retry-503"))
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: false, status: 503, error: "Machine unreachable" })
    mocks.failWorkTurn.mockResolvedValueOnce(failedThread)
    expect((await postWork("/api/work/threads/wt-1/send", { content: "", retryMessageId: "m-user-1", turnId: "t-retry-503" })).status).toBe(503)
    expect(mocks.createCommunityMessage).not.toHaveBeenCalled()
    expect(mocks.listFailedWorkTurnMessagesAfterSeq).not.toHaveBeenCalled()
    expect(mocks.softDeleteMessage).not.toHaveBeenCalled()
    expect(mocks.failWorkTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ turnId: "t-retry-503", status: "failed", error: "Rate limited" }),
    )

    // 6. Successful cloud retry reuses original attachment-only message (0 new user messages), soft-deletes failed turn, and broadcasts MESSAGE_DELETE
    mocks.broadcastToUserSafe.mockClear()
    mocks.dispatchWorkCommand.mockClear()
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(failedThread)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce(humanRetryMsg)
    mocks.startWorkTurn.mockResolvedValueOnce(claimRetryTurn("t-retry-ok"))
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 1, unsupported: 0 } })
    mocks.listFailedWorkTurnMessagesAfterSeq.mockResolvedValueOnce([{ id: "m-err-4", seq: 4 }])
    mocks.softDeleteMessage.mockResolvedValueOnce(softDeleteResult("2026-01-01T00:01:00.000Z", "2026-01-01T00:00:08.000Z"))
    const cloudRetryRes = await postWork("/api/work/threads/wt-1/send", {
      content: "",
      retryMessageId: "m-user-1",
      turnId: "t-retry-ok",
    })
    expect(cloudRetryRes.status).toBe(201)
    await expect(cloudRetryRes.json()).resolves.toMatchObject({
      message: { id: "m-user-1", seq: 3, channelId: "wt-1" },
      turnId: "t-retry-ok",
      localDispatched: false,
      clearedMessageIds: ["m-err-4"],
    })
    expect(mocks.createCommunityMessage).not.toHaveBeenCalled()
    expect(mocks.startWorkTurn).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ turnId: "t-retry-ok", requireFailedStatus: true }),
    )
    expect(mocks.dispatchWorkCommand).toHaveBeenCalledWith(
      testEnv,
      "mach-1",
      expect.objectContaining({
        type: "work:send",
        channelId: "wt-1",
        turnId: "t-retry-ok",
        prompt: "",
        attachments: [retryAttachment],
      }),
    )
    expect(mocks.listFailedWorkTurnMessagesAfterSeq).toHaveBeenCalledWith(
      expect.anything(),
      { channelId: "wt-1", afterSeq: 3, excludeTurnId: "t-retry-ok" },
    )
    expect(mocks.softDeleteMessage).toHaveBeenCalledWith(
      expect.anything(),
      { messageId: "m-err-4", channelId: "wt-1" },
    )
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(expect.anything(), "owner-1", {
      type: WS_EVENTS.MESSAGE_DELETE,
      channelId: "wt-1",
      serverId: null,
      messageId: "m-err-4",
      seq: 4,
      deletedAt: "2026-01-01T00:01:00.000Z",
      lastMessageAt: "2026-01-01T00:00:08.000Z",
      wasPinned: false,
    })

    // 7. Verified localDispatched retry also skips createCommunityMessage and clears failed assistant turn
    mocks.broadcastToUserSafe.mockClear()
    mocks.softDeleteMessage.mockClear()
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(failedThread)
    mocks.getCommunityMessageReplay.mockResolvedValueOnce(null)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce({ ...humanRetryMsg, content: "Retry local prompt", attachments: [] })
    mocks.startWorkTurn.mockResolvedValueOnce(claimRetryTurn("wt_local_retry_1"))
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 0, unsupported: 0, skipped: true } })
    mocks.listFailedWorkTurnMessagesAfterSeq.mockResolvedValueOnce([{ id: "m-err-5", seq: 5 }])
    mocks.softDeleteMessage.mockResolvedValueOnce(softDeleteResult("2026-01-01T00:02:00.000Z", "2026-01-01T00:00:08.000Z"))
    const localRetryRes = await localPostWork("/api/work/threads/wt-1/send", {
      content: "Retry local prompt",
      retryMessageId: "m-user-1",
      turnId: "wt_local_retry_1",
      localDispatched: true,
    })
    expect(localRetryRes.status).toBe(201)
    await expect(localRetryRes.json()).resolves.toMatchObject({
      message: { id: "m-user-1", seq: 3, channelId: "wt-1" },
      turnId: "wt_local_retry_1",
      localDispatched: true,
      clearedMessageIds: ["m-err-5"],
    })
    expect(mocks.createCommunityMessage).not.toHaveBeenCalled()
    expect(mocks.softDeleteMessage).toHaveBeenCalledWith(expect.anything(), { messageId: "m-err-5", channelId: "wt-1" })
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      expect.objectContaining({ type: WS_EVENTS.MESSAGE_DELETE, channelId: "wt-1", messageId: "m-err-5", seq: 5 }),
    )

    // 8. P1-2: Rejects retrying an older historical human message when a newer non-deleted human message exists (409)
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(failedThread)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce({
      ...humanRetryMsg,
      id: "m-user-old",
      seq: 1,
      content: "Older prompt",
      hasNewerHumanMessage: true,
    })
    const staleMsgRetry = await postWork("/api/work/threads/wt-1/send", { content: "", retryMessageId: "m-user-old" })
    expect(staleMsgRetry.status).toBe(409)
    await expect(staleMsgRetry.json()).resolves.toEqual({ error: "Only the latest user message can be retried" })

    // 9. P1-1b: priorTurnReplay during localDispatched retry still clears old failed bubbles (excluding replayed turnId) and returns clearedMessageIds
    mocks.broadcastToUserSafe.mockClear()
    mocks.softDeleteMessage.mockClear()
    mocks.listFailedWorkTurnMessagesAfterSeq.mockClear()
    mocks.getWorkThreadForOwner.mockResolvedValueOnce({ ...sampleThread, status: "idle", activeTurnId: null })
    mocks.getCommunityMessageReplay.mockResolvedValueOnce({
      ok: true,
      deduped: true,
      row: { id: "m-turn-new", seq: 6, channelId: "wt-1", createdAt: "2026-01-01T00:02:10.000Z" },
      attachments: [],
    })
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce({
      ...humanRetryMsg,
      content: "Fast local retry",
      attachments: [],
      hasNewerHumanMessage: false,
    })
    mocks.listFailedWorkTurnMessagesAfterSeq.mockResolvedValueOnce([{ id: "m-err-old", seq: 4 }])
    mocks.softDeleteMessage.mockResolvedValueOnce(softDeleteResult("2026-01-01T00:02:11.000Z", "2026-01-01T00:02:10.000Z"))
    const priorReplayRetryRes = await localPostWork("/api/work/threads/wt-1/send", {
      content: "Fast local retry",
      retryMessageId: "m-user-1",
      turnId: "wt_local_fast_1",
      localDispatched: true,
    })
    expect(priorReplayRetryRes.status).toBe(200)
    await expect(priorReplayRetryRes.json()).resolves.toMatchObject({
      deduped: true,
      localDispatched: true,
      turnId: "wt_local_fast_1",
      clearedMessageIds: ["m-err-old"],
    })
    expect(mocks.listFailedWorkTurnMessagesAfterSeq).toHaveBeenCalledWith(
      expect.anything(),
      { channelId: "wt-1", afterSeq: 3, excludeTurnId: "wt_local_fast_1" },
    )
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      expect.objectContaining({ type: WS_EVENTS.MESSAGE_DELETE, channelId: "wt-1", messageId: "m-err-old", seq: 4 }),
    )

    // 10. P2-1 + resilience: retry response ALWAYS includes clearedMessageIds: [] when zero failed bubbles exist or cleanup fails safely
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(failedThread)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce(humanRetryMsg)
    mocks.startWorkTurn.mockResolvedValueOnce(claimRetryTurn("t-retry-empty"))
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 1, unsupported: 0 } })
    mocks.listFailedWorkTurnMessagesAfterSeq.mockResolvedValueOnce([])
    const emptyClearRes = await postWork("/api/work/threads/wt-1/send", {
      content: "",
      retryMessageId: "m-user-1",
      turnId: "t-retry-empty",
    })
    expect(emptyClearRes.status).toBe(201)
    await expect(emptyClearRes.json()).resolves.toMatchObject({ turnId: "t-retry-empty", clearedMessageIds: [] })

    // Cleanup error resilience: list/delete failure never aborts an already-dispatched retry
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(failedThread)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce(humanRetryMsg)
    mocks.startWorkTurn.mockResolvedValueOnce(claimRetryTurn("t-retry-resil"))
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 1, unsupported: 0 } })
    mocks.listFailedWorkTurnMessagesAfterSeq.mockRejectedValueOnce(new Error("transient d1 error"))
    const resilRes = await postWork("/api/work/threads/wt-1/send", {
      content: "",
      retryMessageId: "m-user-1",
      turnId: "t-retry-resil",
    })
    expect(resilRes.status).toBe(201)
    await expect(resilRes.json()).resolves.toMatchObject({ turnId: "t-retry-resil", clearedMessageIds: [] })

    // Claim race on cloud retry (startWorkTurn returns null) returns 409
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(failedThread)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce(humanRetryMsg)
    mocks.startWorkTurn.mockResolvedValueOnce(null)
    expect((await postWork("/api/work/threads/wt-1/send", { content: "", retryMessageId: "m-user-1", turnId: "t-retry-race" })).status).toBe(409)
  })

  it("backfills work_project default runtime/model/effort on POST /api/work/threads only when null", async () => {
    const createPayload = { projectId: sampleProject.id, runtime: "codex-app", model: "gpt-5.4", effort: "high" }
    mocks.getWorkProjectForOwner.mockResolvedValueOnce({
      ...sampleProject,
      defaultRuntime: null,
      defaultModel: null,
      defaultEffort: null,
    })
    mocks.createWorkThread.mockResolvedValueOnce({ ...sampleThread, runtime: "codex-app", model: "gpt-5.4", effort: "high" })
    mocks.updateWorkProject.mockResolvedValueOnce({
      ...sampleProject,
      defaultRuntime: "codex-app",
      defaultModel: "gpt-5.4",
      defaultEffort: "high",
    })

    expect((await postWork("/api/work/threads", createPayload)).status).toBe(201)
    expect(mocks.updateWorkProject).toHaveBeenCalledWith(expect.anything(), "owner-1", sampleProject.id, {
      defaultRuntime: "codex-app",
      defaultModel: "gpt-5.4",
      defaultEffort: "high",
    })

    mocks.updateWorkProject.mockClear()
    mocks.getWorkProjectForOwner.mockResolvedValueOnce({
      ...sampleProject,
      defaultRuntime: "claude",
      defaultModel: "claude-sonnet-4-6",
      defaultEffort: "medium",
    })
    mocks.createWorkThread.mockResolvedValueOnce({ ...sampleThread, runtime: "codex-app", model: "gpt-5.4", effort: "high" })

    expect((await postWork("/api/work/threads", createPayload)).status).toBe(201)
    expect(mocks.updateWorkProject).not.toHaveBeenCalled()
  })

  it("blocks cross-origin Origin, non-same-origin Sec-Fetch-Site, and non-JSON Content-Type on /api/work/* mutations with 403/415 (RedTeam P2-3)", async () => {
    const targets = ["/api/work/threads/wt_1/send", "/api/work/threads/wt_1/respond"] as const
    for (const path of targets) {
      const url = `https://alook.ai${path}`
      const badOrigin = await postWork(path, { text: "csrf" }, { Origin: "https://sub.alook.ai" })
      expect(badOrigin.status, `bad origin ${url}`).toBe(403)
      expect(badOrigin.headers.get("cache-control")).toBe("private, no-store, max-age=0")

      const badFetchSite = await postWork(path, { text: "csrf" }, { "Sec-Fetch-Site": "same-site" })
      expect(badFetchSite.status, `bad fetch-site ${url}`).toBe(403)

      const badContentType = await postWork(path, { text: "csrf" }, {
        Origin: "https://alook.ai",
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "text/plain",
      })
      expect(badContentType.status, `bad content-type ${url}`).toBe(415)
    }

    mocks.getWorkThreadForOwner.mockResolvedValueOnce({ ...sampleThread, status: "waiting_input", activeTurnId: "turn_1" })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, status: 200, data: { sent: 1 } })
    const okRes = await postWork(
      "/api/work/threads/wt_1/respond",
      { requestId: "req_1", turnId: "turn_1", optionId: "allow", approved: true },
      { Origin: "https://alook.ai", "Sec-Fetch-Site": "same-origin" },
    )
    expect(okRes.status).toBe(200)
  })

  it("batches queued-turn attachment ownership via listOwnedAttachmentsByIds preserving order, duplicates, 1-item parity, and 404 on missing/unauthorized", async () => {
    const busyThread = { ...sampleThread, status: "running" as const, activeTurnId: "turn-busy-1" }
    const queueWith = (
      rows: Array<{ id: string; filename: string; contentType: string | null; size: number | null }>,
      attachments: string[],
      ok = true,
    ) => {
      mocks.listOwnedAttachmentsByIds.mockClear()
      mocks.enqueueWorkPrompt.mockClear()
      mocks.getWorkThreadForOwner.mockResolvedValueOnce(busyThread)
      mocks.listOwnedAttachmentsByIds.mockResolvedValueOnce(rows)
      if (ok) mocks.enqueueWorkPrompt.mockResolvedValueOnce({ ok: true, thread: busyThread })
      return postWork("/api/work/threads/wt-1/send", { mode: "queue", content: "follow up", attachments })
    }

    // 1. Multi-item batching: 1 call preserving exact order + duplicates
    const multiRes = await queueWith(
      [
        { id: "att-2", filename: "b.png", contentType: "image/png", size: 200 },
        { id: "att-1", filename: "a.txt", contentType: null, size: null },
      ],
      ["att-1", "att-2", "att-1"],
    )
    expect(multiRes.status).toBe(201)
    expect(mocks.listOwnedAttachmentsByIds).toHaveBeenCalledTimes(1)
    expect(mocks.listOwnedAttachmentsByIds).toHaveBeenCalledWith(expect.anything(), ["att-1", "att-2", "att-1"], "owner-1")
    expect(mocks.enqueueWorkPrompt).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      item: expect.objectContaining({
        attachments: [
          { id: "att-1", filename: "a.txt", contentType: "application/octet-stream", size: 0 },
          { id: "att-2", filename: "b.png", contentType: "image/png", size: 200 },
          { id: "att-1", filename: "a.txt", contentType: "application/octet-stream", size: 0 },
        ],
      }),
    }))

    // 2. Single-item parity
    expect((await queueWith([{ id: "att-solo", filename: "solo.md", contentType: "text/markdown", size: 42 }], ["att-solo"])).status).toBe(201)
    expect(mocks.listOwnedAttachmentsByIds).toHaveBeenCalledTimes(1)

    // 3. Missing or unauthorized attachment returns 404 without enqueuing
    const missingRes = await queueWith([{ id: "att-1", filename: "a.txt", contentType: "text/plain", size: 10 }], ["att-1", "att-foreign"], false)
    expect(missingRes.status).toBe(404)
    expect(await missingRes.json()).toEqual({ error: "attachment not found" })
    expect(mocks.enqueueWorkPrompt).not.toHaveBeenCalled()
  })
})
