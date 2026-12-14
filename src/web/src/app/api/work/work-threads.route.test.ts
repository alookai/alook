import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { WORK_LOCAL_MACHINE_HEADER, WORK_THREAD_HEADER } from "@alook/shared"

const mocks = vi.hoisted(() => ({
  getCloudflareContext: vi.fn(),
  resolveHumanAuth: vi.fn(),
  findActiveCredentialByBearer: vi.fn(),
  getWorkThreadByChannelId: vi.fn(),
  getWorkThreadForOwner: vi.fn(),
  getWorkThreadAttachmentById: vi.fn(),
  listWorkProjectsForOwner: vi.fn(),
  upsertWorkProject: vi.fn(),
  listWorkThreadsForOwner: vi.fn(),
  createWorkThread: vi.fn(),
  startWorkTurn: vi.fn(),
  failWorkTurn: vi.fn(),
  setWorkThreadWaitingInput: vi.fn(),
  updateWorkThreadMeta: vi.fn(),
  enqueueWorkPrompt: vi.fn(),
  dequeueWorkPrompt: vi.fn(),
  getWorkThreadDailyUsage: vi.fn(),
  getMachineByIdForUser: vi.fn(),
  deleteChannelWithMedia: vi.fn(),
  createCommunityMessage: vi.fn(),
  getCommunityMessageReplay: vi.fn(),
  broadcastToUserSafe: vi.fn(),
  dispatchWorkCommand: vi.fn(),
  fetchLiveWorkTurn: vi.fn(),
  scheduleWorkSessionClose: vi.fn(),
}))

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: mocks.getCloudflareContext,
}))

vi.mock("@/lib/db", () => ({
  getDb: () => ({}),
  getPrimaryDb: () => ({}),
}))

vi.mock("@/lib/middleware/auth", () => ({
  resolveHumanAuth: mocks.resolveHumanAuth,
  humanAuthPolicy: {
    resolve: async () => ({
      context: { env: { DB: {} }, userId: "owner-1", email: "owner@example.test" },
    }),
  },
}))

vi.mock("@alook/shared/db", async (original) => {
  const mod = await original<typeof import("@alook/shared/db")>()
  return {
    ...mod,
    queries: {
      ...mod.queries,
      communityMachine: {
        ...mod.queries.communityMachine,
        findActiveCredentialByBearer: mocks.findActiveCredentialByBearer,
        getMachineByIdForUser: mocks.getMachineByIdForUser,
      },
      communityWorkThread: {
        ...mod.queries.communityWorkThread,
        getWorkThreadByChannelId: mocks.getWorkThreadByChannelId,
        getWorkThreadForOwner: mocks.getWorkThreadForOwner,
        getWorkThreadAttachmentById: mocks.getWorkThreadAttachmentById,
        listWorkProjectsForOwner: mocks.listWorkProjectsForOwner,
        upsertWorkProject: mocks.upsertWorkProject,
        listWorkThreadsForOwner: mocks.listWorkThreadsForOwner,
        createWorkThread: mocks.createWorkThread,
        startWorkTurn: mocks.startWorkTurn,
        failWorkTurn: mocks.failWorkTurn,
        setWorkThreadWaitingInput: mocks.setWorkThreadWaitingInput,
        updateWorkThreadMeta: mocks.updateWorkThreadMeta,
        enqueueWorkPrompt: mocks.enqueueWorkPrompt,
        dequeueWorkPrompt: mocks.dequeueWorkPrompt,
        getWorkThreadDailyUsage: mocks.getWorkThreadDailyUsage,
      },
      communityDeleteMedia: {
        ...mod.queries.communityDeleteMedia,
        deleteChannelWithMedia: mocks.deleteChannelWithMedia,
      },
    },
  }
})

vi.mock("@/lib/community/server/message-handler.server", () => ({
  createCommunityMessage: mocks.createCommunityMessage,
  getCommunityMessageReplay: mocks.getCommunityMessageReplay,
}))

vi.mock("@/lib/community/server/fanout.server", () => ({
  broadcastToUserSafe: mocks.broadcastToUserSafe,
}))

vi.mock("@/lib/community/server/work-thread.server", () => ({
  dispatchWorkCommand: mocks.dispatchWorkCommand,
  fetchLiveWorkTurn: mocks.fetchLiveWorkTurn,
  scheduleWorkSessionClose: mocks.scheduleWorkSessionClose,
}))

import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { authorizeAttachment } from "@/lib/community/server/attachment-authorization.server"
import { POST as sendTurn } from "./threads/[id]/send/route"
import { POST as stopTurn } from "./threads/[id]/stop/route"
import { POST as respondInput } from "./threads/[id]/respond/route"
import { DELETE as deleteQueueItem } from "./threads/[id]/queue/[queueId]/route"
import { GET as getLive } from "./threads/[id]/live/route"
import { PATCH as patchThread, DELETE as deleteThread } from "./threads/[id]/route"
import { POST as listDirs } from "./projects/list-dirs/route"
import { GET as getWorkUsage } from "./usage/route"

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
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
}

