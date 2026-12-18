import { createHmac } from "node:crypto"
import {
  COMMUNITY_BOT_ACTOR_HEADER,
  COMMUNITY_CONTRACT_HEADER,
  WORK_LOCAL_MACHINE_HEADER,
  WS_EVENTS,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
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
  getOwnedAttachmentById: vi.fn(),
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

vi.mock("@alook/shared/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/db")>()
  return {
    ...actual,
    withD1Retry: (op: () => unknown) => op(),
    queries: {
      ...actual.queries,
      session: {
        ...actual.queries.session,
        getSessionWithUserByToken: mocks.getSessionWithUserByToken,
        deleteSessionById: mocks.deleteSessionById,
      },
      communityMachine: {
        ...actual.queries.communityMachine,
        getMachineByIdForUser: mocks.getMachineByIdForUser,
      },
      communityAttachment: {
        ...actual.queries.communityAttachment,
        getOwnedAttachmentById: mocks.getOwnedAttachmentById,
      },
      communityWorkThread: {
        ...actual.queries.communityWorkThread,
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
      communityMessageDelete: {
        ...actual.queries.communityMessageDelete,
        softDeleteMessage: mocks.softDeleteMessage,
      },
      communityDeleteMedia: {
        ...actual.queries.communityDeleteMedia,
        deleteChannelWithMedia: mocks.deleteChannelWithMedia,
      },
    },
  }
})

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
const testEnv = {
  DB: {} as D1Database,
  BETTER_AUTH_SECRET: SECRET,
} as ApiEnv

function cookieFor(token: string): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

const AUTH_HEADERS = { Cookie: cookieFor("tok_owner") }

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

