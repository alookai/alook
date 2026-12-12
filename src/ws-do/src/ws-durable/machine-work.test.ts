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

  it("clears live turns and interrupts running threads when machine goes offline", async () => {
    const ctx = makeContext()
    ctx.workState!.liveTurns.set("wt-1", {
      channelId: "wt-1",
      turnId: "turn-1",
      runtime: "claude",
      streamSeq: 0,
      blocks: [],
      startedAt: "2026-01-01T00:00:00.000Z",
    })
    mocks.interruptRunningWorkThreadsForMachine.mockResolvedValueOnce([
      { channelId: "wt-1", ownerUserId: "owner-1", activeTurnId: "turn-1" },
    ])
    mocks.getWorkThreadForOwner.mockResolvedValueOnce({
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
      externalSessionId: null,
      status: "failed",
      activeTurnId: null,
      lastError: "Machine disconnected",
      lastMessageAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })

    await clearWorkStateOnMachineOffline(ctx, identity)
    expect(ctx.workState!.liveTurns.size).toBe(0)
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:work_thread.updated",
      channelId: "wt-1",
    }))
  })
})