describe("work thread actor auth and /api/work/* routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getCloudflareContext.mockResolvedValue({ env: { DB: {} } })
  })

  it("fails closed on cmk_ bearers unless allowWorkThreadMachine is enabled and enforces thread ownership", async () => {
    const req = new NextRequest("https://alook.test/api/community/messages", {
      headers: {
        Authorization: "Bearer cmk_secret",
        [WORK_THREAD_HEADER]: "wt-1",
      },
    })
    const denied = await communityActorPolicy().resolve(req)
    expect(denied instanceof Response && denied.status).toBe(403)

    mocks.findActiveCredentialByBearer.mockResolvedValueOnce({
      credentialId: "c1",
      userId: "owner-1",
      machineId: "mach-1",
      credentialHash: "h1",
      doName: "do-1",
    })
    mocks.getWorkThreadByChannelId.mockResolvedValueOnce({ ...sampleThread, machineId: "other-mach" })
    const wrongMachine = await communityActorPolicy({ allowWorkThreadMachine: true }).resolve(req)
    expect(wrongMachine instanceof Response && wrongMachine.status).toBe(404)

    mocks.findActiveCredentialByBearer.mockResolvedValueOnce({
      credentialId: "c1",
      userId: "owner-1",
      machineId: "mach-1",
      credentialHash: "h1",
      doName: "do-1",
    })
    mocks.getWorkThreadByChannelId.mockResolvedValueOnce(sampleThread)
    const allowed = await communityActorPolicy({ allowWorkThreadMachine: true }).resolve(req)
    expect(allowed instanceof Response).toBe(false)
    if (!(allowed instanceof Response)) {
      expect(allowed.context.actor).toEqual({
        kind: "work_thread_machine",
        userId: "owner-1",
        ownerUserId: "owner-1",
        machineId: "mach-1",
        workThreadId: "wt-1",
      })
    }
  })

  it("scopes work_thread_machine attachment downloads strictly to its workThreadId", async () => {
    mocks.getWorkThreadAttachmentById.mockResolvedValueOnce({ id: "att-1" })
    const okRes = await authorizeAttachment(
      { kind: "work_thread_machine", userId: "owner-1", ownerUserId: "owner-1", machineId: "mach-1", workThreadId: "wt-1" },
      {} as never,
      "att-1",
    )
    expect(okRes.ok).toBe(true)
    expect(mocks.getWorkThreadAttachmentById).toHaveBeenCalledWith({}, "wt-1", "att-1")

    mocks.getWorkThreadAttachmentById.mockResolvedValueOnce(null)
    const deniedRes = await authorizeAttachment(
      { kind: "work_thread_machine", userId: "owner-1", ownerUserId: "owner-1", machineId: "mach-1", workThreadId: "wt-1" },
      {} as never,
      "att-other-dm",
    )
    expect(deniedRes.ok).toBe(false)
  })

  it("sends a turn, dedupes retries without double-dispatch, rejects busy sends before inserting, and rolls back on failure", async () => {
    mocks.getWorkThreadForOwner.mockResolvedValue(sampleThread)
    mocks.getMachineByIdForUser.mockResolvedValue({ id: "mach-1", status: "online" })

    // 1. Idempotent retry -> short-circuits via getCommunityMessageReplay without claiming or dispatching
    mocks.getCommunityMessageReplay.mockResolvedValueOnce({
      ok: true,
      deduped: true,
      row: { id: "m1", seq: 1, channelId: "wt-1", createdAt: "2026-01-01T00:00:00.000Z" },
      attachments: [],
    })
    const dedupRes = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "hi", clientNonce: "n-1" }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(dedupRes.status).toBe(200)
    expect(mocks.startWorkTurn).not.toHaveBeenCalled()
    expect(mocks.createCommunityMessage).not.toHaveBeenCalled()
    expect(mocks.dispatchWorkCommand).not.toHaveBeenCalled()

    // 2. Busy thread with a new clientNonce -> 409 BEFORE inserting any user message
    mocks.getWorkThreadForOwner.mockResolvedValueOnce({ ...sampleThread, status: "running", activeTurnId: "t-busy" })
    mocks.getCommunityMessageReplay.mockResolvedValueOnce(null)
    const busyRes = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "while busy", clientNonce: "n-new" }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(busyRes.status).toBe(409)
    expect(mocks.createCommunityMessage).not.toHaveBeenCalled()

    // 3. Invalid message/attachment -> rolls back turn claim to exact pre-claim state
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread)
    mocks.startWorkTurn.mockResolvedValueOnce({
      thread: { ...sampleThread, status: "running", activeTurnId: "t-bad" },
      previous: {
        status: "idle",
        lastError: null,
        runtime: sampleThread.runtime,
        model: sampleThread.model,
        effort: sampleThread.effort,
        externalSessionId: sampleThread.externalSessionId,
      },
    })
    mocks.createCommunityMessage.mockResolvedValueOnce({ ok: false, status: 400, error: "invalid attachment" })
    mocks.failWorkTurn.mockResolvedValueOnce(sampleThread)
    const badMsgRes = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "bad", attachments: ["att-missing"] }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(badMsgRes.status).toBe(400)
    expect(mocks.failWorkTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: "idle", error: null }),
    )

    // 4. Fresh send -> machine disconnected mid-dispatch -> failWorkTurn rollback to failed
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread)
    mocks.startWorkTurn.mockResolvedValueOnce({
      thread: { ...sampleThread, status: "running", activeTurnId: "t-2" },
      previous: {
        status: "idle",
        lastError: null,
        runtime: sampleThread.runtime,
        model: sampleThread.model,
        effort: sampleThread.effort,
        externalSessionId: sampleThread.externalSessionId,
      },
    })
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: true,
      row: { id: "m2", seq: 2, channelId: "wt-1", content: "run tests", createdAt: "2026-01-01T00:00:00.000Z" },
      attachments: [],
    })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 0, unsupported: 0 } })
    mocks.failWorkTurn.mockResolvedValueOnce({ ...sampleThread, status: "failed", activeTurnId: null })
    const offlineRes = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "run tests" }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(offlineRes.status).toBe(409)
    expect(mocks.failWorkTurn).toHaveBeenCalledTimes(2)
  })

  it("handles stop, live snapshot, and delete with session close", async () => {
    mocks.getWorkThreadForOwner.mockResolvedValue({ ...sampleThread, status: "running", activeTurnId: "turn-9" })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 1, unsupported: 0 } })
    const stopRes = await stopTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/stop", { method: "POST" }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(stopRes.status).toBe(200)
    expect(mocks.dispatchWorkCommand).toHaveBeenCalledWith(expect.anything(), "mach-1", {
      type: "work:stop",
      channelId: "wt-1",
      turnId: "turn-9",
    })

    mocks.fetchLiveWorkTurn.mockResolvedValueOnce({
      channelId: "wt-1",
      turnId: "turn-9",
      runtime: "claude",
      streamSeq: 2,
      blocks: [{ kind: "text", text: "streaming" }],
      startedAt: "2026-01-01T00:00:00.000Z",
    })
    const liveRes = await getLive(
      new NextRequest("https://alook.test/api/work/threads/wt-1/live"),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(liveRes.status).toBe(200)
    expect(await liveRes.json()).toMatchObject({
      thread: { externalSessionId: null },
      live: { turnId: "turn-9", streamSeq: 2 },
    })

    mocks.deleteChannelWithMedia.mockResolvedValueOnce({ deleted: true, readStateRevisions: [] })
    const delRes = await deleteThread(
      new NextRequest("https://alook.test/api/work/threads/wt-1", { method: "DELETE" }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(delRes.status).toBe(204)
    expect(mocks.scheduleWorkSessionClose).toHaveBeenCalledWith(expect.anything(), "mach-1", "wt-1")
  })

  it("handles mid-turn steer, queue enqueue/dequeue, waiting_input respond, and archive session close", async () => {
    const busyThread = { ...sampleThread, status: "running" as const, activeTurnId: "turn-live", queuedPrompts: [] }
    mocks.getWorkThreadForOwner.mockResolvedValue(busyThread)
    mocks.getMachineByIdForUser.mockResolvedValue({ id: "mach-1", status: "online" })

    // 1. Mid-turn steer dispatches work:steer without 409
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: true,
      row: { id: "m-steer", seq: 5, channelId: "wt-1", content: "focus on tests", createdAt: "2026-01-01T00:00:00.000Z" },
      attachments: [],
    })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 1, unsupported: 0 } })
    const steerRes = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "focus on tests", mode: "steer" }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(steerRes.status).toBe(201)
    expect(mocks.dispatchWorkCommand).toHaveBeenCalledWith(expect.anything(), "mach-1", expect.objectContaining({
      type: "work:steer",
      turnId: "turn-live",
      prompt: "focus on tests",
    }))

    // 2. Mid-turn queue enqueues without claiming or dispatching
    mocks.enqueueWorkPrompt.mockResolvedValueOnce({
      ok: true,
      thread: { ...busyThread, queuedPrompts: [{ id: "q-1", content: "follow up", createdAt: "2026-01-01T00:00:01.000Z" }] },
    })
    const queueRes = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "follow up", mode: "queue" }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(queueRes.status).toBe(201)
    expect(mocks.enqueueWorkPrompt).toHaveBeenCalledTimes(1)

    // 3. Dequeue removes item and broadcasts update
    mocks.dequeueWorkPrompt.mockResolvedValueOnce(busyThread)
    const dequeueRes = await deleteQueueItem(
      new NextRequest("https://alook.test/api/work/threads/wt-1/queue/q-1", { method: "DELETE" }),
      { params: Promise.resolve({ id: "wt-1", queueId: "q-1" }) },
    )
    expect(dequeueRes.status).toBe(200)

    // 4. Waiting input respond dispatches work:respond
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 1, unsupported: 0 } })
    const respondRes = await respondInput(
      new NextRequest("https://alook.test/api/work/threads/wt-1/respond", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ requestId: "req-1", turnId: "turn-live", optionId: "allow", approved: true }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(respondRes.status).toBe(200)
    expect(mocks.dispatchWorkCommand).toHaveBeenCalledWith(expect.anything(), "mach-1", {
      type: "work:respond",
      channelId: "wt-1",
      turnId: "turn-live",
      requestId: "req-1",
      optionId: "allow",
      approved: true,
    })

    // 5. Archiving closes live daemon session while preserving history
    mocks.updateWorkThreadMeta.mockResolvedValueOnce({
      ok: true,
      thread: { ...sampleThread, externalSessionId: "ext-sess-1", archivedAt: "2026-01-01T00:00:05.000Z" },
      runtimeChanged: false,
      previousActiveTurnId: null,
    })
    const archiveRes = await patchThread(
      new NextRequest("https://alook.test/api/work/threads/wt-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ archived: true }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(archiveRes.status).toBe(200)
    expect(await archiveRes.json()).toMatchObject({ thread: { externalSessionId: "ext-sess-1" } })
    expect(mocks.scheduleWorkSessionClose).toHaveBeenCalledWith(expect.anything(), "mach-1", "wt-1")
  })

  it("supports verified localDispatched sync on /send (send & steer) and /respond while enforcing X-Alook-Local-Machine-Id", async () => {
    mocks.getWorkThreadForOwner.mockResolvedValue(sampleThread)
    mocks.getMachineByIdForUser.mockResolvedValue({ id: "mach-1", status: "online" })

    // 1. Verified localDispatched send uses client turnId, persists message, and skips DO work:send dispatch.
    mocks.startWorkTurn.mockResolvedValueOnce({
      thread: { ...sampleThread, status: "running", activeTurnId: "turn_local_1234" },
      previous: {
        status: "idle",
        lastError: null,
        runtime: sampleThread.runtime,
        model: sampleThread.model,
        effort: sampleThread.effort,
        externalSessionId: sampleThread.externalSessionId,
      },
    })
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: true,
      row: { id: "m-local-1", seq: 1, channelId: "wt-1", content: "hello locally", createdAt: "2026-01-01T00:00:00.000Z" },
      attachments: [],
    })
    const localSendRes = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [WORK_LOCAL_MACHINE_HEADER]: "mach-1",
        },
        body: JSON.stringify({
          content: "hello locally",
          turnId: "turn_local_1234",
          localDispatched: true,
        }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(localSendRes.status).toBe(201)
    expect(await localSendRes.json()).toMatchObject({
      turnId: "turn_local_1234",
      localDispatched: true,
    })
    expect(mocks.startWorkTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ turnId: "turn_local_1234" }),
    )
    expect(mocks.dispatchWorkCommand).toHaveBeenCalledWith(
      expect.anything(),
      "mach-1",
      expect.objectContaining({
        type: "work:send",
        channelId: "wt-1",
        turnId: "turn_local_1234",
        skipDaemonForward: true,
      }),
    )
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith("owner-1", expect.objectContaining({
      type: "community:work_thread.updated",
      channelId: "wt-1",
    }))

    // 2. Spoofed/mismatched X-Alook-Local-Machine-Id STILL dispatches work:send to DO.
    mocks.startWorkTurn.mockResolvedValueOnce({
      thread: { ...sampleThread, status: "running", activeTurnId: "turn_spoof_5678" },
      previous: {
        status: "idle",
        lastError: null,
        runtime: sampleThread.runtime,
        model: sampleThread.model,
        effort: sampleThread.effort,
        externalSessionId: sampleThread.externalSessionId,
      },
    })
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: true,
      row: { id: "m-spoof-1", seq: 2, channelId: "wt-1", content: "spoof attempt", createdAt: "2026-01-01T00:00:01.000Z" },
      attachments: [],
    })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 1, unsupported: 0 } })
    const spoofSendRes = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [WORK_LOCAL_MACHINE_HEADER]: "mach-wrong",
        },
        body: JSON.stringify({
          content: "spoof attempt",
          turnId: "turn_spoof_5678",
          localDispatched: true,
        }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(spoofSendRes.status).toBe(201)
    expect(await spoofSendRes.json()).toMatchObject({
      turnId: "turn_spoof_5678",
      localDispatched: false,
    })
    expect(mocks.dispatchWorkCommand).toHaveBeenCalledWith(
      expect.anything(),
      "mach-1",
      expect.objectContaining({ type: "work:send", turnId: "turn_spoof_5678" }),
    )

    // 3. Verified localDispatched steer persists message and skips DO work:steer dispatch.
    mocks.dispatchWorkCommand.mockClear()
    const busyThread = { ...sampleThread, status: "running" as const, activeTurnId: "turn_local_1234" }
    mocks.getWorkThreadForOwner.mockResolvedValue(busyThread)
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: true,
      row: { id: "m-steer-local", seq: 3, channelId: "wt-1", content: "steer locally", createdAt: "2026-01-01T00:00:02.000Z" },
      attachments: [],
    })
    const localSteerRes = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [WORK_LOCAL_MACHINE_HEADER]: "mach-1",
        },
        body: JSON.stringify({
          content: "steer locally",
          mode: "steer",
          steerId: "steer_local_9999",
          localDispatched: true,
        }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(localSteerRes.status).toBe(201)
    expect(await localSteerRes.json()).toMatchObject({
      mode: "steer",
      steerId: "steer_local_9999",
      localDispatched: true,
    })
    expect(mocks.dispatchWorkCommand).not.toHaveBeenCalled()

    // 4. Verified localDispatched respond transitions waiting_input -> running, sets skipDaemonForward: true, and broadcasts update.
    mocks.broadcastToUserSafe.mockClear()
    const waitingThread = { ...sampleThread, status: "waiting_input" as const, activeTurnId: "turn_local_1234" }
    mocks.getWorkThreadForOwner.mockResolvedValue(waitingThread)
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce({ ...waitingThread, status: "running" as const })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 0, unsupported: 0 } })
    const localRespondRes = await respondInput(
      new NextRequest("https://alook.test/api/work/threads/wt-1/respond", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [WORK_LOCAL_MACHINE_HEADER]: "mach-1",
        },
        body: JSON.stringify({
          requestId: "req-local-1",
          turnId: "turn_local_1234",
          optionId: "allow",
          approved: true,
          localDispatched: true,
        }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(localRespondRes.status).toBe(200)
    expect(await localRespondRes.json()).toEqual({ ok: true, localDispatched: true })
    expect(mocks.setWorkThreadWaitingInput).toHaveBeenCalledWith(expect.anything(), {
      channelId: "wt-1",
      machineId: "mach-1",
      turnId: "turn_local_1234",
      waiting: false,
    })
    expect(mocks.dispatchWorkCommand).toHaveBeenCalledWith(expect.anything(), "mach-1", {
      type: "work:respond",
      channelId: "wt-1",
      turnId: "turn_local_1234",
      requestId: "req-local-1",
      optionId: "allow",
      approved: true,
      skipDaemonForward: true,
    })
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith("owner-1", expect.objectContaining({
      type: "community:work_thread.updated",
      channelId: "wt-1",
      thread: expect.objectContaining({ status: "running", pendingInput: null, sessionPhase: "running" }),
    }))
  })

  it("enforces P1-1/P1-2/P1-3/P1-4/P1-6 route invariants: steer !isBusy, queue not_busy fallthrough, localDispatched ordering & replay, PATCH runtime/archive guards, and respond 409", async () => {
    mocks.getMachineByIdForUser.mockResolvedValue({ id: "mach-1", status: "online" })

    // P1-1a: mode === "steer" with localDispatched: true when !isBusy persists user message without startWorkTurn or dispatchWorkCommand
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread)
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: true,
      row: { id: "m-steer-late", seq: 10, channelId: "wt-1", content: "late steer", createdAt: "2026-01-01T00:00:10.000Z" },
      attachments: [],
    })
    const lateLocalSteer = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [WORK_LOCAL_MACHINE_HEADER]: "mach-1",
        },
        body: JSON.stringify({
          content: "late steer",
          mode: "steer",
          steerId: "steer_late_1234",
          clientNonce: "cn-steer-1",
          localDispatched: true,
        }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(lateLocalSteer.status).toBe(201)
    expect(await lateLocalSteer.json()).toMatchObject({ mode: "steer", localDispatched: true })
    expect(mocks.startWorkTurn).not.toHaveBeenCalled()
    expect(mocks.dispatchWorkCommand).not.toHaveBeenCalled()

    // P1-1b: mode === "steer" when !isBusy and NOT verified local dispatch returns 409 without startWorkTurn
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread)
    const cloudLateSteer = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "steer idle", mode: "steer" }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(cloudLateSteer.status).toBe(409)
    expect(mocks.startWorkTurn).not.toHaveBeenCalled()

    // P1-2: mode === "queue" falls through to start turn when enqueueWorkPrompt returns not_busy
    const busyThread = { ...sampleThread, status: "running" as const, activeTurnId: "turn_old_1234" }
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(busyThread).mockResolvedValueOnce(sampleThread)
    mocks.enqueueWorkPrompt.mockResolvedValueOnce({ ok: false, reason: "not_busy" })
    mocks.startWorkTurn.mockResolvedValueOnce({
      thread: { ...sampleThread, status: "running", activeTurnId: "turn_fallthrough" },
      previous: {
        status: "idle",
        lastError: null,
        runtime: sampleThread.runtime,
        model: sampleThread.model,
        effort: sampleThread.effort,
        externalSessionId: null,
      },
    })
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: true,
      row: { id: "m-q-fall", seq: 11, channelId: "wt-1", content: "follow up now", createdAt: "2026-01-01T00:00:11.000Z" },
      attachments: [],
    })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 1, unsupported: 0 } })
    const queueFallthroughRes = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "follow up now", mode: "queue" }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(queueFallthroughRes.status).toBe(201)
    expect(mocks.startWorkTurn).toHaveBeenCalledTimes(1)
    expect(mocks.dispatchWorkCommand).toHaveBeenCalledWith(
      expect.anything(),
      "mach-1",
      expect.objectContaining({ type: "work:send", prompt: "follow up now" }),
    )

    // P1-3a: localDispatched: true without turnId in send mode -> 400
    const missingTurnIdRes = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [WORK_LOCAL_MACHINE_HEADER]: "mach-1",
        },
        body: JSON.stringify({ content: "missing turn id", localDispatched: true }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(missingTurnIdRes.status).toBe(400)

    // P1-3b: verified localDispatched persists user message BEFORE startWorkTurn with default srv:work-local-user:${turnId},
    // and returns idempotent 200 without broadcasting stale running if startWorkTurn is blocked by already-completed turnId
    mocks.startWorkTurn.mockClear()
    mocks.createCommunityMessage.mockClear()
    mocks.broadcastToUserSafe.mockClear()
    const callOrder: string[] = []
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread).mockResolvedValueOnce(sampleThread)
    mocks.getCommunityMessageReplay
      .mockResolvedValueOnce(null) // preflight user nonce
      .mockResolvedValueOnce(null) // preflight priorTurnReplay
      .mockResolvedValueOnce({
        ok: true,
        deduped: true,
        row: { id: "m-asst-done", seq: 13, channelId: "wt-1", createdAt: "2026-01-01T00:00:13.000Z" },
        attachments: [],
      }) // post-claim completedTurn check
    mocks.createCommunityMessage.mockImplementationOnce(async () => {
      callOrder.push("createCommunityMessage")
      return {
        ok: true,
        row: { id: "m-local-u", seq: 12, channelId: "wt-1", content: "fast local turn", createdAt: "2026-01-01T00:00:12.000Z" },
        attachments: [],
      }
    })
    mocks.startWorkTurn.mockImplementationOnce(async () => {
      callOrder.push("startWorkTurn")
      return null
    })
    const raceLocalRes = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [WORK_LOCAL_MACHINE_HEADER]: "mach-1",
        },
        body: JSON.stringify({
          content: "fast local turn",
          turnId: "turn_fast_9876",
          localDispatched: true,
        }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(raceLocalRes.status).toBe(200)
    expect(await raceLocalRes.json()).toMatchObject({
      turnId: "turn_fast_9876",
      deduped: true,
      localDispatched: true,
    })
    expect(callOrder).toEqual(["createCommunityMessage", "startWorkTurn"])
    expect(mocks.createCommunityMessage).toHaveBeenCalledWith(
      expect.objectContaining({ clientNonce: "srv:work-local-user:turn_fast_9876" }),
    )
    expect(mocks.broadcastToUserSafe).not.toHaveBeenCalled()

    // P1-4a: PATCH runtime while active -> 409
    mocks.scheduleWorkSessionClose.mockClear()
    mocks.broadcastToUserSafe.mockClear()
    mocks.updateWorkThreadMeta.mockResolvedValueOnce({ ok: false, reason: "turn_active" })
    const activeRuntimeRes = await patchThread(
      new NextRequest("https://alook.test/api/work/threads/wt-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runtime: "codex-app" }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(activeRuntimeRes.status).toBe(409)
    expect(mocks.scheduleWorkSessionClose).not.toHaveBeenCalled()
    expect(mocks.broadcastToUserSafe).not.toHaveBeenCalled()

    // P1-4b: PATCH runtime while idle -> schedules work:session_close
    mocks.updateWorkThreadMeta.mockResolvedValueOnce({
      ok: true,
      thread: { ...sampleThread, runtime: "codex-app", externalSessionId: null },
      runtimeChanged: true,
      previousActiveTurnId: null,
    })
    const idleRuntimeRes = await patchThread(
      new NextRequest("https://alook.test/api/work/threads/wt-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runtime: "codex-app" }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(idleRuntimeRes.status).toBe(200)
    expect(mocks.scheduleWorkSessionClose).toHaveBeenCalledWith(expect.anything(), "mach-1", "wt-1")

    // P1-4c: PATCH archived: true while active and machine offline (sent === 0) -> calls failWorkTurn before broadcast
    mocks.failWorkTurn.mockClear()
    mocks.broadcastToUserSafe.mockClear()
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 0, unsupported: 0 } })
    const archivedRunning = {
      ...sampleThread,
      status: "running" as const,
      activeTurnId: "turn_arch_active",
      archivedAt: "2026-01-01T00:01:00.000Z",
    }
    const archivedFailed = {
      ...archivedRunning,
      status: "failed" as const,
      activeTurnId: null,
      lastError: "Thread archived while machine was offline",
    }
    mocks.updateWorkThreadMeta.mockResolvedValueOnce({
      ok: true,
      thread: archivedRunning,
      runtimeChanged: false,
      previousActiveTurnId: "turn_arch_active",
    })
    mocks.failWorkTurn.mockResolvedValueOnce(archivedFailed)
    const archiveOfflineRes = await patchThread(
      new NextRequest("https://alook.test/api/work/threads/wt-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ archived: true }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(archiveOfflineRes.status).toBe(200)
    expect(mocks.failWorkTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ channelId: "wt-1", turnId: "turn_arch_active" }),
    )
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      "owner-1",
      expect.objectContaining({
        type: "community:work_thread.updated",
        thread: expect.objectContaining({ status: "failed", activeTurnId: null }),
      }),
    )

    // P1-6: POST /respond (localDispatched: true) returns 409 and never broadcasts when setWorkThreadWaitingInput returns null
    mocks.dispatchWorkCommand.mockClear()
    mocks.broadcastToUserSafe.mockClear()
    const waitingThread = { ...sampleThread, status: "waiting_input" as const, activeTurnId: "turn_wait_gone" }
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(waitingThread)
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce(null)
    const staleRespondRes = await respondInput(
      new NextRequest("https://alook.test/api/work/threads/wt-1/respond", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [WORK_LOCAL_MACHINE_HEADER]: "mach-1",
        },
        body: JSON.stringify({
          requestId: "req-gone",
          turnId: "turn_wait_gone",
          approved: true,
          localDispatched: true,
        }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(staleRespondRes.status).toBe(409)
    expect(mocks.dispatchWorkCommand).not.toHaveBeenCalled()
    expect(mocks.broadcastToUserSafe).not.toHaveBeenCalled()
  })

  it("GET /api/work/usage clamps days to 1..30 and returns pre-aggregated daily usage", async () => {
    const sampleUsage = {
      days: [
        {
          day: "2026-12-13",
          metrics: { input: 1_200, output: 300, cache: 100, activeMs: 5_000 },
          breakdowns: [
            { backendId: "claude", model: "claude-sonnet-4-6", metrics: { input: 1_200, output: 300, cache: 100, activeMs: 5_000 } },
          ],
        },
      ],
      totals: { input: 1_200, output: 300, cache: 100, activeMs: 5_000 },
      breakdowns: [
        { backendId: "claude", model: "claude-sonnet-4-6", metrics: { input: 1_200, output: 300, cache: 100, activeMs: 5_000 } },
      ],
      windowDays: 30,
    }
    mocks.getWorkThreadDailyUsage.mockResolvedValue(sampleUsage)

    const defaultRes = await getWorkUsage(new NextRequest("https://alook.test/api/work/usage"))
    expect(defaultRes.status).toBe(200)
    expect(await defaultRes.json()).toEqual(sampleUsage)
    expect(mocks.getWorkThreadDailyUsage).toHaveBeenLastCalledWith(expect.anything(), "owner-1", { days: 30 })

    await getWorkUsage(new NextRequest("https://alook.test/api/work/usage?days=7"))
    expect(mocks.getWorkThreadDailyUsage).toHaveBeenLastCalledWith(expect.anything(), "owner-1", { days: 7 })

    await getWorkUsage(new NextRequest("https://alook.test/api/work/usage?days=0"))
    expect(mocks.getWorkThreadDailyUsage).toHaveBeenLastCalledWith(expect.anything(), "owner-1", { days: 1 })

    await getWorkUsage(new NextRequest("https://alook.test/api/work/usage?days=-5"))
    expect(mocks.getWorkThreadDailyUsage).toHaveBeenLastCalledWith(expect.anything(), "owner-1", { days: 1 })

    await getWorkUsage(new NextRequest("https://alook.test/api/work/usage?days=999"))
    expect(mocks.getWorkThreadDailyUsage).toHaveBeenLastCalledWith(expect.anything(), "owner-1", { days: 30 })

    await getWorkUsage(new NextRequest("https://alook.test/api/work/usage?days=abc"))
    expect(mocks.getWorkThreadDailyUsage).toHaveBeenLastCalledWith(expect.anything(), "owner-1", { days: 30 })
  })

  it("locks runtime after a thread has started on POST /send & PATCH /threads/[id] while allowing same-agent model/effort and routes POST /projects/list-dirs", async () => {
    const startedThread = {
      ...sampleThread,
      externalSessionId: "ext-started-1",
      lastMessageAt: "2026-01-01T00:05:00.000Z",
    }
    mocks.getWorkThreadForOwner.mockResolvedValue(startedThread)
    mocks.getMachineByIdForUser.mockResolvedValue({ id: "mach-1", status: "online" })

    // 1. POST /send attempting to change runtime on a started thread -> 400
    const sendReject = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "switch agent", runtime: "codex-app" }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(sendReject.status).toBe(400)
    expect(await sendReject.json()).toEqual({ error: "Cannot change agent after a thread has started" })
    expect(mocks.startWorkTurn).not.toHaveBeenCalled()

    // 2. Same-agent model/effort change on POST /send remains allowed
    mocks.startWorkTurn.mockResolvedValueOnce({
      thread: { ...startedThread, status: "running", activeTurnId: "t-same-agent", model: "claude-opus-4-6", effort: "high" },
      previous: {
        status: "idle",
        lastError: null,
        runtime: startedThread.runtime,
        model: startedThread.model,
        effort: startedThread.effort,
        externalSessionId: startedThread.externalSessionId,
      },
    })
    mocks.createCommunityMessage.mockResolvedValueOnce({
      ok: true,
      row: { id: "m-same", seq: 3, channelId: "wt-1", content: "same agent", createdAt: "2026-01-01T00:06:00.000Z" },
      attachments: [],
    })
    mocks.dispatchWorkCommand.mockResolvedValueOnce({ ok: true, data: { sent: 1, unsupported: 0 } })
    const sendAllowed = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "same agent", runtime: "claude", model: "claude-opus-4-6", effort: "high" }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(sendAllowed.status).toBe(201)

    // 3. PATCH /threads/[id] returning reason: "thread_started" -> 400
    mocks.updateWorkThreadMeta.mockResolvedValueOnce({ ok: false, reason: "thread_started" })
    const patchReject = await patchThread(
      new NextRequest("https://alook.test/api/work/threads/wt-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runtime: "codex-app" }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(patchReject.status).toBe(400)
    expect(await patchReject.json()).toEqual({ error: "Cannot change agent after a thread has started" })

    // 4. POST /api/work/projects/list-dirs dispatches work:list_dirs and returns entries
    mocks.dispatchWorkCommand.mockResolvedValueOnce({
      ok: true,
      data: { ok: true, baseDir: "~", entries: [{ name: "Desktop", path: "~/Desktop", isGitRepo: false }] },
    })
    const dirsRes = await listDirs(
      new NextRequest("https://alook.test/api/work/projects/list-dirs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ machineId: "mach-1", prefix: "～/Des" }),
      }),
      { params: Promise.resolve({}) },
    )
    expect(dirsRes.status).toBe(200)
    expect(await dirsRes.json()).toEqual({
      ok: true,
      baseDir: "~",
      entries: [{ name: "Desktop", path: "~/Desktop", isGitRepo: false }],
    })
    expect(mocks.dispatchWorkCommand).toHaveBeenLastCalledWith(
      expect.anything(),
      "mach-1",
      expect.objectContaining({ type: "work:list_dirs", prefix: "～/Des" }),
    )

    // 5. Racing startWorkTurn atomic rejection ({ rejected: "thread_started" }) returns HTTP 400.
    mocks.getWorkThreadForOwner.mockResolvedValueOnce({
      ...sampleThread,
      externalSessionId: null,
      lastMessageAt: null,
    })
    mocks.startWorkTurn.mockResolvedValueOnce({ rejected: "thread_started" })
    const raceReject = await sendTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "race switch agent", runtime: "codex-app" }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(raceReject.status).toBe(400)
    expect(await raceReject.json()).toEqual({ error: "Cannot change agent after a thread has started" })
  })

  it("emits non-passive community:unread.bump on archive, delete, local respond, and offline waiting_input stop", async () => {
    // 1. PATCH title only -> no UNREAD_BUMP
    mocks.broadcastToUserSafe.mockClear()
    mocks.updateWorkThreadMeta.mockResolvedValueOnce({
      ok: true,
      thread: { ...sampleThread, title: "Title change" },
      runtimeChanged: false,
    })
    const titleRes = await patchThread(
      new NextRequest("https://alook.test/api/work/threads/wt-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Title change" }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(titleRes.status).toBe(200)
    expect(mocks.broadcastToUserSafe).not.toHaveBeenCalledWith(
      "owner-1",
      expect.objectContaining({ type: "community:unread.bump" }),
    )

    // 2. PATCH archived: true -> non-passive UNREAD_BUMP
    mocks.broadcastToUserSafe.mockClear()
    mocks.updateWorkThreadMeta.mockResolvedValueOnce({
      ok: true,
      thread: { ...sampleThread, archivedAt: "2026-01-01T00:00:00.000Z" },
      runtimeChanged: false,
    })
    const archiveRes = await patchThread(
      new NextRequest("https://alook.test/api/work/threads/wt-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ archived: true }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(archiveRes.status).toBe(200)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      "owner-1",
      { type: "community:unread.bump", userId: "owner-1", channelId: "wt-1" },
    )

    // 3. DELETE -> non-passive UNREAD_BUMP
    mocks.broadcastToUserSafe.mockClear()
    mocks.getWorkThreadForOwner.mockResolvedValueOnce(sampleThread)
    mocks.deleteChannelWithMedia.mockResolvedValueOnce({ deleted: true, readStateRevisions: [] })
    const delRes = await deleteThread(
      new NextRequest("https://alook.test/api/work/threads/wt-1", { method: "DELETE" }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(delRes.status).toBe(204)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      "owner-1",
      { type: "community:unread.bump", userId: "owner-1", channelId: "wt-1" },
    )

    // 4. POST /respond localDispatched -> non-passive UNREAD_BUMP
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
    const localResp = await respondInput(
      new NextRequest("https://alook.test/api/work/threads/wt-1/respond", {
        method: "POST",
        headers: { "content-type": "application/json", [WORK_LOCAL_MACHINE_HEADER]: "mach-1" },
        body: JSON.stringify({ requestId: "req-1", turnId: "turn-w1", decision: "allow", localDispatched: true }),
      }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(localResp.status).toBe(200)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      "owner-1",
      { type: "community:unread.bump", userId: "owner-1", channelId: "wt-1" },
    )

    // 5. POST /stop offline waiting_input -> non-passive UNREAD_BUMP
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
    const stopResp = await stopTurn(
      new NextRequest("https://alook.test/api/work/threads/wt-1/stop", { method: "POST" }),
      { params: Promise.resolve({ id: "wt-1" }) },
    )
    expect(stopResp.status).toBe(200)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      "owner-1",
      { type: "community:unread.bump", userId: "owner-1", channelId: "wt-1" },
    )
  })
})