describe("Hono /api/work/* routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "owner-1",
      email: "owner@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mocks.broadcastToUserSafe.mockResolvedValue(undefined)
  })

  it("enforces fail-closed auth before body parsing and returns plain JSON errors outside /api/community/*", async () => {
    const cmkWithCookie = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: {
          ...AUTH_HEADERS,
          Authorization: "Bearer cmk_secret",
          "Content-Type": "application/json",
        },
        body: "{invalid-json",
      },
      testEnv,
    )
    expect(cmkWithCookie.status).toBe(403)
    expect(cmkWithCookie.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()
    await expect(cmkWithCookie.json()).resolves.toEqual({
      error: "forbidden: not available to work threads",
    })
    expect(mocks.getSessionWithUserByToken).not.toHaveBeenCalled()

    const botActor = await app.request(
      "https://alook.ai/api/work/projects",
      {
        method: "POST",
        headers: {
          ...AUTH_HEADERS,
          [COMMUNITY_BOT_ACTOR_HEADER]: "bot-1",
          "Content-Type": "application/json",
        },
        body: "{invalid-json",
      },
      testEnv,
    )
    expect(botActor.status).toBe(403)
    await expect(botActor.json()).resolves.toEqual({
      error: "bot selection is not supported by this endpoint",
    })

    const bearerAl = await app.request(
      "https://alook.ai/api/work/usage",
      { headers: { Authorization: "Bearer al_legacy" } },
      testEnv,
    )
    expect(bearerAl.status).toBe(401)
    await expect(bearerAl.json()).resolves.toEqual({ error: "invalid token" })

    const mismatch = await app.request(
      "https://alook.ai/api/work/projects",
      {
        headers: {
          ...AUTH_HEADERS,
          [API_SESSION_ACCOUNT_HEADER]: "other-user",
        },
      },
      testEnv,
    )
    expect(mismatch.status).toBe(409)
    expect(mismatch.headers.get(API_SESSION_ACCOUNT_MISMATCH_HEADER)).toBe("1")

    const unauth = await app.request("https://alook.ai/api/work/threads", {}, testEnv)
    expect(unauth.status).toBe(401)
    await expect(unauth.json()).resolves.toEqual({ error: "unauthorized" })
  })

  it("handles /api/work/projects CRUD, check-cwd, and list-dirs", async () => {
    mocks.listWorkProjectsForOwner.mockResolvedValueOnce([sampleProject])
    const listRes = await app.request(
      "https://alook.ai/api/work/projects",
      { headers: AUTH_HEADERS },
      testEnv,
    )
    expect(listRes.status).toBe(200)
    expect(listRes.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()
    await expect(listRes.json()).resolves.toEqual({ projects: [sampleProject] })

    const badCreate = await app.request(
      "https://alook.ai/api/work/projects",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ machineId: "mach-1", name: "" }),
      },
      testEnv,
    )
    expect(badCreate.status).toBe(400)

    mocks.getMachineByIdForUser.mockResolvedValueOnce(null)
    const missingMachine = await app.request(
      "https://alook.ai/api/work/projects",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ machineId: "mach-missing", name: "alook", cwd: "/repo" }),
      },
      testEnv,
    )
    expect(missingMachine.status).toBe(404)

    mocks.getMachineByIdForUser.mockResolvedValueOnce({ id: "mach-1", status: "online" })
    mocks.upsertWorkProject.mockResolvedValueOnce(sampleProject)
    const createRes = await app.request(
      "https://alook.ai/api/work/projects",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ machineId: "mach-1", name: "alook", cwd: "/repo" }),
      },
      testEnv,
    )
    expect(createRes.status).toBe(201)
    await expect(createRes.json()).resolves.toEqual({ project: sampleProject })

    mocks.updateWorkProject.mockResolvedValueOnce({ ...sampleProject, name: "renamed" })
    const patchRes = await app.request(
      "https://alook.ai/api/work/projects/proj-1",
      {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "renamed" }),
      },
      testEnv,
    )
    expect(patchRes.status).toBe(200)
    await expect(patchRes.json()).resolves.toMatchObject({ project: { name: "renamed" } })

    mocks.updateWorkProject.mockResolvedValueOnce(null)
    const patch404 = await app.request(
      "https://alook.ai/api/work/projects/proj-missing",
      {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "renamed" }),
      },
      testEnv,
    )
    expect(patch404.status).toBe(404)

    mocks.deleteWorkProject.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    const delOk = await app.request(
      "https://alook.ai/api/work/projects/proj-1",
      { method: "DELETE", headers: AUTH_HEADERS },
      testEnv,
    )
    expect(delOk.status).toBe(204)
    const delMissing = await app.request(
      "https://alook.ai/api/work/projects/proj-missing",
      { method: "DELETE", headers: AUTH_HEADERS },
      testEnv,
    )
    expect(delMissing.status).toBe(404)

    mocks.getMachineByIdForUser.mockResolvedValue({ id: "mach-1", status: "online" })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({
      ok: true,
      data: { ok: true, exists: true, isGitRepo: true, gitBranch: "main" },
    })
    const cwdRes = await app.request(
      "https://alook.ai/api/work/projects/check-cwd",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ machineId: "mach-1", cwd: "/repo" }),
      },
      testEnv,
    )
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
    const cwdFail = await app.request(
      "https://alook.ai/api/work/projects/check-cwd",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ machineId: "mach-1", cwd: "/repo" }),
      },
      testEnv,
    )
    expect(cwdFail.status).toBe(503)

    mocks.dispatchWorkCommand.mockResolvedValueOnce({
      ok: true,
      data: { ok: true, baseDir: "~", entries: [{ name: "Desktop", path: "~/Desktop", isGitRepo: false }] },
    })
    const dirsRes = await app.request(
      "https://alook.ai/api/work/projects/list-dirs",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ machineId: "mach-1", prefix: "～/Des" }),
      },
      testEnv,
    )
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
    const listRes = await app.request(
      "https://alook.ai/api/work/threads?includeArchived=1",
      { headers: AUTH_HEADERS },
      testEnv,
    )
    expect(listRes.status).toBe(200)
    expect(mocks.listWorkThreadsForOwner).toHaveBeenCalledWith(expect.anything(), "owner-1", {
      includeArchived: true,
    })

    mocks.getWorkProjectForOwner.mockResolvedValueOnce(sampleProject)
    mocks.createWorkThread.mockResolvedValueOnce({ ...sampleThread, projectId: "proj-1" })
    const createRes = await app.request(
      "https://alook.ai/api/work/threads",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: "proj-1", runtime: "claude", title: "Fix tests" }),
      },
      testEnv,
    )
    expect(createRes.status).toBe(201)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      expect.objectContaining({ type: WS_EVENTS.WORK_THREAD_UPDATED, channelId: "wt-1" }),
    )

    mocks.updateWorkThreadMeta.mockResolvedValueOnce({ ok: false, reason: "thread_started" })
    const patchStarted = await app.request(
      "https://alook.ai/api/work/threads/wt-1",
      {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ runtime: "codex-app" }),
      },
      testEnv,
    )
    expect(patchStarted.status).toBe(400)
    await expect(patchStarted.json()).resolves.toEqual({
      error: "Cannot change agent after a thread has started",
    })

    mocks.updateWorkThreadMeta.mockResolvedValueOnce({ ok: false, reason: "turn_active" })
    const patchActive = await app.request(
      "https://alook.ai/api/work/threads/wt-1",
      {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ runtime: "codex-app" }),
      },
      testEnv,
    )
    expect(patchActive.status).toBe(409)

    mocks.updateWorkThreadMeta.mockResolvedValueOnce({
      ok: true,
      thread: { ...sampleThread, runtime: "codex-app" },
      runtimeChanged: true,
      previousActiveTurnId: null,
    })
    const patchIdleRuntime = await app.request(
      "https://alook.ai/api/work/threads/wt-1",
      {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ runtime: "codex-app" }),
      },
      testEnv,
    )
    expect(patchIdleRuntime.status).toBe(200)
    expect(mocks.scheduleWorkSessionClose).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      "mach-1",
      "wt-1",
    )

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
    const archiveOffline = await app.request(
      "https://alook.ai/api/work/threads/wt-1",
      {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ archived: true }),
      },
      testEnv,
    )
    expect(archiveOffline.status).toBe(200)
    expect(mocks.failWorkTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ channelId: "wt-1", turnId: "turn_arch_1" }),
    )

    mocks.getWorkThreadForOwner.mockResolvedValueOnce({
      ...sampleThread,
      status: "running",
      activeTurnId: "turn-9",
    })
    mocks.fetchLiveWorkTurn.mockResolvedValueOnce({
      channelId: "wt-1",
      turnId: "turn-9",
      runtime: "claude",
      streamSeq: 2,
      blocks: [{ kind: "text", text: "streaming" }],
      startedAt: "2026-01-01T00:00:00.000Z",
    })
    const liveRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1/live",
      { headers: AUTH_HEADERS },
      testEnv,
    )
    expect(liveRes.status).toBe(200)
    await expect(liveRes.json()).resolves.toMatchObject({
      live: { turnId: "turn-9", streamSeq: 2 },
    })

    mocks.dequeueWorkPrompt.mockResolvedValueOnce(sampleThread)
    const dequeueRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1/queue/q-1",
      { method: "DELETE", headers: AUTH_HEADERS },
      testEnv,
    )
    expect(dequeueRes.status).toBe(200)

    const waitingThread = {
      ...sampleThread,
      status: "waiting_input" as const,
      activeTurnId: "turn_wait_1",
    }
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(waitingThread)
    mocks.getMachineByIdForUser.mockResolvedValueOnce({ id: "mach-1", status: "online" })
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce({ ...waitingThread, status: "running" as const })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 0, unsupported: 0 } })
    const localRespond = await app.request(
      "https://alook.ai/api/work/threads/wt-1/respond",
      {
        method: "POST",
        headers: {
          ...AUTH_HEADERS,
          "Content-Type": "application/json",
          [WORK_LOCAL_MACHINE_HEADER]: "mach-1",
        },
        body: JSON.stringify({
          requestId: "req-1",
          turnId: "turn_wait_1",
          optionId: "allow",
          approved: true,
          localDispatched: true,
        }),
      },
      testEnv,
    )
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
    const staleRespond = await app.request(
      "https://alook.ai/api/work/threads/wt-1/respond",
      {
        method: "POST",
        headers: {
          ...AUTH_HEADERS,
          "Content-Type": "application/json",
          [WORK_LOCAL_MACHINE_HEADER]: "mach-1",
        },
        body: JSON.stringify({
          requestId: "req-1",
          turnId: "turn_wait_1",
          approved: true,
          localDispatched: true,
        }),
      },
      testEnv,
    )
    expect(staleRespond.status).toBe(409)

    mocks.getWorkThreadForOwner.mockResolvedValueOnce(waitingThread)
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 0, unsupported: 0 } })
    const offlineRespond = await app.request(
      "https://alook.ai/api/work/threads/wt-1/respond",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ requestId: "req-1", turnId: "turn_wait_1", approved: true }),
      },
      testEnv,
    )
    expect(offlineRespond.status).toBe(503)

    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread)
    const idleStop = await app.request(
      "https://alook.ai/api/work/threads/wt-1/stop",
      { method: "POST", headers: AUTH_HEADERS },
      testEnv,
    )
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
    const offlineStop = await app.request(
      "https://alook.ai/api/work/threads/wt-1/stop",
      { method: "POST", headers: AUTH_HEADERS },
      testEnv,
    )
    expect(offlineStop.status).toBe(200)
    await expect(offlineStop.json()).resolves.toMatchObject({
      stopped: true,
      thread: { status: "failed" },
    })

    mocks.broadcastToUserSafe.mockClear()
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread)
    mocks.deleteChannelWithMedia.mockResolvedValueOnce({ deleted: true, readStateRevisions: [] })
    const delThread = await app.request(
      "https://alook.ai/api/work/threads/wt-1",
      { method: "DELETE", headers: AUTH_HEADERS },
      testEnv,
    )
    expect(delThread.status).toBe(204)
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

    const emptyPayload = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "   " }),
      },
      testEnv,
    )
    expect(emptyPayload.status).toBe(400)

    const missingLocalTurnId = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: {
          ...AUTH_HEADERS,
          "Content-Type": "application/json",
          [WORK_LOCAL_MACHINE_HEADER]: "mach-1",
        },
        body: JSON.stringify({ content: "local", localDispatched: true }),
      },
      testEnv,
    )
    expect(missingLocalTurnId.status).toBe(400)

    mocks.getWorkThreadForOwner.mockResolvedValueOnce({
      ...sampleThread,
      externalSessionId: "ext-1",
    })
    const lockedRuntime = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "switch", runtime: "codex-app" }),
      },
      testEnv,
    )
    expect(lockedRuntime.status).toBe(400)
    expect(mocks.startWorkTurn).not.toHaveBeenCalled()

    mocks.getCommunityMessageReplay.mockResolvedValueOnce({
      ok: true,
      deduped: true,
      row: { id: "m-1", seq: 1, channelId: "wt-1", createdAt: "2026-01-01T00:00:00.000Z" },
      attachments: [],
    })
    const replayRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "hi", clientNonce: "cn-1" }),
      },
      testEnv,
    )
    expect(replayRes.status).toBe(200)
    expect(mocks.startWorkTurn).not.toHaveBeenCalled()
    expect(mocks.createCommunityMessage).not.toHaveBeenCalled()

    mocks.getWorkThreadForOwner.mockResolvedValueOnce({
      ...sampleThread,
      status: "running",
      activeTurnId: "t-busy",
    })
    mocks.getCommunityMessageReplay.mockResolvedValueOnce(null)
    const busyRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "busy", clientNonce: "cn-2" }),
      },
      testEnv,
    )
    expect(busyRes.status).toBe(409)
    expect(mocks.createCommunityMessage).not.toHaveBeenCalled()

    mocks.startWorkTurn.mockResolvedValueOnce({ rejected: "thread_started" })
    const raceRuntimeReject = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "race", runtime: "codex-app" }),
      },
      testEnv,
    )
    expect(raceRuntimeReject.status).toBe(400)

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
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: false,
      status: 400,
      error: "invalid attachment",
    })
    mocks.failWorkTurn.mockResolvedValueOnce(sampleThread)
    const rollbackRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "bad", attachments: ["att-missing"] }),
      },
      testEnv,
    )
    expect(rollbackRes.status).toBe(400)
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
    const queueFallthrough = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "follow up\nmore", mode: "queue" }),
      },
      testEnv,
    )
    expect(queueFallthrough.status).toBe(201)
    expect(mocks.updateWorkThreadMeta).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      "wt-1",
      { title: "follow up" },
    )

    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread)
    const cloudLateSteer = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "steer idle", mode: "steer" }),
      },
      testEnv,
    )
    expect(cloudLateSteer.status).toBe(409)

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
    const localFastDone = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: {
          ...AUTH_HEADERS,
          "Content-Type": "application/json",
          [WORK_LOCAL_MACHINE_HEADER]: "mach-1",
        },
        body: JSON.stringify({
          content: "fast local",
          turnId: "turn_fast_1234",
          localDispatched: true,
        }),
      },
      testEnv,
    )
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
    const localSeedRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: {
          ...AUTH_HEADERS,
          "Content-Type": "application/json",
          [WORK_LOCAL_MACHINE_HEADER]: "mach-1",
        },
        body: JSON.stringify({
          content: "Local prompt\nsecond line",
          turnId: "turn_local_seed_1",
          localDispatched: true,
        }),
      },
      testEnv,
    )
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
      const res = await app.request(
        `https://alook.ai/api/work/usage${query}`,
        { headers: AUTH_HEADERS },
        testEnv,
      )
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
    const titleRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1",
      {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Renamed" }),
      },
      testEnv,
    )
    expect(titleRes.status).toBe(200)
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
    const archiveRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1",
      {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ archived: true }),
      },
      testEnv,
    )
    expect(archiveRes.status).toBe(200)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      { type: WS_EVENTS.UNREAD_BUMP, userId: "owner-1", channelId: "wt-1" },
    )

    // 3. DELETE thread -> emits non-passive UNREAD_BUMP
    mocks.broadcastToUserSafe.mockClear()
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread)
    mocks.deleteChannelWithMedia.mockResolvedValueOnce({ deleted: true, readStateRevisions: [] })
    const deleteRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1",
      { method: "DELETE", headers: AUTH_HEADERS },
      testEnv,
    )
    expect(deleteRes.status).toBe(204)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      { type: WS_EVENTS.UNREAD_BUMP, userId: "owner-1", channelId: "wt-1" },
    )

    // 4. POST /respond with localDispatched: true -> emits non-passive UNREAD_BUMP
    mocks.broadcastToUserSafe.mockClear()
    mocks.getWorkThreadForOwner.mockResolvedValueOnce({
      ...sampleThread,
      status: "waiting_input" as const,
      activeTurnId: "turn-w1",
    })
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce({
      ...sampleThread,
      status: "running" as const,
      activeTurnId: "turn-w1",
    })
    const localRespondRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1/respond",
      {
        method: "POST",
        headers: {
          ...AUTH_HEADERS,
          "Content-Type": "application/json",
          [WORK_LOCAL_MACHINE_HEADER]: "mach-1",
        },
        body: JSON.stringify({
          requestId: "req-1",
          turnId: "turn-w1",
          decision: "allow",
          localDispatched: true,
        }),
      },
      testEnv,
    )
    expect(localRespondRes.status).toBe(200)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      { type: WS_EVENTS.UNREAD_BUMP, userId: "owner-1", channelId: "wt-1" },
    )

    // 5. POST /stop on offline waiting_input thread -> emits non-passive UNREAD_BUMP
    mocks.broadcastToUserSafe.mockClear()
    mocks.getWorkThreadForOwner.mockResolvedValueOnce({
      ...sampleThread,
      status: "waiting_input" as const,
      activeTurnId: "turn-w2",
    })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 0, unsupported: 0 } })
    mocks.failWorkTurn.mockResolvedValueOnce({
      ...sampleThread,
      status: "failed" as const,
      activeTurnId: null,
    })
    const offlineStopRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1/stop",
      { method: "POST", headers: AUTH_HEADERS },
      testEnv,
    )
    expect(offlineStopRes.status).toBe(200)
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
    const retryAttachment = {
      id: "att-1",
      filename: "trace.png",
      contentType: "image/png",
      size: 2048,
    }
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
    const steerRetry = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "x", mode: "steer", retryMessageId: "m-user-1" }),
      },
      testEnv,
    )
    expect(steerRetry.status).toBe(400)

    // 2. Rejects retryMessageId when thread is not failed (409)
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce(humanRetryMsg)
    const nonFailedRetry = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "", retryMessageId: "m-user-1" }),
      },
      testEnv,
    )
    expect(nonFailedRetry.status).toBe(409)
    expect(mocks.startWorkTurn).not.toHaveBeenCalled()
    expect(mocks.createCommunityMessage).not.toHaveBeenCalled()

    // 3. Rejects missing / cross-channel retryMessageId (404)
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(failedThread)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce(null)
    const missingMsgRetry = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "", retryMessageId: "m-missing" }),
      },
      testEnv,
    )
    expect(missingMsgRetry.status).toBe(404)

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
    const workTurnRetry = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "", retryMessageId: "m-turn-fail" }),
      },
      testEnv,
    )
    expect(workTurnRetry.status).toBe(400)

    // 5. Cloud dispatch failure (503) rolls back claim and does NOT delete the failed error bubble
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(failedThread)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce(humanRetryMsg)
    mocks.startWorkTurn.mockResolvedValueOnce({
      thread: { ...failedThread, status: "running", activeTurnId: "t-retry-503", lastError: null },
      previous: {
        status: "failed",
        lastError: "Rate limited",
        runtime: failedThread.runtime,
        model: failedThread.model,
        effort: failedThread.effort,
        externalSessionId: null,
      },
    })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: false, status: 503, error: "Machine unreachable" })
    mocks.failWorkTurn.mockResolvedValueOnce(failedThread)
    const dispatchFailRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "", retryMessageId: "m-user-1", turnId: "t-retry-503" }),
      },
      testEnv,
    )
    expect(dispatchFailRes.status).toBe(503)
    expect(mocks.createCommunityMessage).not.toHaveBeenCalled()
    expect(mocks.listFailedWorkTurnMessagesAfterSeq).not.toHaveBeenCalled()
    expect(mocks.softDeleteMessage).not.toHaveBeenCalled()
    expect(mocks.failWorkTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        turnId: "t-retry-503",
        status: "failed",
        error: "Rate limited",
      }),
    )

    // 6. Successful cloud retry reuses original attachment-only message (0 new user messages), soft-deletes failed turn, and broadcasts MESSAGE_DELETE
    mocks.broadcastToUserSafe.mockClear()
    mocks.dispatchWorkCommand.mockClear()
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(failedThread)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce(humanRetryMsg)
    mocks.startWorkTurn.mockResolvedValueOnce({
      thread: { ...failedThread, status: "running", activeTurnId: "t-retry-ok", lastError: null },
      previous: {
        status: "failed",
        lastError: "Rate limited",
        runtime: failedThread.runtime,
        model: failedThread.model,
        effort: failedThread.effort,
        externalSessionId: null,
      },
    })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 1, unsupported: 0 } })
    mocks.listFailedWorkTurnMessagesAfterSeq.mockResolvedValueOnce([{ id: "m-err-4", seq: 4 }])
    mocks.softDeleteMessage.mockResolvedValueOnce({
      deleted: true,
      deletedAt: "2026-01-01T00:01:00.000Z",
      lastMessageAt: "2026-01-01T00:00:08.000Z",
      wasPinned: false,
      deletedThreadId: null,
      readStateRevisions: [],
      orphanedR2Keys: [],
    })
    const cloudRetryRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "", retryMessageId: "m-user-1", turnId: "t-retry-ok" }),
      },
      testEnv,
    )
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
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      {
        type: WS_EVENTS.MESSAGE_DELETE,
        channelId: "wt-1",
        serverId: null,
        messageId: "m-err-4",
        seq: 4,
        deletedAt: "2026-01-01T00:01:00.000Z",
        lastMessageAt: "2026-01-01T00:00:08.000Z",
        wasPinned: false,
      },
    )

    // 7. Verified localDispatched retry also skips createCommunityMessage and clears failed assistant turn
    mocks.broadcastToUserSafe.mockClear()
    mocks.softDeleteMessage.mockClear()
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(failedThread)
    mocks.getCommunityMessageReplay.mockResolvedValueOnce(null)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce({
      ...humanRetryMsg,
      content: "Retry local prompt",
      attachments: [],
    })
    mocks.startWorkTurn.mockResolvedValueOnce({
      thread: { ...failedThread, status: "running", activeTurnId: "wt_local_retry_1", lastError: null },
      previous: {
        status: "failed",
        lastError: "Rate limited",
        runtime: failedThread.runtime,
        model: failedThread.model,
        effort: failedThread.effort,
        externalSessionId: null,
      },
    })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 0, unsupported: 0, skipped: true } })
    mocks.listFailedWorkTurnMessagesAfterSeq.mockResolvedValueOnce([{ id: "m-err-5", seq: 5 }])
    mocks.softDeleteMessage.mockResolvedValueOnce({
      deleted: true,
      deletedAt: "2026-01-01T00:02:00.000Z",
      lastMessageAt: "2026-01-01T00:00:08.000Z",
      wasPinned: false,
      deletedThreadId: null,
      readStateRevisions: [],
      orphanedR2Keys: [],
    })
    const localRetryRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: {
          ...AUTH_HEADERS,
          "Content-Type": "application/json",
          [WORK_LOCAL_MACHINE_HEADER]: "mach-1",
        },
        body: JSON.stringify({
          content: "Retry local prompt",
          retryMessageId: "m-user-1",
          turnId: "wt_local_retry_1",
          localDispatched: true,
        }),
      },
      testEnv,
    )
    expect(localRetryRes.status).toBe(201)
    await expect(localRetryRes.json()).resolves.toMatchObject({
      message: { id: "m-user-1", seq: 3, channelId: "wt-1" },
      turnId: "wt_local_retry_1",
      localDispatched: true,
      clearedMessageIds: ["m-err-5"],
    })
    expect(mocks.createCommunityMessage).not.toHaveBeenCalled()
    expect(mocks.softDeleteMessage).toHaveBeenCalledWith(
      expect.anything(),
      { messageId: "m-err-5", channelId: "wt-1" },
    )
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      expect.objectContaining({
        type: WS_EVENTS.MESSAGE_DELETE,
        channelId: "wt-1",
        messageId: "m-err-5",
        seq: 5,
      }),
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
    const staleMsgRetry = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "", retryMessageId: "m-user-old" }),
      },
      testEnv,
    )
    expect(staleMsgRetry.status).toBe(409)
    await expect(staleMsgRetry.json()).resolves.toEqual({
      error: "Only the latest user message can be retried",
    })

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
    mocks.softDeleteMessage.mockResolvedValueOnce({
      deleted: true,
      deletedAt: "2026-01-01T00:02:11.000Z",
      lastMessageAt: "2026-01-01T00:02:10.000Z",
      wasPinned: false,
      deletedThreadId: null,
      readStateRevisions: [],
      orphanedR2Keys: [],
    })
    const priorReplayRetryRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: {
          ...AUTH_HEADERS,
          "Content-Type": "application/json",
          [WORK_LOCAL_MACHINE_HEADER]: "mach-1",
        },
        body: JSON.stringify({
          content: "Fast local retry",
          retryMessageId: "m-user-1",
          turnId: "wt_local_fast_1",
          localDispatched: true,
        }),
      },
      testEnv,
    )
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
      expect.objectContaining({
        type: WS_EVENTS.MESSAGE_DELETE,
        channelId: "wt-1",
        messageId: "m-err-old",
        seq: 4,
      }),
    )

    // 10. P2-1 + resilience: retry response ALWAYS includes clearedMessageIds: [] when zero failed bubbles exist or cleanup fails safely
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(failedThread)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce(humanRetryMsg)
    mocks.startWorkTurn.mockResolvedValueOnce({
      thread: { ...failedThread, status: "running", activeTurnId: "t-retry-empty", lastError: null },
      previous: {
        status: "failed",
        lastError: "Rate limited",
        runtime: failedThread.runtime,
        model: failedThread.model,
        effort: failedThread.effort,
        externalSessionId: null,
      },
    })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 1, unsupported: 0 } })
    mocks.listFailedWorkTurnMessagesAfterSeq.mockResolvedValueOnce([])
    const emptyClearRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "", retryMessageId: "m-user-1", turnId: "t-retry-empty" }),
      },
      testEnv,
    )
    expect(emptyClearRes.status).toBe(201)
    await expect(emptyClearRes.json()).resolves.toMatchObject({
      turnId: "t-retry-empty",
      clearedMessageIds: [],
    })

    // Cleanup error resilience: list/delete failure never aborts an already-dispatched retry
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(failedThread)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce(humanRetryMsg)
    mocks.startWorkTurn.mockResolvedValueOnce({
      thread: { ...failedThread, status: "running", activeTurnId: "t-retry-resil", lastError: null },
      previous: {
        status: "failed",
        lastError: "Rate limited",
        runtime: failedThread.runtime,
        model: failedThread.model,
        effort: failedThread.effort,
        externalSessionId: null,
      },
    })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 1, unsupported: 0 } })
    mocks.listFailedWorkTurnMessagesAfterSeq.mockRejectedValueOnce(new Error("transient d1 error"))
    const resilRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "", retryMessageId: "m-user-1", turnId: "t-retry-resil" }),
      },
      testEnv,
    )
    expect(resilRes.status).toBe(201)
    await expect(resilRes.json()).resolves.toMatchObject({
      turnId: "t-retry-resil",
      clearedMessageIds: [],
    })

    // Claim race on cloud retry (startWorkTurn returns null) returns 409
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(failedThread)
    mocks.getWorkThreadMessageForRetry.mockResolvedValueOnce(humanRetryMsg)
    mocks.startWorkTurn.mockResolvedValueOnce(null)
    const claimRaceRes = await app.request(
      "https://alook.ai/api/work/threads/wt-1/send",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "", retryMessageId: "m-user-1", turnId: "t-retry-race" }),
      },
      testEnv,
    )
    expect(claimRaceRes.status).toBe(409)
  })

  it("backfills work_project default runtime/model/effort on POST /api/work/threads only when null", async () => {
    mocks.getWorkProjectForOwner.mockResolvedValueOnce({
      ...sampleProject,
      defaultRuntime: null,
      defaultModel: null,
      defaultEffort: null,
    })
    mocks.createWorkThread.mockResolvedValueOnce({
      ...sampleThread,
      runtime: "codex-app",
      model: "gpt-5.4",
      effort: "high",
    })
    mocks.updateWorkProject.mockResolvedValueOnce({
      ...sampleProject,
      defaultRuntime: "codex-app",
      defaultModel: "gpt-5.4",
      defaultEffort: "high",
    })

    const resNull = await app.request(
      "https://alook.ai/api/work/threads",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: sampleProject.id,
          runtime: "codex-app",
          model: "gpt-5.4",
          effort: "high",
        }),
      },
      testEnv,
    )
    expect(resNull.status).toBe(201)
    expect(mocks.updateWorkProject).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      sampleProject.id,
      { defaultRuntime: "codex-app", defaultModel: "gpt-5.4", defaultEffort: "high" },
    )

    mocks.updateWorkProject.mockClear()
    mocks.getWorkProjectForOwner.mockResolvedValueOnce({
      ...sampleProject,
      defaultRuntime: "claude",
      defaultModel: "claude-sonnet-4-6",
      defaultEffort: "medium",
    })
    mocks.createWorkThread.mockResolvedValueOnce({
      ...sampleThread,
      runtime: "codex-app",
      model: "gpt-5.4",
      effort: "high",
    })

    const resExisting = await app.request(
      "https://alook.ai/api/work/threads",
      {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: sampleProject.id,
          runtime: "codex-app",
          model: "gpt-5.4",
          effort: "high",
        }),
      },
      testEnv,
    )
    expect(resExisting.status).toBe(201)
    expect(mocks.updateWorkProject).not.toHaveBeenCalled()
  })

  it("blocks cross-origin Origin, non-same-origin Sec-Fetch-Site, and non-JSON Content-Type on /api/work/* mutations with 403/415 (RedTeam P2-3)", async () => {
    const targets = [
      "https://alook.ai/api/work/threads/wt_1/send",
      "https://alook.ai/api/work/threads/wt_1/respond",
    ] as const
    for (const url of targets) {
      const badOrigin = await app.request(
        url,
        {
          method: "POST",
          headers: { ...AUTH_HEADERS, Origin: "https://sub.alook.ai", "Content-Type": "application/json" },
          body: JSON.stringify({ text: "csrf" }),
        },
        testEnv,
      )
      expect(badOrigin.status, `bad origin ${url}`).toBe(403)
      expect(badOrigin.headers.get("cache-control")).toBe("private, no-store, max-age=0")

      const badFetchSite = await app.request(
        url,
        {
          method: "POST",
          headers: { ...AUTH_HEADERS, "Sec-Fetch-Site": "same-site", "Content-Type": "application/json" },
          body: JSON.stringify({ text: "csrf" }),
        },
        testEnv,
      )
      expect(badFetchSite.status, `bad fetch-site ${url}`).toBe(403)

      const badContentType = await app.request(
        url,
        {
          method: "POST",
          headers: { ...AUTH_HEADERS, Origin: "https://alook.ai", "Sec-Fetch-Site": "same-origin", "Content-Type": "text/plain" },
          body: JSON.stringify({ text: "csrf" }),
        },
        testEnv,
      )
      expect(badContentType.status, `bad content-type ${url}`).toBe(415)
    }

    mocks.getWorkThreadForOwner.mockResolvedValueOnce({
      ...sampleThread,
      status: "waiting_input",
      activeTurnId: "turn_1",
    })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, status: 200, data: { sent: 1 } })
    const okRes = await app.request(
      "https://alook.ai/api/work/threads/wt_1/respond",
      {
        method: "POST",
        headers: {
          ...AUTH_HEADERS,
          Origin: "https://alook.ai",
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ requestId: "req_1", turnId: "turn_1", optionId: "allow", approved: true }),
      },
      testEnv,
    )
    expect(okRes.status).toBe(200)
  })
})
