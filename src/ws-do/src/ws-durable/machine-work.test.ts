import { beforeEach, describe, expect, it, vi } from "vitest"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"
import {
  clearWorkStateOnMachineOffline,
  createWorkMachineState,
  handleMachineWorkFetch,
  handleWorkUplinkFrame,
} from "./machine-work"

const mocks = vi.hoisted(() => ({
  recordWorkSession: vi.fn(),
  completeWorkTurn: vi.fn(),
  setWorkThreadWaitingInput: vi.fn(),
  reconcileMachineWorkThreads: vi.fn(),
  popAndStartQueuedWorkTurn: vi.fn(),
  interruptRunningWorkThreadsForMachine: vi.fn(),
  getWorkThreadForOwner: vi.fn(),
  notify: vi.fn(),
}))

vi.mock("@alook/shared", async (original) => {
  const mod = await original<typeof import("@alook/shared")>()
  return {
    ...mod,
    createDb: () => ({}),
    queries: {
      ...mod.queries,
      communityWorkThread: {
        ...mod.queries.communityWorkThread,
        recordWorkSession: mocks.recordWorkSession,
        completeWorkTurn: mocks.completeWorkTurn,
        setWorkThreadWaitingInput: mocks.setWorkThreadWaitingInput,
        reconcileMachineWorkThreads: mocks.reconcileMachineWorkThreads,
        popAndStartQueuedWorkTurn: mocks.popAndStartQueuedWorkTurn,
        interruptRunningWorkThreadsForMachine: mocks.interruptRunningWorkThreadsForMachine,
        getWorkThreadForOwner: mocks.getWorkThreadForOwner,
      },
    },
  }
})

vi.mock("./presence-typing", () => ({ notifyUserDO: mocks.notify }))

const identity: CommunityMachineIdentity = {
  userId: "owner-1",
  machineId: "mach-1",
  credentialHash: "hash-1",
}

function makeContext(): WsDurableContext {
  return {
    env: { DB: {} },
    log: { warn: vi.fn() },
    workState: createWorkMachineState(),
  } as unknown as WsDurableContext
}

describe("machine-work DO streaming and lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("streams patches in DO memory with zero D1 calls, dedupes seqs, and serves /work/live", async () => {
    const ctx = makeContext()
    const sendReq = new Request("http://internal/work/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "work:send",
        channelId: "wt-1",
        turnId: "turn-1",
        cwd: "/repo",
        runtime: "claude",
        model: "claude-sonnet-4-6",
        effort: "medium",
        externalSessionId: null,
        prompt: "hi",
      }),
    })
    const res = await handleMachineWorkFetch(ctx, sendReq, new URL(sendReq.url), () => ({ sent: 1, unsupported: 0 }))
    expect(await res?.json()).toEqual({ sent: 1, unsupported: 0 })

    expect(await handleWorkUplinkFrame(ctx, {
      type: "work:stream",
      channelId: "wt-1",
      turnId: "turn-1",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Hello " },
    }, identity)).toBe(true)

    // Duplicate seq=0 is ignored.
    expect(await handleWorkUplinkFrame(ctx, {
      type: "work:stream",
      channelId: "wt-1",
      turnId: "turn-1",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "DUPLICATE" },
    }, identity)).toBe(true)

    expect(await handleWorkUplinkFrame(ctx, {
      type: "work:stream",
      channelId: "wt-1",
      turnId: "turn-1",
      streamSeq: 1,
      patch: { op: "text_delta", blockIndex: 0, text: "world" },
    }, identity)).toBe(true)

    expect(mocks.notify).toHaveBeenCalledTimes(2)
    expect(mocks.recordWorkSession).not.toHaveBeenCalled()
    expect(mocks.completeWorkTurn).not.toHaveBeenCalled()

    const liveReq = new Request("http://internal/work/live?channelId=wt-1")
    const liveRes = await handleMachineWorkFetch(ctx, liveReq, new URL(liveReq.url), () => ({ sent: 0, unsupported: 0 }))
    const liveJson = await liveRes?.json() as { live: { blocks: unknown[]; streamSeq: number } }
    expect(liveJson.live.streamSeq).toBe(1)
    expect(liveJson.live.blocks).toEqual([{ kind: "text", text: "Hello world" }])
  })

  it("awaits work:check_cwd_result and commits finalized turns with message.create + work_thread.updated", async () => {
    const ctx = makeContext()
    const cwdReq = new Request("http://internal/work/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "work:check_cwd", requestId: "req-1", cwd: "/repo" }),
    })
    const cwdPromise = handleMachineWorkFetch(ctx, cwdReq, new URL(cwdReq.url), () => {
      queueMicrotask(() => {
        void handleWorkUplinkFrame(ctx, {
          type: "work:check_cwd_result",
          requestId: "req-1",
          ok: true,
          exists: true,
          isGitRepo: true,
          gitBranch: "main",
        }, identity)
      })
      return { sent: 1, unsupported: 0 }
    })
    const cwdRes = await cwdPromise
    expect(await cwdRes?.json()).toEqual({ ok: true, exists: true, isGitRepo: true, gitBranch: "main" })

    const threadRecord = {
      channelId: "wt-1",
      ownerUserId: "owner-1",
      title: "Fix",
      projectId: null,
      machineId: "mach-1",
      cwd: "/repo",
      gitBranch: "main",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "medium",
      externalSessionId: "sess-1",
      status: "idle" as const,
      activeTurnId: null,
      lastError: null,
      lastMessageAt: "2026-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: threadRecord,
      message: {
        id: "msg-1",
        channelId: "wt-1",
        seq: 2,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:00.000Z",
        content: "Done",
        embeds: JSON.stringify([{ kind: "work_turn", turnId: "turn-1", runtime: "claude", status: "completed", blocks: [{ kind: "text", text: "Done" }] }]),
        authorProfile: {
          resourceProfile: {
            id: "owner-1",
            name: "Owner",
            discriminator: "0001",
            avatar: null,
            avatarVersion: 0,
          },
        },
      },
    })

    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-1",
      turnId: "turn-1",
      status: "completed",
      finalText: "Done",
      blocks: [{ kind: "text", text: "Done" }],
    }, identity)

    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:message.create",
      channelId: "wt-1",
    }))
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:work_thread.updated",
      channelId: "wt-1",
    }))
  })

  it("preserves D1 running state on transient offline blip and reconciles on work:reconcile", async () => {
    const ctx = makeContext()
    ctx.workState!.liveTurns.set("wt-1", {
      channelId: "wt-1",
      turnId: "turn-1",
      runtime: "claude",
      streamSeq: 0,
      blocks: [],
      startedAt: "2026-01-01T00:00:00.000Z",
    })

    await clearWorkStateOnMachineOffline(ctx, identity)
    expect(ctx.workState!.liveTurns.size).toBe(0)
    expect(mocks.interruptRunningWorkThreadsForMachine).not.toHaveBeenCalled()

    const baseThread = {
      ownerUserId: "owner-1",
      title: "Fix",
      projectId: null,
      machineId: "mach-1",
      cwd: "/repo",
      gitBranch: "main",
      runtime: "claude",
      model: null,
      effort: null,
      externalSessionId: null,
      pinnedAt: null,
      archivedAt: null,
      queuedPrompts: [],
      lastUsage: null,
      lastMessageAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }
    mocks.reconcileMachineWorkThreads.mockResolvedValueOnce({
      reconciledActive: [{ ...baseThread, channelId: "wt-1", status: "running", activeTurnId: "turn-1", lastError: null }],
      reconciledFailed: [{ ...baseThread, channelId: "wt-dead", status: "failed", activeTurnId: null, lastError: "Session interrupted before completion" }],
    })

    await handleWorkUplinkFrame(ctx, {
      type: "work:reconcile",
      activeTurns: [{
        channelId: "wt-1",
        turnId: "turn-1",
        runtime: "claude",
        streamSeq: 4,
        blocks: [{ kind: "text", text: "still running" }],
        startedAt: "2026-01-01T00:00:00.000Z",
        sessionPhase: "running",
      }],
    }, identity)

    expect(ctx.workState!.liveTurns.get("wt-1")?.streamSeq).toBe(4)
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:work_thread.updated",
      channelId: "wt-1",
    }))
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:work_thread.updated",
      channelId: "wt-dead",
    }))
  })

  it("handles work:waiting_input transitions and auto-drains queued follow-up on turn completion", async () => {
    const ctx = makeContext()
    ctx.workState!.liveTurns.set("wt-1", {
      channelId: "wt-1",
      turnId: "turn-1",
      runtime: "claude",
      streamSeq: 1,
      blocks: [],
      startedAt: "2026-01-01T00:00:00.000Z",
    })
    const pendingInput = {
      requestId: "req-1",
      turnId: "turn-1",
      kind: "approval" as const,
      title: "Approve Bash command",
      toolName: "Bash",
      target: "pnpm test",
      options: [{ id: "allow", label: "Allow once", style: "primary" as const }],
      createdAt: "2026-01-01T00:00:01.000Z",
    }
    const baseThread = {
      channelId: "wt-1",
      ownerUserId: "owner-1",
      title: "Fix",
      projectId: null,
      machineId: "mach-1",
      cwd: "/repo",
      gitBranch: "main",
      runtime: "claude",
      model: null,
      effort: null,
      externalSessionId: "ext-1",
      pinnedAt: null,
      archivedAt: null,
      lastUsage: null,
      lastMessageAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce({
      ...baseThread,
      status: "waiting_input",
      activeTurnId: "turn-1",
      lastError: null,
      queuedPrompts: [],
    })

    await handleWorkUplinkFrame(ctx, {
      type: "work:waiting_input",
      channelId: "wt-1",
      turnId: "turn-1",
      pendingInput,
    }, identity)

    expect(ctx.workState!.liveTurns.get("wt-1")?.pendingInput?.requestId).toBe("req-1")
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:work_thread.updated",
      channelId: "wt-1",
      thread: expect.objectContaining({ status: "waiting_input", pendingInput }),
    }))

    const sentFrames: string[] = []
    const fakeWs = { readyState: 1, send: (frame: string) => sentFrames.push(frame) } as unknown as WebSocket
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: {
        ...baseThread,
        status: "idle",
        activeTurnId: null,
        lastError: null,
        queuedPrompts: [{ id: "q-1", content: "next step", createdAt: "2026-01-01T00:00:02.000Z" }],
      },
      message: {
        id: "msg-1",
        channelId: "wt-1",
        seq: 2,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:03.000Z",
        content: "Done",
        embeds: "[]",
        authorProfile: null,
      },
    })
    mocks.popAndStartQueuedWorkTurn.mockResolvedValueOnce({
      thread: { ...baseThread, status: "running", activeTurnId: "turn-2", lastError: null, queuedPrompts: [] },
      prompt: { id: "q-1", content: "next step", createdAt: "2026-01-01T00:00:02.000Z" },
      message: {
        id: "msg-2",
        channelId: "wt-1",
        seq: 3,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:04.000Z",
        content: "next step",
        authorProfile: null,
      },
    })

    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-1",
      turnId: "turn-1",
      status: "completed",
      finalText: "Done",
      blocks: [{ kind: "text", text: "Done" }],
    }, identity, fakeWs)

    expect(mocks.popAndStartQueuedWorkTurn).toHaveBeenCalledTimes(1)
    expect(sentFrames.length).toBe(1)
    expect(JSON.parse(sentFrames[0]!)).toMatchObject({ type: "work:send", channelId: "wt-1", prompt: "next step" })
  })
})
