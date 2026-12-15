import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { WorkHostCommandSchema } from "@alook/shared"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"
import {
  broadcastAssistantWorkMessage,
  broadcastUserWorkMessage,
} from "./machine-work-broadcast"
import {
  clearWorkStateOnMachineOffline,
  createWorkMachineState,
  handleMachineWorkFetch,
  handleWorkUplinkFrame,
} from "./machine-work"

const mocks = vi.hoisted(() => ({
  recordWorkSession: vi.fn(),
  completeWorkTurn: vi.fn(),
  reconcileUnsyncedLocalWorkTurn: vi.fn(),
  setWorkThreadWaitingInput: vi.fn(),
  reconcileMachineWorkThreads: vi.fn(),
  popAndStartQueuedWorkTurn: vi.fn(),
  failWorkTurn: vi.fn(),
  getWorkThreadByChannelId: vi.fn(),
  getWorkThreadForOwner: vi.fn(),
  enrollAndExtractOwnerBotMentions: vi.fn(),
  listWorkThreadAllNotifyBotIds: vi.fn(),
  listExistingWorkThreadChannelIds: vi.fn(),
  loadNotificationSettingLookupsForUsers: vi.fn(),
  findWakeCandidates: vi.fn(),
  listMessageAttachments: vi.fn(),
  notify: vi.fn(),
}))

vi.mock("@alook/shared/db", async (original) => {
  const mod = await original<typeof import("@alook/shared/db")>()
  return {
    ...mod,
    createDb: () => ({}),
    queries: {
      ...mod.queries,
      communityWorkThread: {
        ...mod.queries.communityWorkThread,
        recordWorkSession: mocks.recordWorkSession,
        completeWorkTurn: mocks.completeWorkTurn,
        reconcileUnsyncedLocalWorkTurn: mocks.reconcileUnsyncedLocalWorkTurn,
        setWorkThreadWaitingInput: mocks.setWorkThreadWaitingInput,
        reconcileMachineWorkThreads: mocks.reconcileMachineWorkThreads,
        popAndStartQueuedWorkTurn: mocks.popAndStartQueuedWorkTurn,
        failWorkTurn: mocks.failWorkTurn,
        getWorkThreadByChannelId: mocks.getWorkThreadByChannelId,
        getWorkThreadForOwner: mocks.getWorkThreadForOwner,
        enrollAndExtractOwnerBotMentions: mocks.enrollAndExtractOwnerBotMentions,
        listWorkThreadAllNotifyBotIds: mocks.listWorkThreadAllNotifyBotIds,
        listExistingWorkThreadChannelIds: mocks.listExistingWorkThreadChannelIds,
      },
      communityNotificationEligibility: {
        ...mod.queries.communityNotificationEligibility,
        loadNotificationSettingLookupsForUsers: mocks.loadNotificationSettingLookupsForUsers,
      },
      communityBot: {
        ...mod.queries.communityBot,
        findWakeCandidates: mocks.findWakeCandidates,
      },
      communityAttachment: {
        ...mod.queries.communityAttachment,
        listMessageAttachments: mocks.listMessageAttachments,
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

let outboundFrameErrors: string[] = []

function validateOutboundWorkFrame(raw: string): string | null {
  let parsed: { type?: unknown }
  try {
    parsed = JSON.parse(raw) as { type?: unknown }
  } catch {
    return `invalid outbound JSON frame: ${raw}`
  }
  if (typeof parsed?.type === "string" && parsed.type.startsWith("work:")) {
    const result = WorkHostCommandSchema.safeParse(parsed)
    if (!result.success) return `invalid outbound ${parsed.type} frame: ${raw}`
  }
  return null
}

function makeMockMachineWs(opts?: {
  sentFrames?: string[]
  readyState?: number
  onSend?: (raw: string) => void
  authenticated?: boolean
}): WebSocket {
  return {
    readyState: opts?.readyState ?? WebSocket.OPEN,
    send: vi.fn((raw: string) => {
      const err = validateOutboundWorkFrame(raw)
      if (err) outboundFrameErrors.push(err)
      opts?.sentFrames?.push(raw)
      opts?.onSend?.(raw)
    }),
    ...(opts?.authenticated
      ? { deserializeAttachment: () => ({ type: "community-machine", authenticated: true }) }
      : {}),
  } as unknown as WebSocket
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
    outboundFrameErrors = []
    mocks.listWorkThreadAllNotifyBotIds.mockResolvedValue([])
    mocks.loadNotificationSettingLookupsForUsers.mockResolvedValue(new Map())
  })

  afterEach(() => {
    expect(outboundFrameErrors).toEqual([])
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
    }), expect.any(String))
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
    const fakeWs = makeMockMachineWs({ sentFrames })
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

  it("serializes concurrent work:turn_done(T1) and work:reconcile([]) so T1 completes cleanly without being failed", async () => {
    const ctx = makeContext()
    const events: string[] = []
    let resolveComplete!: (value: unknown) => void
    const completeGate = new Promise((resolve) => {
      resolveComplete = resolve
    })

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
      queuedPrompts: [],
      lastUsage: null,
      lastMessageAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }

    mocks.completeWorkTurn.mockImplementationOnce(async () => {
      events.push("complete:start")
      const result = await completeGate
      events.push("complete:end")
      return result
    })
    mocks.reconcileMachineWorkThreads.mockImplementationOnce(async (_db, input: { activeTurns: unknown[] }) => {
      events.push(`reconcile:start:${input.activeTurns.length}`)
      return { reconciledActive: [], reconciledFailed: [] }
    })

    const turnDonePromise = handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-1",
      turnId: "turn-1",
      status: "completed",
      finalText: "Finished cleanly",
      blocks: [{ kind: "text", text: "Finished cleanly" }],
    }, identity)

    const reconcilePromise = handleWorkUplinkFrame(ctx, {
      type: "work:reconcile",
      activeTurns: [],
    }, identity)

    // Let microtasks run; reconcile must still be waiting behind completeWorkTurn.
    await Promise.resolve()
    await Promise.resolve()
    expect(events).toEqual(["complete:start"])
    expect(mocks.reconcileMachineWorkThreads).not.toHaveBeenCalled()

    resolveComplete({
      isDuplicate: false,
      thread: { ...baseThread, status: "idle", activeTurnId: null, lastError: null },
      message: {
        id: "msg-1",
        channelId: "wt-1",
        seq: 2,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:01.000Z",
        content: "Finished cleanly",
        embeds: "[]",
        authorProfile: null,
      },
    })

    await Promise.all([turnDonePromise, reconcilePromise])

    expect(events).toEqual(["complete:start", "complete:end", "reconcile:start:0"])
    expect(mocks.notify).not.toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:work_thread.updated",
      channelId: "wt-1",
      thread: expect.objectContaining({ status: "failed" }),
    }))
  })

  it("preserves auto-drained queued turn T2 when work:reconcile([]) arrives concurrently with work:turn_done(T1)", async () => {
    const ctx = makeContext()
    const sentFrames: string[] = []
    const fakeWs = makeMockMachineWs({ sentFrames })

    const baseThread = {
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
      externalSessionId: "ext-1",
      pinnedAt: null,
      archivedAt: null,
      lastUsage: null,
      lastMessageAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }

    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: {
        ...baseThread,
        status: "idle",
        activeTurnId: null,
        lastError: null,
        queuedPrompts: [{ id: "q-1", content: "follow up", createdAt: "2026-01-01T00:00:01.000Z" }],
      },
      message: {
        id: "msg-1",
        channelId: "wt-1",
        seq: 2,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:02.000Z",
        content: "Done T1",
        embeds: "[]",
        authorProfile: null,
      },
    })

    let drainedTurnId = ""
    mocks.popAndStartQueuedWorkTurn.mockImplementationOnce(async (_db, input: { turnId: string }) => {
      drainedTurnId = input.turnId
      return {
        thread: { ...baseThread, status: "running", activeTurnId: input.turnId, lastError: null, queuedPrompts: [] },
        prompt: { id: "q-1", content: "follow up", createdAt: "2026-01-01T00:00:01.000Z" },
        message: {
          id: "msg-2",
          channelId: "wt-1",
          seq: 3,
          authorId: "owner-1",
          createdAt: "2026-01-01T00:00:03.000Z",
          content: "follow up",
          authorProfile: null,
        },
      }
    })

    mocks.reconcileMachineWorkThreads.mockImplementationOnce(
      async (_db, input: { activeTurns: Array<{ channelId: string; turnId: string; waiting?: boolean }> }) => {
        const kept = input.activeTurns.find((t) => t.channelId === "wt-1")
        if (kept) {
          return {
            reconciledActive: [{ ...baseThread, status: "running", activeTurnId: kept.turnId, lastError: null, queuedPrompts: [] }],
            reconciledFailed: [],
          }
        }
        return {
          reconciledActive: [],
          reconciledFailed: [{ ...baseThread, status: "failed", activeTurnId: null, lastError: "Session interrupted before completion", queuedPrompts: [] }],
        }
      },
    )

    const p1 = handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-1",
      turnId: "turn-1",
      status: "completed",
      finalText: "Done T1",
      blocks: [{ kind: "text", text: "Done T1" }],
    }, identity, fakeWs)
    const p2 = handleWorkUplinkFrame(ctx, {
      type: "work:reconcile",
      activeTurns: [],
    }, identity, fakeWs)

    await Promise.all([p1, p2])

    expect(drainedTurnId).not.toBe("")
    expect(sentFrames.length).toBe(1)
    expect(mocks.reconcileMachineWorkThreads).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        machineId: "mach-1",
        activeTurns: [{ channelId: "wt-1", turnId: drainedTurnId, waiting: false }],
      }),
    )
    expect(ctx.workState!.liveTurns.get("wt-1")?.turnId).toBe(drainedTurnId)
    expect(ctx.workState!.dispatchedTurns.get("wt-1")?.turnId).toBe(drainedTurnId)
    expect(mocks.notify).not.toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:work_thread.updated",
      channelId: "wt-1",
      thread: expect.objectContaining({ status: "failed" }),
    }))
  })

  it("preserves a freshly dispatched work:send(T2) and its live stream state across immediate work:reconcile([])", async () => {
    const ctx = makeContext()
    const sendReq = new Request("http://internal/work/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "work:send",
        channelId: "wt-2",
        turnId: "turn-2",
        cwd: "/repo",
        runtime: "claude",
        model: "claude-sonnet-4-6",
        effort: "medium",
        externalSessionId: null,
        prompt: "fresh prompt after reconnect",
      }),
    })
    const res = await handleMachineWorkFetch(ctx, sendReq, new URL(sendReq.url), () => ({ sent: 1, unsupported: 0 }))
    expect(await res?.json()).toEqual({ sent: 1, unsupported: 0 })

    // Even if T2 already started streaming before stale work:reconcile([]) arrives, preserve blocks.
    await handleWorkUplinkFrame(ctx, {
      type: "work:stream",
      channelId: "wt-2",
      turnId: "turn-2",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Streaming T2..." },
    }, identity)

    const baseThread = {
      channelId: "wt-2",
      ownerUserId: "owner-1",
      title: "Fresh",
      projectId: null,
      machineId: "mach-1",
      cwd: "/repo",
      gitBranch: "main",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "medium",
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
      reconciledActive: [{ ...baseThread, status: "running", activeTurnId: "turn-2", lastError: null }],
      reconciledFailed: [],
    })

    await handleWorkUplinkFrame(ctx, {
      type: "work:reconcile",
      activeTurns: [],
    }, identity)

    expect(mocks.reconcileMachineWorkThreads).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        machineId: "mach-1",
        activeTurns: [{ channelId: "wt-2", turnId: "turn-2", waiting: false }],
      }),
    )
    expect(ctx.workState!.liveTurns.get("wt-2")).toMatchObject({
      channelId: "wt-2",
      turnId: "turn-2",
      streamSeq: 0,
      blocks: [{ kind: "text", text: "Streaming T2..." }],
    })

    // Transitioning dispatched T2 to waiting_input preserves waiting: true on subsequent reconcile.
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce({
      ...baseThread,
      status: "waiting_input",
      activeTurnId: "turn-2",
      lastError: null,
    })
    await handleWorkUplinkFrame(ctx, {
      type: "work:waiting_input",
      channelId: "wt-2",
      turnId: "turn-2",
      pendingInput: {
        requestId: "req-w1",
        turnId: "turn-2",
        kind: "approval",
        title: "Approve",
        options: [{ id: "allow", label: "Allow" }],
        createdAt: "2026-01-01T00:00:01.000Z",
      },
    }, identity)

    mocks.reconcileMachineWorkThreads.mockResolvedValueOnce({
      reconciledActive: [{ ...baseThread, status: "waiting_input", activeTurnId: "turn-2", lastError: null }],
      reconciledFailed: [],
    })
    await handleWorkUplinkFrame(ctx, {
      type: "work:reconcile",
      activeTurns: [],
    }, identity)

    expect(mocks.reconcileMachineWorkThreads).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        machineId: "mach-1",
        activeTurns: [{ channelId: "wt-2", turnId: "turn-2", waiting: true }],
      }),
    )
  })

  it("still marks stale turns absent from activeTurns and dispatchedTurns as failed, including after disconnect or overlap reconnect", async () => {
    const ws1 = {
      readyState: 1,
      deserializeAttachment: () => ({ type: "community-machine", authenticated: true }),
    } as unknown as WebSocket
    const ws2 = {
      readyState: 1,
      deserializeAttachment: () => ({ type: "community-machine", authenticated: true }),
    } as unknown as WebSocket
    const ctx = {
      ctx: { getWebSockets: () => [ws1] },
      env: { DB: {} },
      log: { warn: vi.fn() },
      workState: createWorkMachineState(),
    } as unknown as WsDurableContext

    // Dispatch T_old on ws1.
    const sendReq = new Request("http://internal/work/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "work:send",
        channelId: "wt-old",
        turnId: "turn-old",
        cwd: "/repo",
        runtime: "claude",
        model: null,
        effort: null,
        externalSessionId: null,
        prompt: "old turn",
      }),
    })
    await handleMachineWorkFetch(ctx, sendReq, new URL(sendReq.url), () => ({ sent: 1, unsupported: 0 }))
    expect(ctx.workState!.dispatchedTurns.get("wt-old")?.turnId).toBe("turn-old")

    const staleThread = {
      channelId: "wt-old",
      ownerUserId: "owner-1",
      title: "Old",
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
      status: "failed" as const,
      activeTurnId: null,
      lastError: "Session interrupted before completion",
    }

    // Overlap reconnect: ws2 arrives before ws1 closes and reports activeTurns: [].
    // T_old was dispatched on ws1, NOT ws2, so ws2 reconcile must NOT protect T_old.
    mocks.reconcileMachineWorkThreads.mockResolvedValueOnce({
      reconciledActive: [],
      reconciledFailed: [staleThread],
    })
    await handleWorkUplinkFrame(ctx, {
      type: "work:reconcile",
      activeTurns: [],
    }, identity, ws2)

    expect(mocks.reconcileMachineWorkThreads).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        machineId: "mach-1",
        activeTurns: [],
      }),
    )
    expect(ctx.workState!.dispatchedTurns.has("wt-old")).toBe(false)
    expect(ctx.workState!.liveTurns.has("wt-old")).toBe(false)
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:work_thread.updated",
      channelId: "wt-old",
      thread: expect.objectContaining({ status: "failed" }),
    }))

    // Normal offline disconnect also clears dispatchedTurns.
    await handleMachineWorkFetch(ctx, new Request("http://internal/work/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "work:send",
        channelId: "wt-old",
        turnId: "turn-old-2",
        cwd: "/repo",
        runtime: "claude",
        model: null,
        effort: null,
        externalSessionId: null,
        prompt: "before offline",
      }),
    }), new URL("http://internal/work/command"), () => ({ sent: 1, unsupported: 0 }))
    expect(ctx.workState!.dispatchedTurns.has("wt-old")).toBe(true)
    await clearWorkStateOnMachineOffline(ctx, identity)
    expect(ctx.workState!.dispatchedTurns.size).toBe(0)
    expect(ctx.workState!.liveTurns.size).toBe(0)
  })

  it("never wedges subsequent queued work:reconcile when an earlier work:turn_done throws", async () => {
    const ctx = makeContext()
    ctx.workState!.dispatchedTurns.set("wt-err", { turnId: "turn-err", status: "running", sockets: null })
    mocks.completeWorkTurn.mockRejectedValueOnce(new Error("transient D1 timeout"))
    mocks.reconcileMachineWorkThreads.mockResolvedValueOnce({
      reconciledActive: [],
      reconciledFailed: [],
    })

    const p1 = handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-err",
      turnId: "turn-err",
      status: "completed",
      finalText: "done",
      blocks: [],
    }, identity)
    const p2 = handleWorkUplinkFrame(ctx, {
      type: "work:reconcile",
      activeTurns: [],
    }, identity)

    await expect(p1).rejects.toThrow("transient D1 timeout")
    await expect(p2).resolves.toBe(true)
    expect(ctx.workState!.dispatchedTurns.has("wt-err")).toBe(false)
    expect(mocks.reconcileMachineWorkThreads).toHaveBeenCalledTimes(1)
  })

  it("does not clobber a turn dispatched while reconcileMachineWorkThreads is in flight", async () => {
    const ctx = makeContext()
    let resolveReconcile!: (value: unknown) => void
    const reconcileGate = new Promise((resolve) => {
      resolveReconcile = resolve
    })
    mocks.reconcileMachineWorkThreads.mockImplementationOnce(() => reconcileGate)

    const reconcilePromise = handleWorkUplinkFrame(ctx, {
      type: "work:reconcile",
      activeTurns: [],
    }, identity)

    await Promise.resolve()
    await Promise.resolve()

    // While reconcileMachineWorkThreads is awaiting D1, a fresh work:send(T_new) arrives for wt-1.
    await handleMachineWorkFetch(ctx, new Request("http://internal/work/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "work:send",
        channelId: "wt-1",
        turnId: "turn-new",
        cwd: "/repo",
        runtime: "claude",
        model: null,
        effort: null,
        externalSessionId: null,
        prompt: "new prompt during reconcile",
      }),
    }), new URL("http://internal/work/command"), () => ({ sent: 1, unsupported: 0 }))

    // Reconcile resolves with an older failed result for wt-1.
    resolveReconcile({
      reconciledActive: [],
      reconciledFailed: [{
        channelId: "wt-1",
        ownerUserId: "owner-1",
        title: "Thread",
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
        status: "failed",
        activeTurnId: null,
        lastError: "Session interrupted before completion",
      }],
    })

    await reconcilePromise

    expect(ctx.workState!.liveTurns.get("wt-1")?.turnId).toBe("turn-new")
    expect(ctx.workState!.dispatchedTurns.get("wt-1")?.turnId).toBe("turn-new")
    expect(mocks.notify).not.toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:work_thread.updated",
      channelId: "wt-1",
      thread: expect.objectContaining({ status: "failed" }),
    }))
  })

  it("recovers unsynced local work:turn_done via reconcileUnsyncedLocalWorkTurn, broadcasts user+assistant+thread, drains queue, and dedupes replays", async () => {
    const ctx = makeContext()
    const sentFrames: string[] = []
    const fakeWs = makeMockMachineWs({ sentFrames })
    const profile = {
      id: "owner-1",
      name: "Owner",
      discriminator: "0001",
      avatar: null,
      avatarVersion: 0,
    }
    const threadRecord = {
      channelId: "wt-local",
      ownerUserId: "owner-1",
      title: "Recovered prompt",
      projectId: null,
      machineId: "mach-1",
      cwd: "/repo",
      gitBranch: "main",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "medium",
      externalSessionId: "ext-local",
      status: "idle" as const,
      activeTurnId: null,
      lastError: null,
      pinnedAt: null,
      archivedAt: null,
      queuedPrompts: [{ id: "q-next", content: "follow up after recovery", createdAt: "2026-01-01T00:00:02.000Z" }],
      lastUsage: null,
      lastMessageAt: "2026-01-01T00:00:03.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:03.000Z",
    }

    mocks.completeWorkTurn.mockResolvedValueOnce(null)
    mocks.reconcileUnsyncedLocalWorkTurn.mockResolvedValueOnce({
      alreadyPersisted: false,
      userAttachments: [
        { id: "att-u-1", filename: "notes.txt", contentType: "text/plain", size: 42 },
      ],
      userMessage: {
        id: "msg-user-1",
        channelId: "wt-local",
        seq: 1,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:01.000Z",
        content: "Recovered prompt",
        clientNonce: "cn-local-1",
        authorProfile: { resourceProfile: profile },
      },
      assistantMessage: {
        id: "msg-asst-1",
        channelId: "wt-local",
        seq: 2,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:03.000Z",
        content: "Recovered reply",
        embeds: JSON.stringify([{ kind: "work_turn", turnId: "local_turn_1", runtime: "claude", status: "completed", blocks: [{ kind: "text", text: "Recovered reply" }] }]),
        authorProfile: { resourceProfile: profile },
      },
      thread: threadRecord,
    })
    mocks.popAndStartQueuedWorkTurn.mockResolvedValueOnce({
      thread: { ...threadRecord, status: "running", activeTurnId: "turn-q2", queuedPrompts: [] },
      prompt: { id: "q-next", content: "follow up after recovery", createdAt: "2026-01-01T00:00:02.000Z" },
      message: {
        id: "msg-q-1",
        channelId: "wt-local",
        seq: 3,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:04.000Z",
        content: "follow up after recovery",
        authorProfile: { resourceProfile: profile },
      },
    })

    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-local",
      turnId: "local_turn_1",
      status: "completed",
      finalText: "Recovered reply",
      blocks: [{ kind: "text", text: "Recovered reply" }],
      localOrigin: { prompt: "Recovered prompt", clientNonce: "cn-local-1" },
    }, identity, fakeWs)

    expect(mocks.completeWorkTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ turnId: "local_turn_1", requireActiveTurn: true }),
    )
    expect(mocks.reconcileUnsyncedLocalWorkTurn).toHaveBeenCalledTimes(1)
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:message.create",
      channelId: "wt-local",
      message: expect.objectContaining({
        id: "msg-user-1",
        content: "Recovered prompt",
        clientNonce: "cn-local-1",
        attachments: [
          expect.objectContaining({
            id: "att-u-1",
            name: "notes.txt",
            url: "/api/community/channels/wt-local/attachments/att-u-1",
          }),
        ],
      }),
    }), expect.any(String))
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:message.create",
      channelId: "wt-local",
      message: expect.objectContaining({ id: "msg-asst-1", content: "Recovered reply" }),
    }), expect.any(String))
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:work_thread.updated",
      channelId: "wt-local",
      thread: expect.objectContaining({ status: "idle", title: "Recovered prompt" }),
    }))
    expect(mocks.popAndStartQueuedWorkTurn).toHaveBeenCalledTimes(1)
    expect(sentFrames).toHaveLength(1)

    // Duplicate replay returning alreadyPersisted: true does not broadcast again.
    mocks.notify.mockClear()
    mocks.completeWorkTurn.mockResolvedValueOnce(null)
    mocks.reconcileUnsyncedLocalWorkTurn.mockResolvedValueOnce({
      alreadyPersisted: true,
      assistantMessageId: "msg-asst-1",
      assistantSeq: 2,
      thread: threadRecord,
    })
    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-local",
      turnId: "local_turn_1",
      status: "completed",
      finalText: "Recovered reply",
      blocks: [{ kind: "text", text: "Recovered reply" }],
      localOrigin: { prompt: "Recovered prompt", clientNonce: "cn-local-1" },
    }, identity, fakeWs)
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it("clears liveTurn pendingInput without forwarding to WS when work:respond sets skipDaemonForward", async () => {
    const ctx = makeContext()
    ctx.workState!.liveTurns.set("wt-1", {
      channelId: "wt-1",
      turnId: "turn_wait_1",
      runtime: "claude",
      streamSeq: 2,
      blocks: [],
      startedAt: "2026-01-01T00:00:00.000Z",
      sessionPhase: "waiting_input",
      pendingInput: {
        requestId: "req-1",
        turnId: "turn_wait_1",
        kind: "approval",
        title: "Approve Bash",
        options: [{ id: "allow", label: "Allow" }],
        createdAt: "2026-01-01T00:00:01.000Z",
      },
    })
    ctx.workState!.dispatchedTurns.set("wt-1", {
      turnId: "turn_wait_1",
      status: "waiting_input",
      sockets: null,
    })

    const forward = vi.fn(() => ({ sent: 1, unsupported: 0 }))
    const req = new Request("http://internal/work/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "work:respond",
        channelId: "wt-1",
        turnId: "turn_wait_1",
        requestId: "req-1",
        approved: true,
        skipDaemonForward: true,
      }),
    })
    const res = await handleMachineWorkFetch(ctx, req, new URL(req.url), forward)
    expect(await res?.json()).toEqual({ sent: 0, unsupported: 0, skipped: true })
    expect(forward).not.toHaveBeenCalled()
    expect(ctx.workState!.liveTurns.get("wt-1")?.pendingInput).toBeNull()
    expect(ctx.workState!.liveTurns.get("wt-1")?.sessionPhase).toBe("running")
    expect(ctx.workState!.dispatchedTurns.get("wt-1")?.status).toBe("running")
  })

  it("P1-2: calls failWorkTurn and broadcasts WORK_THREAD_UPDATED when auto-drain ws.send throws", async () => {
    const ctx = makeContext()
    const throwingWs = makeMockMachineWs({
      onSend: () => {
        throw new Error("socket closed mid-write")
      },
    })
    const profile = {
      id: "owner-1",
      name: "Owner",
      discriminator: "0001",
      avatar: null,
      avatarVersion: 0,
    }
    const baseThread = {
      channelId: "wt-drain-err",
      ownerUserId: "owner-1",
      title: "Drain err",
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
      lastUsage: null,
      lastMessageAt: "2026-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: {
        ...baseThread,
        status: "idle" as const,
        activeTurnId: null,
        lastError: null,
        queuedPrompts: [{ id: "q-err", content: "next prompt", createdAt: "2026-01-01T00:00:01.000Z" }],
      },
      message: {
        id: "m-done",
        channelId: "wt-drain-err",
        seq: 1,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:01.000Z",
        content: "Done",
        embeds: JSON.stringify([{ kind: "work_turn", turnId: "t1", runtime: "claude", status: "completed", blocks: [] }]),
        authorProfile: { resourceProfile: profile },
      },
    })
    let poppedTurnId = ""
    mocks.popAndStartQueuedWorkTurn.mockImplementationOnce(async (_db, input: { turnId: string }) => {
      poppedTurnId = input.turnId
      return {
        thread: { ...baseThread, status: "running" as const, activeTurnId: input.turnId, lastError: null, queuedPrompts: [] },
        prompt: { id: "q-err", content: "next prompt", createdAt: "2026-01-01T00:00:01.000Z" },
        message: {
          id: "m-q",
          channelId: "wt-drain-err",
          seq: 2,
          authorId: "owner-1",
          createdAt: "2026-01-01T00:00:02.000Z",
          content: "next prompt",
          authorProfile: { resourceProfile: profile },
        },
      }
    })
    mocks.failWorkTurn.mockResolvedValueOnce({
      ...baseThread,
      status: "failed" as const,
      activeTurnId: null,
      lastError: "Target machine is offline",
      queuedPrompts: [],
    })

    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-drain-err",
      turnId: "t1",
      status: "completed",
      finalText: "Done",
      blocks: [],
    }, identity, throwingWs)

    expect(mocks.failWorkTurn).toHaveBeenCalledWith(expect.anything(), {
      channelId: "wt-drain-err",
      ownerUserId: "owner-1",
      turnId: poppedTurnId,
      error: "Target machine is offline",
    })
    expect(ctx.workState!.liveTurns.has("wt-drain-err")).toBe(false)
    expect(ctx.workState!.dispatchedTurns.has("wt-drain-err")).toBe(false)
    expect(mocks.notify).toHaveBeenLastCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:work_thread.updated",
      channelId: "wt-drain-err",
      thread: expect.objectContaining({ status: "failed", activeTurnId: null }),
    }))
  })

  it("P1-7: serializes work:session through lifecycleQueue and drops stale broadcasts when activeTurnId no longer matches", async () => {
    const ctx = makeContext()
    const order: string[] = []
    let resolveSession!: (val: unknown) => void
    const sessionGate = new Promise((resolve) => {
      resolveSession = resolve
    })
    const threadBase = {
      channelId: "wt-sess-race",
      ownerUserId: "owner-1",
      title: "Race",
      projectId: null,
      machineId: "mach-1",
      cwd: "/repo",
      gitBranch: "main",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "medium",
      externalSessionId: "ext-1",
      pinnedAt: null,
      archivedAt: null,
      queuedPrompts: [],
      lastUsage: null,
      lastMessageAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }
    mocks.recordWorkSession.mockImplementationOnce(async () => {
      order.push("session:start")
      const res = await sessionGate
      order.push("session:end")
      return res
    })
    mocks.completeWorkTurn.mockImplementationOnce(async () => {
      order.push("done:run")
      return {
        isDuplicate: false,
        thread: { ...threadBase, status: "idle" as const, activeTurnId: null, lastError: null },
        message: {
          id: "m-1",
          channelId: "wt-sess-race",
          seq: 1,
          authorId: "owner-1",
          createdAt: "2026-01-01T00:00:01.000Z",
          content: "done",
          embeds: JSON.stringify([{ kind: "work_turn", turnId: "t-race", runtime: "claude", status: "completed", blocks: [] }]),
          authorProfile: null,
        },
      }
    })

    const pSession = handleWorkUplinkFrame(ctx, {
      type: "work:session",
      channelId: "wt-sess-race",
      turnId: "t-race",
      resolvedModel: "claude-sonnet-4-6",
      sessionPhase: "running",
    }, identity)
    const pDone = handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-sess-race",
      turnId: "t-race",
      status: "completed",
      finalText: "done",
      blocks: [],
    }, identity)

    await Promise.resolve()
    await Promise.resolve()
    // Even if recordWorkSession resolves with a row whose activeTurnId already cleared, it must NOT broadcast stale running.
    resolveSession({ ...threadBase, status: "idle" as const, activeTurnId: null, lastError: null })
    await Promise.all([pSession, pDone])

    expect(order).toEqual(["session:start", "session:end", "done:run"])
    const threadUpdatedCalls = mocks.notify.mock.calls.filter(
      ([, , ev]) => (ev as { type: string }).type === "community:work_thread.updated",
    )
    expect(threadUpdatedCalls).toHaveLength(1)
    expect(threadUpdatedCalls[0]?.[2]).toMatchObject({
      thread: { status: "idle", sessionPhase: "warm" },
    })
  })

  it("P2-2: coalesces cold-start work:stream D1 lookup per channelId:turnId and applies buffered frames in streamSeq order", async () => {
    const ctx = makeContext()
    let resolveLookup!: (val: unknown) => void
    const lookupGate = new Promise((resolve) => {
      resolveLookup = resolve
    })
    mocks.getWorkThreadByChannelId.mockImplementationOnce(() => lookupGate)

    // Send streamSeq 2, 0, 1 concurrently on a cold DO before D1 responds.
    const p2 = handleWorkUplinkFrame(ctx, {
      type: "work:stream",
      channelId: "wt-cold",
      turnId: "t-cold",
      streamSeq: 2,
      patch: { op: "text_delta", blockIndex: 0, text: "!" },
    }, identity)
    const p0 = handleWorkUplinkFrame(ctx, {
      type: "work:stream",
      channelId: "wt-cold",
      turnId: "t-cold",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Hello" },
    }, identity)
    const p1 = handleWorkUplinkFrame(ctx, {
      type: "work:stream",
      channelId: "wt-cold",
      turnId: "t-cold",
      streamSeq: 1,
      patch: { op: "text_delta", blockIndex: 0, text: " world" },
    }, identity)

    await Promise.resolve()
    expect(mocks.getWorkThreadByChannelId).toHaveBeenCalledTimes(1)

    resolveLookup({
      channelId: "wt-cold",
      ownerUserId: "owner-1",
      machineId: "mach-1",
      activeTurnId: "t-cold",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "medium",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
    await Promise.all([p2, p0, p1])

    expect(mocks.getWorkThreadByChannelId).toHaveBeenCalledTimes(1)
    expect(ctx.workState!.liveTurns.get("wt-cold")?.streamSeq).toBe(2)
    expect(ctx.workState!.liveTurns.get("wt-cold")?.blocks).toEqual([
      { kind: "text", text: "Hello world!" },
    ])
    const emittedSeqs = mocks.notify.mock.calls.map(([, , ev]) => (ev as { streamSeq: number }).streamSeq)
    expect(emittedSeqs).toEqual([0, 1, 2])
  })

  it("P2-3: work:session_close during in-flight work:reconcile prevents resurrecting liveTurns or broadcasting stale running", async () => {
    const ctx = makeContext()
    let resolveReconcile!: (val: unknown) => void
    const reconcileGate = new Promise((resolve) => {
      resolveReconcile = resolve
    })
    mocks.reconcileMachineWorkThreads.mockImplementationOnce(() => reconcileGate)

    const reconcilePromise = handleWorkUplinkFrame(ctx, {
      type: "work:reconcile",
      activeTurns: [
        {
          channelId: "wt-closed",
          turnId: "t-closed",
          runtime: "claude",
          streamSeq: 3,
          blocks: [{ kind: "text", text: "partial" }],
          startedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          channelId: "wt-alive",
          turnId: "t-alive",
          runtime: "claude",
          streamSeq: 1,
          blocks: [{ kind: "text", text: "still running" }],
          startedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    }, identity)

    await Promise.resolve()
    await Promise.resolve()

    // While reconcile is awaiting D1, archive/delete sends work:session_close for wt-closed.
    await handleMachineWorkFetch(ctx, new Request("http://internal/work/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "work:session_close", channelId: "wt-closed" }),
    }), new URL("http://internal/work/command"), () => ({ sent: 1, unsupported: 0 }))

    const mkThread = (channelId: string, activeTurnId: string) => ({
      channelId,
      ownerUserId: "owner-1",
      title: channelId,
      projectId: null,
      machineId: "mach-1",
      cwd: "/repo",
      gitBranch: "main",
      runtime: "claude",
      model: null,
      effort: null,
      externalSessionId: null,
      status: "running" as const,
      activeTurnId,
      lastError: null,
      pinnedAt: null,
      archivedAt: null,
      queuedPrompts: [],
      lastUsage: null,
      lastMessageAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
    resolveReconcile({
      reconciledActive: [mkThread("wt-closed", "t-closed"), mkThread("wt-alive", "t-alive")],
      reconciledFailed: [],
    })
    await reconcilePromise

    expect(ctx.workState!.liveTurns.has("wt-closed")).toBe(false)
    expect(ctx.workState!.liveTurns.get("wt-alive")?.turnId).toBe("t-alive")
    const notifiedChannels = mocks.notify.mock.calls.map(([, , ev]) => (ev as { channelId: string }).channelId)
    expect(notifiedChannels).toEqual(["wt-alive"])
  })

  it("routes work:list_dirs -> work:list_dirs_result, resolves pending lists on offline, and forwards durationMs + hydrated attachments on work:turn_done", async () => {
    const ctx = makeContext()

    // 1. work:list_dirs resolves with daemon work:list_dirs_result
    const listReq = new Request("http://internal/work/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "work:list_dirs", requestId: "ld-1", prefix: "～/Des" }),
    })
    const listPromise = handleMachineWorkFetch(ctx, listReq, new URL(listReq.url), () => {
      queueMicrotask(() => {
        void handleWorkUplinkFrame(ctx, {
          type: "work:list_dirs_result",
          requestId: "ld-1",
          ok: true,
          baseDir: "~",
          entries: [{ name: "Desktop", path: "~/Desktop", isGitRepo: false }],
        }, identity)
      })
      return { sent: 1, unsupported: 0 }
    })
    expect(await (await listPromise)?.json()).toEqual({
      ok: true,
      baseDir: "~",
      entries: [{ name: "Desktop", path: "~/Desktop", isGitRepo: false }],
    })

    // 2. Machine disconnect resolves pending work:list_dirs cleanly
    const pendingReq = new Request("http://internal/work/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "work:list_dirs", requestId: "ld-2", prefix: "" }),
    })
    const pendingPromise = handleMachineWorkFetch(ctx, pendingReq, new URL(pendingReq.url), () => ({ sent: 1, unsupported: 0 }))
    await vi.waitFor(() => expect(ctx.workState!.pendingDirLists.has("ld-2")).toBe(true))
    await clearWorkStateOnMachineOffline(ctx, identity)
    expect(await (await pendingPromise)?.json()).toEqual({
      ok: false,
      baseDir: "",
      entries: [],
      error: "Machine disconnected",
    })

    // 3. work:turn_done forwards durationMs + attachmentIds to completeWorkTurn and hydrates attachments on MESSAGE_CREATE
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: {
        channelId: "wt-1",
        ownerUserId: "owner-1",
        title: "HTML",
        projectId: null,
        machineId: "mach-1",
        cwd: null,
        gitBranch: null,
        runtime: "claude",
        model: "claude-sonnet-4-6",
        effort: null,
        externalSessionId: "sess-1",
        status: "idle",
        activeTurnId: null,
        lastError: null,
        lastMessageAt: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      message: {
        id: "msg-att-1",
        channelId: "wt-1",
        seq: 2,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:00.000Z",
        content: "[alook-html-preview](att-html-1)",
        embeds: JSON.stringify([{ kind: "work_turn", turnId: "turn-att-1", runtime: "claude", status: "completed", durationMs: 4200, blocks: [] }]),
        authorProfile: {
          resourceProfile: { id: "owner-1", name: "Owner", discriminator: "0001", avatar: null, avatarVersion: 0 },
        },
      },
    })
    mocks.listMessageAttachments.mockResolvedValueOnce([
      {
        id: "att-html-1",
        filename: "demo.html",
        thumbnailR2Key: null,
        contentType: "text/html",
        size: 128,
        width: null,
        height: null,
      },
      {
        id: "att-img-2",
        filename: "shot.png",
        thumbnailR2Key: "thumb/key",
        contentType: "image/png",
        size: 68,
        width: 1,
        height: 1,
      },
    ])

    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-1",
      turnId: "turn-att-1",
      status: "completed",
      finalText: "[alook-html-preview](att-html-1)",
      blocks: [],
      durationMs: 4200,
      attachmentIds: ["att-html-1", "att-img-2"],
    }, identity)

    expect(mocks.completeWorkTurn).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      durationMs: 4200,
      attachmentIds: ["att-html-1", "att-img-2"],
    }))
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:message.create",
      message: expect.objectContaining({
        attachments: [
          expect.objectContaining({
            id: "att-html-1",
            name: "demo.html",
            url: "/api/community/channels/wt-1/attachments/att-html-1",
            thumbnailUrl: null,
          }),
          expect.objectContaining({
            id: "att-img-2",
            name: "shot.png",
            url: "/api/community/channels/wt-1/attachments/att-img-2",
            thumbnailUrl: "/api/community/channels/wt-1/attachments/att-img-2/thumbnail",
          }),
        ],
      }),
    }), expect.any(String))
  })

  it("strips target, diff, and outputPreview from tool_call blocks on work:stream, work:reconcile, and work:turn_done while preserving reasoning and tool metadata", async () => {
    const ctx = makeContext()
    const ws = makeMockMachineWs()

    const sendReq = new Request("http://internal/work/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "work:send",
        channelId: "wt-strip",
        turnId: "turn-strip-1",
        cwd: "/repo",
        runtime: "claude",
        model: null,
        effort: null,
        externalSessionId: null,
        prompt: "Inspect private file",
      }),
    })
    await handleMachineWorkFetch(ctx, sendReq, new URL(sendReq.url), () => ({ sent: 1, unsupported: 0 }))

    const longTarget = `${"a".repeat(260)}\nSECOND_LINE_SECRET=1`
    const expectedShortTarget = `${"a".repeat(199)}…`

    await handleWorkUplinkFrame(ctx, {
      type: "work:stream",
      channelId: "wt-strip",
      turnId: "turn-strip-1",
      streamSeq: 0,
      patch: {
        op: "tool_upsert",
        blockIndex: 0,
        block: {
          kind: "tool_call",
          callId: "call_secret",
          name: "Edit",
          category: "edit",
          target: longTarget,
          diff: { added: 1, removed: 0, preview: "+SECRET_KEY=top-secret" },
          outputPreview: "Wrote /Users/alice/.env",
          status: "completed",
          durationMs: 120,
        },
      },
    }, identity, ws)

    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", {
      type: "community:work.stream",
      channelId: "wt-strip",
      turnId: "turn-strip-1",
      streamSeq: 0,
      patch: {
        op: "tool_upsert",
        blockIndex: 0,
        block: {
          kind: "tool_call",
          callId: "call_secret",
          name: "Edit",
          category: "edit",
          target: expectedShortTarget,
          status: "completed",
          durationMs: 120,
        },
      },
    })

    const liveReq = new Request("http://internal/work/live?channelId=wt-strip")
    const liveRes = await handleMachineWorkFetch(ctx, liveReq, new URL(liveReq.url), () => ({ sent: 0, unsupported: 0 }))
    const liveBody = (await liveRes!.json()) as { live: { blocks: unknown[] } }
    expect(liveBody.live.blocks).toEqual([
      {
        kind: "tool_call",
        callId: "call_secret",
        name: "Edit",
        category: "edit",
        target: expectedShortTarget,
        status: "completed",
        durationMs: 120,
      },
    ])

    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-strip",
      turnId: "turn-strip-1",
      status: "completed",
      finalText: "Done.",
      blocks: [
        { kind: "reasoning", text: "Checking configuration safely." },
        {
          kind: "tool_call",
          callId: "call_secret",
          name: "Edit",
          category: "edit",
          target: longTarget,
          diff: { added: 1, removed: 0, preview: "+SECRET_KEY=top-secret" },
          outputPreview: "Wrote /Users/alice/.env",
          status: "completed",
          durationMs: 120,
        },
        { kind: "text", text: "Done." },
      ],
    }, identity, ws)

    expect(mocks.completeWorkTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        blocks: [
          { kind: "reasoning", text: "Checking configuration safely." },
          {
            kind: "tool_call",
            callId: "call_secret",
            name: "Edit",
            category: "edit",
            target: expectedShortTarget,
            status: "completed",
            durationMs: 120,
          },
          { kind: "text", text: "Done." },
        ],
      }),
    )
  })

  it("seeds DO liveTurns on skipDaemonForward work:send and work:session/work:waiting_input, and isolates cold-start work:stream recovery per channel", async () => {
    const ctx = makeContext()
    const ws = makeMockMachineWs()
    const forward = vi.fn(() => ({ sent: 1, unsupported: 0 }))

    // 1. Local-Win verified send seeds liveTurns without forwarding to daemon
    const seedRes = await handleMachineWorkFetch(ctx, new Request("http://internal/work/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "work:send",
        channelId: "wt-local-xclient",
        turnId: "turn-local-1",
        cwd: "/repo",
        runtime: "claude",
        model: "claude-sonnet-4-6",
        effort: "medium",
        externalSessionId: null,
        prompt: "Inspect repo",
        skipDaemonForward: true,
      }),
    }), new URL("http://internal/work/command"), forward)
    expect(await seedRes?.json()).toEqual({ sent: 0, unsupported: 0, skipped: true })
    expect(forward).not.toHaveBeenCalled()

    const liveBeforeStreamRes = await handleMachineWorkFetch(
      ctx,
      new Request("http://internal/work/live?channelId=wt-local-xclient"),
      new URL("http://internal/work/live?channelId=wt-local-xclient"),
      forward,
    )
    expect(await liveBeforeStreamRes?.json()).toMatchObject({
      live: {
        channelId: "wt-local-xclient",
        turnId: "turn-local-1",
        streamSeq: -1,
        blocks: [],
      },
    })

    // Stream arrives and updates liveTurns directly without D1 cold-start lookup
    await handleWorkUplinkFrame(ctx, {
      type: "work:stream",
      channelId: "wt-local-xclient",
      turnId: "turn-local-1",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Hello from Client A" },
    }, identity, ws)
    expect(mocks.getWorkThreadByChannelId).not.toHaveBeenCalled()
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:work.stream",
      channelId: "wt-local-xclient",
      turnId: "turn-local-1",
      streamSeq: 0,
    }))

    // Duplicate skipDaemonForward seed must NOT clobber already-streamed blocks
    await handleMachineWorkFetch(ctx, new Request("http://internal/work/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "work:send",
        channelId: "wt-local-xclient",
        turnId: "turn-local-1",
        cwd: "/repo",
        runtime: "claude",
        model: "claude-sonnet-4-6",
        effort: "medium",
        externalSessionId: null,
        prompt: "Inspect repo",
        skipDaemonForward: true,
      }),
    }), new URL("http://internal/work/command"), forward)
    const liveAfterDupSeed = await handleMachineWorkFetch(
      ctx,
      new Request("http://internal/work/live?channelId=wt-local-xclient"),
      new URL("http://internal/work/live?channelId=wt-local-xclient"),
      forward,
    )
    expect(await liveAfterDupSeed?.json()).toMatchObject({
      live: {
        turnId: "turn-local-1",
        streamSeq: 0,
        blocks: [{ kind: "text", text: "Hello from Client A" }],
      },
    })

    // 2. work:session seeds liveTurns when DO had no entry (e.g. post-eviction)
    mocks.recordWorkSession.mockResolvedValueOnce({
      channelId: "wt-evicted",
      ownerUserId: "owner-1",
      title: "Evicted",
      projectId: null,
      machineId: "mach-1",
      cwd: "/repo",
      gitBranch: "main",
      runtime: "codex",
      model: "gpt-5.4",
      effort: "high",
      status: "running",
      activeTurnId: "turn-ev-1",
      lastError: null,
      lastMessageAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:05.000Z",
    })
    await handleWorkUplinkFrame(ctx, {
      type: "work:session",
      channelId: "wt-evicted",
      turnId: "turn-ev-1",
      sessionPhase: "running",
    }, identity, ws)
    const evictedLiveRes = await handleMachineWorkFetch(
      ctx,
      new Request("http://internal/work/live?channelId=wt-evicted"),
      new URL("http://internal/work/live?channelId=wt-evicted"),
      forward,
    )
    expect(await evictedLiveRes?.json()).toMatchObject({
      live: {
        channelId: "wt-evicted",
        turnId: "turn-ev-1",
        sessionPhase: "running",
      },
    })

    // 3. Cold-start work:stream recovery on wt-a is NOT aborted by work:send on wt-other
    let resolveLookup!: (row: Record<string, unknown>) => void
    mocks.getWorkThreadByChannelId.mockImplementationOnce(
      () => new Promise((resolve) => { resolveLookup = resolve }),
    )
    const streamPromise = handleWorkUplinkFrame(ctx, {
      type: "work:stream",
      channelId: "wt-a",
      turnId: "turn-a-1",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Isolated stream" },
    }, identity, ws)

    await handleMachineWorkFetch(ctx, new Request("http://internal/work/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "work:send",
        channelId: "wt-other",
        turnId: "turn-other-1",
        cwd: "/repo",
        runtime: "codex",
        model: null,
        effort: null,
        externalSessionId: null,
        prompt: "Unrelated thread",
      }),
    }), new URL("http://internal/work/command"), forward)

    resolveLookup({
      channelId: "wt-a",
      ownerUserId: "owner-1",
      machineId: "mach-1",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "medium",
      activeTurnId: "turn-a-1",
      updatedAt: "2026-01-01T00:00:10.000Z",
    })
    await streamPromise

    const liveARes = await handleMachineWorkFetch(
      ctx,
      new Request("http://internal/work/live?channelId=wt-a"),
      new URL("http://internal/work/live?channelId=wt-a"),
      forward,
    )
    expect(await liveARes?.json()).toMatchObject({
      live: {
        channelId: "wt-a",
        turnId: "turn-a-1",
        streamSeq: 0,
        blocks: [{ kind: "text", text: "Isolated stream" }],
      },
    })
  })

  it("rolls back liveTurns on offline work:send, seeds liveTurns on cold work:waiting_input, stops mid-emit recovery on session_close, and clamps oversized broadcasts", async () => {
    const ctx = makeContext()
    const ws = makeMockMachineWs()

    // 1. Offline work:send (forward returns sent: 0) rolls back liveTurns and dispatchedTurns
    const offlineForward = vi.fn(() => ({ sent: 0, unsupported: 0 }))
    const offlineRes = await handleMachineWorkFetch(ctx, new Request("http://internal/work/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "work:send",
        channelId: "wt-offline-send",
        turnId: "turn-off-1",
        cwd: "/repo",
        runtime: "claude",
        model: "claude-sonnet-4-6",
        effort: "medium",
        externalSessionId: null,
        prompt: "Offline prompt",
      }),
    }), new URL("http://internal/work/command"), offlineForward)
    expect(await offlineRes?.json()).toEqual({ sent: 0, unsupported: 0 })
    expect(ctx.workState!.liveTurns.has("wt-offline-send")).toBe(false)
    expect(ctx.workState!.dispatchedTurns.has("wt-offline-send")).toBe(false)

    // 2. Cold-start work:waiting_input seeds liveTurns when DO had no entry yet
    const pendingInput = {
      requestId: "req-cold-1",
      turnId: "turn-cold-wait",
      kind: "approval" as const,
      title: "Run check?",
      options: [{ id: "approve", label: "Approve", style: "primary" as const }],
      createdAt: "2026-01-01T00:00:05.000Z",
    }
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce({
      channelId: "wt-cold-wait",
      ownerUserId: "owner-1",
      title: "Cold wait",
      projectId: null,
      machineId: "mach-1",
      cwd: "/repo",
      gitBranch: "main",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "medium",
      status: "waiting_input",
      activeTurnId: "turn-cold-wait",
      lastError: null,
      lastMessageAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:05.000Z",
    })
    await handleWorkUplinkFrame(ctx, {
      type: "work:waiting_input",
      channelId: "wt-cold-wait",
      turnId: "turn-cold-wait",
      pendingInput,
    }, identity, ws)
    expect(ctx.workState!.liveTurns.get("wt-cold-wait")).toMatchObject({
      channelId: "wt-cold-wait",
      turnId: "turn-cold-wait",
      sessionPhase: "waiting_input",
      pendingInput,
    })

    // 3. Mid-emit work:session_close aborts remaining cold-start work:stream broadcasts cleanly
    mocks.notify.mockClear()
    let resolveColdLookup!: (row: Record<string, unknown>) => void
    mocks.getWorkThreadByChannelId.mockImplementationOnce(
      () => new Promise((resolve) => { resolveColdLookup = resolve }),
    )
    const forward = vi.fn(() => ({ sent: 1, unsupported: 0 }))
    let emitCount = 0
    mocks.notify.mockImplementation(async () => {
      emitCount += 1
      if (emitCount === 1) {
        await handleMachineWorkFetch(ctx, new Request("http://internal/work/command", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "work:session_close", channelId: "wt-abort-emit" }),
        }), new URL("http://internal/work/command"), forward)
      }
    })
    const s0 = handleWorkUplinkFrame(ctx, {
      type: "work:stream",
      channelId: "wt-abort-emit",
      turnId: "turn-abort-1",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "first" },
    }, identity, ws)
    const s1 = handleWorkUplinkFrame(ctx, {
      type: "work:stream",
      channelId: "wt-abort-emit",
      turnId: "turn-abort-1",
      streamSeq: 1,
      patch: { op: "text_delta", blockIndex: 0, text: "second" },
    }, identity, ws)
    resolveColdLookup({
      channelId: "wt-abort-emit",
      ownerUserId: "owner-1",
      machineId: "mach-1",
      runtime: "claude",
      model: null,
      effort: null,
      activeTurnId: "turn-abort-1",
      updatedAt: "2026-01-01T00:00:10.000Z",
    })
    await Promise.all([s0, s1])
    expect(emitCount).toBe(1)

    // 4. Broadcast size-clamping fallbacks: slimEmbed, assistant content truncation, and user content truncation
    mocks.notify.mockReset()
    const profile = {
      id: "owner-1",
      name: "Owner",
      discriminator: "0001",
      avatar: null,
      avatarVersion: 0,
    }
    await broadcastAssistantWorkMessage(ctx, "owner-1", "wt-big", {
      id: "m-slim",
      channelId: "wt-big",
      seq: 1,
      authorId: "owner-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      content: "Short summary",
      embeds: JSON.stringify([{
        kind: "work_turn",
        turnId: "t-slim",
        runtime: "claude",
        status: "completed",
        blocks: [{ kind: "reasoning", text: "r".repeat(70_000) }],
      }]),
      authorProfile: { resourceProfile: profile },
    })
    expect(mocks.notify).toHaveBeenCalledTimes(1)
    expect(mocks.notify.mock.calls[0]?.[2]).toMatchObject({
      type: "community:message.create",
      message: { id: "m-slim", content: "Short summary" },
    })

    await broadcastAssistantWorkMessage(ctx, "owner-1", "wt-big", {
      id: "m-trunc-assistant",
      channelId: "wt-big",
      seq: 2,
      authorId: "owner-1",
      createdAt: "2026-01-01T00:00:01.000Z",
      content: "a".repeat(70_000),
      embeds: JSON.stringify([{
        kind: "work_turn",
        turnId: "t-trunc",
        runtime: "claude",
        status: "completed",
        blocks: [{ kind: "text", text: "b".repeat(10_000) }],
      }]),
      authorProfile: { resourceProfile: profile },
    })
    expect(mocks.notify).toHaveBeenCalledTimes(2)
    const truncAssistantContent = (mocks.notify.mock.calls[1]?.[2] as { message: { content: string } }).message.content
    expect(truncAssistantContent.length).toBeLessThan(70_000)
    expect(truncAssistantContent.length).toBeGreaterThan(0)

    await broadcastUserWorkMessage(ctx, "owner-1", "wt-big", {
      id: "m-trunc-user",
      channelId: "wt-big",
      seq: 3,
      authorId: "owner-1",
      createdAt: "2026-01-01T00:00:02.000Z",
      content: "u".repeat(70_000),
      authorProfile: { resourceProfile: profile },
    })
    expect(mocks.notify).toHaveBeenCalledTimes(3)
    const truncUserContent = (mocks.notify.mock.calls[2]?.[2] as { message: { content: string } }).message.content
    expect(truncUserContent.length).toBeLessThan(70_000)
    expect(truncUserContent.length).toBeGreaterThan(0)
  })

  it("ignores late skipDaemonForward work:send seed when turnId already finished via work:turn_done", async () => {
    const ctx = makeContext()
    const ws = makeMockMachineWs()
    const forward = vi.fn(() => ({ sent: 1, unsupported: 0 }))
    const profile = {
      id: "owner-1",
      name: "Owner",
      discriminator: "0001",
      avatar: null,
      avatarVersion: 0,
    }
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: {
        channelId: "wt-fast-local",
        ownerUserId: "owner-1",
        title: "Fast local",
        projectId: null,
        machineId: "mach-1",
        cwd: "/repo",
        gitBranch: "main",
        runtime: "claude",
        model: "claude-sonnet-4-6",
        effort: "medium",
        externalSessionId: null,
        pinnedAt: null,
        archivedAt: null,
        lastUsage: null,
        status: "idle" as const,
        activeTurnId: null,
        lastError: null,
        queuedPrompts: [],
        lastMessageAt: "2026-01-01T00:00:01.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:01.000Z",
      },
      message: {
        id: "m-fast-done",
        channelId: "wt-fast-local",
        seq: 2,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:01.000Z",
        content: "Instant reply",
        embeds: JSON.stringify([{ kind: "work_turn", turnId: "turn-fast-done", runtime: "claude", status: "completed", blocks: [] }]),
        authorProfile: { resourceProfile: profile },
      },
    })

    // 1. Daemon reports work:turn_done BEFORE the delayed cloud skipDaemonForward seed arrives
    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-fast-local",
      turnId: "turn-fast-done",
      status: "completed",
      finalText: "Instant reply",
      blocks: [{ kind: "text", text: "Instant reply" }],
    }, identity, ws)

    // 2. Late skipDaemonForward work:send seed arrives -> MUST NOT resurrect liveTurns or dispatchedTurns
    const lateSeedRes = await handleMachineWorkFetch(ctx, new Request("http://internal/work/command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "work:send",
        channelId: "wt-fast-local",
        turnId: "turn-fast-done",
        cwd: "/repo",
        runtime: "claude",
        model: "claude-sonnet-4-6",
        effort: "medium",
        externalSessionId: null,
        prompt: "Instant prompt",
        skipDaemonForward: true,
      }),
    }), new URL("http://internal/work/command"), forward)

    expect(await lateSeedRes?.json()).toEqual({ sent: 0, unsupported: 0, skipped: true })
    expect(forward).not.toHaveBeenCalled()
    expect(ctx.workState!.liveTurns.has("wt-fast-local")).toBe(false)
    expect(ctx.workState!.dispatchedTurns.has("wt-fast-local")).toBe(false)
  })

  it("emits community:unread.bump on work:turn_done (passive), work:waiting_input, local reconcile, and work:reconcile transitions", async () => {
    const ctx = makeContext()
    const baseThread = {
      channelId: "wt-bump",
      ownerUserId: "owner-1",
      title: "Bump test",
      projectId: null,
      machineId: "mach-1",
      cwd: "/repo",
      gitBranch: "main",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: null,
      externalSessionId: "sess-1",
      pinnedAt: null,
      archivedAt: null,
      queuedPrompts: [],
      lastUsage: null,
      status: "idle" as const,
      activeTurnId: null,
      lastError: null,
      lastMessageAt: "2026-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }
    const baseMsg = {
      id: "msg-bump-1",
      channelId: "wt-bump",
      seq: 3,
      authorId: "owner-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      content: "Finished",
      embeds: JSON.stringify([{ kind: "work_turn", turnId: "t-1", runtime: "claude", status: "completed", blocks: [] }]),
      authorProfile: {
        resourceProfile: { id: "owner-1", name: "Owner", discriminator: "0001", avatar: null, avatarVersion: 0 },
      },
    }

    // 1. Fresh work:turn_done -> passive community:unread.bump
    mocks.completeWorkTurn.mockResolvedValueOnce({ isDuplicate: false, thread: baseThread, message: baseMsg })
    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-bump",
      turnId: "t-1",
      status: "completed",
      finalText: "Finished",
      blocks: [],
    }, identity)
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", {
      type: "community:unread.bump",
      userId: "owner-1",
      channelId: "wt-bump",
      passive: true,
    })

    // 2. Duplicate work:turn_done -> NO unread.bump
    mocks.notify.mockClear()
    mocks.completeWorkTurn.mockResolvedValueOnce({ isDuplicate: true, thread: baseThread, message: baseMsg })
    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-bump",
      turnId: "t-1",
      status: "completed",
      finalText: "Finished",
      blocks: [],
    }, identity)
    expect(mocks.notify).not.toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:unread.bump",
    }))

    // 3. Local-win reconcileUnsyncedLocalWorkTurn with assistantMessage -> passive community:unread.bump
    mocks.notify.mockClear()
    mocks.completeWorkTurn.mockResolvedValueOnce(null)
    mocks.reconcileUnsyncedLocalWorkTurn.mockResolvedValueOnce({
      alreadyPersisted: false,
      thread: baseThread,
      userMessage: { ...baseMsg, id: "msg-local-u", seq: 4, embeds: null },
      assistantMessage: { ...baseMsg, id: "msg-local-a", seq: 5 },
    })
    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-bump",
      turnId: "t-local",
      status: "completed",
      finalText: "Local done",
      blocks: [],
      localOrigin: { prompt: "hi", clientNonce: "n-local" },
    }, identity)
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", {
      type: "community:unread.bump",
      userId: "owner-1",
      channelId: "wt-bump",
      passive: true,
    })

    // 4. work:waiting_input (enter AND clear) -> non-passive community:unread.bump
    mocks.notify.mockClear()
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce({
      ...baseThread,
      status: "waiting_input",
      activeTurnId: "t-wait",
    })
    await handleWorkUplinkFrame(ctx, {
      type: "work:waiting_input",
      channelId: "wt-bump",
      turnId: "t-wait",
      pendingInput: {
        requestId: "req-1",
        turnId: "t-wait",
        kind: "approval",
        title: "Run bash",
        options: [{ id: "allow", label: "Allow" }],
        createdAt: "2026-01-01T00:00:01.000Z",
      },
    }, identity)
    const enterBump = mocks.notify.mock.calls.find(
      ([, , payload]) => (payload as { type?: string }).type === "community:unread.bump",
    )?.[2]
    expect(enterBump).toEqual({
      type: "community:unread.bump",
      userId: "owner-1",
      channelId: "wt-bump",
    })

    mocks.notify.mockClear()
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce({
      ...baseThread,
      status: "running",
      activeTurnId: "t-wait",
    })
    await handleWorkUplinkFrame(ctx, {
      type: "work:waiting_input",
      channelId: "wt-bump",
      turnId: "t-wait",
      pendingInput: null,
    }, identity)
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", {
      type: "community:unread.bump",
      userId: "owner-1",
      channelId: "wt-bump",
    })

    // 5. work:reconcile with attentionChangedChannelIds -> non-passive community:unread.bump
    mocks.notify.mockClear()
    mocks.reconcileMachineWorkThreads.mockResolvedValueOnce({
      reconciledActive: [],
      reconciledFailed: [{ ...baseThread, status: "failed", activeTurnId: null }],
      attentionChangedChannelIds: ["wt-bump"],
    })
    await handleWorkUplinkFrame(ctx, {
      type: "work:reconcile",
      activeTurns: [],
    }, identity)
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", {
      type: "community:unread.bump",
      userId: "owner-1",
      channelId: "wt-bump",
    })

    // 6. Local reconcile broadcasts READ_STATE_ADVANCED when userMessage carries readStateRevision,
    // and clearing a waiting_input turn emits non-passive UNREAD_BUMP even when assistantMessage is null
    mocks.notify.mockClear()
    ctx.workState!.liveTurns.set("wt-bump", {
      channelId: "wt-bump",
      turnId: "t-clear-wait",
      runtime: "claude",
      streamSeq: 1,
      blocks: [],
      startedAt: "2026-01-01T00:00:00.000Z",
      pendingInput: {
        requestId: "req-clear",
        turnId: "t-clear-wait",
        kind: "approval",
        title: "Approve",
        options: [{ id: "allow", label: "Allow" }],
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    })
    mocks.completeWorkTurn.mockResolvedValueOnce(null)
    mocks.reconcileUnsyncedLocalWorkTurn.mockResolvedValueOnce({
      alreadyPersisted: false,
      thread: baseThread,
      userMessage: { ...baseMsg, id: "msg-local-rev", seq: 6, embeds: null, readStateRevision: 12 },
      assistantMessage: null,
    })
    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-bump",
      turnId: "t-clear-wait",
      status: "interrupted",
      finalText: "",
      blocks: [],
      localOrigin: { prompt: "hi", clientNonce: "n-clear" },
    }, identity)
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", {
      type: "community:read_state.advanced",
      revision: 12,
      inboxChanged: true,
    })
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", {
      type: "community:unread.bump",
      userId: "owner-1",
      channelId: "wt-bump",
    })

    // 7. DO cold-wake (empty liveTurns/dispatchedTurns): D1 wasWaitingInput: true still emits non-passive UNREAD_BUMP
    mocks.notify.mockClear()
    ctx.workState!.liveTurns.clear()
    ctx.workState!.dispatchedTurns.clear()
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: baseThread,
      message: { ...baseMsg, id: "msg-cold-done", seq: 7 },
      wasWaitingInput: true,
    })
    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-bump",
      turnId: "t-cold-wait",
      status: "completed",
      finalText: "Done after DO cold wake",
      blocks: [],
    }, identity)
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", {
      type: "community:unread.bump",
      userId: "owner-1",
      channelId: "wt-bump",
    })
  })

  it("tracks work:stream 64 KiB cap incrementally without re-stringifying full blocks per delta", async () => {
    const ctx = makeContext()
    ctx.workState!.liveTurns.set("wt-cap", {
      channelId: "wt-cap",
      turnId: "turn-cap",
      runtime: "claude",
      model: null,
      effort: null,
      streamSeq: -1,
      blocks: [],
      startedAt: "2026-01-01T00:00:00.000Z",
    })
    const stringifySpy = vi.spyOn(JSON, "stringify")
    for (let i = 0; i < 40; i += 1) {
      await handleWorkUplinkFrame(ctx, {
        type: "work:stream",
        channelId: "wt-cap",
        turnId: "turn-cap",
        streamSeq: i,
        patch: { op: "text_delta", blockIndex: 0, text: `tok_${i}_"\n` },
      }, identity)
    }
    const fullBlocksStringifies = stringifySpy.mock.calls.filter(
      ([arg]) => Array.isArray(arg) && arg.length > 0 && typeof (arg[0] as { kind?: unknown })?.kind === "string",
    )
    expect(fullBlocksStringifies).toHaveLength(0)
    expect(ctx.workState!.liveTurns.get("wt-cap")!.blocks).toHaveLength(1)
    stringifySpy.mockRestore()
  })

  it("auto-enrolls and wakes only mentioned owner bots on work:turn_done, fans out MESSAGE_CREATE to enrolled members, forwards cleanupScratch on session_close, and cleans deleted threads on work:reconcile", async () => {
    const ctx = makeContext()
    const sentFrames: string[] = []
    const ws = makeMockMachineWs({ sentFrames })

    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: {
        channelId: "wt-bot-1",
        ownerUserId: "owner-1",
        title: "Handoff",
        projectId: null,
        machineId: "mach-1",
        cwd: "/repo",
        gitBranch: "main",
        runtime: "claude",
        model: null,
        effort: null,
        status: "idle",
        activeTurnId: null,
        lastError: null,
        lastMessageAt: "2026-12-15T00:00:01.000Z",
        createdAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:01.000Z",
      },
      message: {
        id: "msg-agent-1",
        seq: 2,
        authorId: "owner-1",
        createdAt: "2026-12-15T00:00:01.000Z",
        content: "Looping in @Claudette#4567 to review this patch.",
        embeds: JSON.stringify([{ kind: "work_turn", turnId: "t-1", runtime: "claude", status: "completed", blocks: [] }]),
        authorProfile: {
          resourceProfile: {
            id: "owner-1",
            name: "Gus",
            discriminator: "1813",
            avatar: null,
            avatarVersion: 0,
          },
        },
      },
    })
    mocks.enrollAndExtractOwnerBotMentions.mockResolvedValueOnce({
      mentionedBotUserIds: ["bot-claudette"],
      ownerBots: [{ id: "bot-claudette", userId: "bot-claudette", name: "Claudette", discriminator: "4567" }],
      ownerBotHandles: ["Claudette#4567"],
    })
    mocks.findWakeCandidates.mockResolvedValueOnce([
      {
        botUserId: "bot-claudette",
        name: "Claudette",
        discriminator: "4567",
        ownerUserId: "owner-1",
        machineId: "mach-1",
        runtime: "claude",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
      },
      {
        botUserId: "bot-unmentioned",
        name: "Silent",
        discriminator: "9999",
        ownerUserId: "owner-1",
        machineId: "mach-1",
        runtime: "claude",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
      },
    ])

    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-bot-1",
      turnId: "t-1",
      status: "completed",
      finalText: "Looping in @Claudette#4567 to review this patch.",
      blocks: [],
    }, identity, ws)

    expect(mocks.enrollAndExtractOwnerBotMentions).toHaveBeenCalledWith(expect.anything(), {
      channelId: "wt-bot-1",
      ownerUserId: "owner-1",
      messageId: "msg-agent-1",
      content: "Looping in @Claudette#4567 to review this patch.",
    })
    // Owner receives MESSAGE_CREATE; bot receives mention-only agent:wake with canonical /.work/<id> ref
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({ type: "community:message.create", channelId: "wt-bot-1" }), expect.any(String))
    expect(sentFrames).toHaveLength(1)
    expect(JSON.parse(sentFrames[0]!)).toMatchObject({
      type: "agent:wake",
      agentId: "bot-claudette",
      unreadNotice: {
        kind: "unread_notice",
        channel: "/.work/wt-bot-1",
        latestSeq: 2,
        channelId: "wt-bot-1",
      },
    })

    // Trailing-text-only mention scan: narration before tool_call MUST NOT wake; text after last tool_call DOES wake; failed turn MUST NOT wake
    mocks.enrollAndExtractOwnerBotMentions.mockClear()
    sentFrames.length = 0
    const baseThread = {
      channelId: "wt-bot-1",
      ownerUserId: "owner-1",
      title: "Handoff",
      projectId: null,
      machineId: "mach-1",
      cwd: "/repo",
      gitBranch: "main",
      runtime: "claude",
      model: null,
      effort: null,
      status: "idle" as const,
      activeTurnId: null,
      lastError: null,
      lastMessageAt: "2026-12-15T00:00:02.000Z",
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:02.000Z",
    }
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: baseThread,
      message: {
        id: "msg-agent-narration",
        seq: 3,
        authorId: "owner-1",
        createdAt: "2026-12-15T00:00:02.000Z",
        content: "checking @Claudette#4567\nall done",
        embeds: "[]",
      },
    })
    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-bot-1",
      turnId: "t-narration",
      status: "completed",
      finalText: "checking @Claudette#4567\nall done",
      blocks: [
        { kind: "text", text: "checking @Claudette#4567" },
        { kind: "tool_call", callId: "c1", name: "Bash", category: "command", status: "completed" },
        { kind: "text", text: "all done" },
      ],
    }, identity, ws)
    expect(mocks.enrollAndExtractOwnerBotMentions).not.toHaveBeenCalled()
    expect(sentFrames).toHaveLength(0)

    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: baseThread,
      message: {
        id: "msg-agent-failed",
        seq: 4,
        authorId: "owner-1",
        createdAt: "2026-12-15T00:00:03.000Z",
        content: "@Claudette#4567 crashed",
        embeds: "[]",
      },
    })
    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-bot-1",
      turnId: "t-failed",
      status: "failed",
      error: "boom",
      finalText: "@Claudette#4567 crashed",
      blocks: [{ kind: "text", text: "@Claudette#4567 crashed" }],
    }, identity, ws)
    expect(mocks.enrollAndExtractOwnerBotMentions).not.toHaveBeenCalled()
    expect(sentFrames).toHaveLength(0)

    // Enrolled bot with explicit level='all' IS woken on non-mention work:turn_done, while default 'mentions' bot is NOT
    mocks.listWorkThreadAllNotifyBotIds.mockResolvedValueOnce(["bot-unmentioned"])
    mocks.findWakeCandidates.mockResolvedValueOnce([
      {
        botUserId: "bot-claudette",
        name: "Claudette",
        discriminator: "4567",
        ownerUserId: "owner-1",
        machineId: "mach-1",
        runtime: "claude",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
      },
      {
        botUserId: "bot-unmentioned",
        name: "Silent",
        discriminator: "9999",
        ownerUserId: "owner-1",
        machineId: "mach-1",
        runtime: "claude",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
      },
    ])
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: baseThread,
      message: {
        id: "msg-agent-all-notify",
        seq: 5,
        authorId: "owner-1",
        createdAt: "2026-12-15T00:00:03.000Z",
        content: "Turn completed with no mentions.",
        embeds: "[]",
      },
    })
    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-bot-1",
      turnId: "t-all-notify",
      status: "completed",
      finalText: "Turn completed with no mentions.",
      blocks: [{ kind: "text", text: "Turn completed with no mentions." }],
    }, identity, ws)
    expect(mocks.enrollAndExtractOwnerBotMentions).not.toHaveBeenCalled()
    expect(sentFrames).toHaveLength(1)
    expect(JSON.parse(sentFrames[0]!)).toMatchObject({
      type: "agent:wake",
      agentId: "bot-unmentioned",
      unreadNotice: {
        kind: "unread_notice",
        channel: "/.work/wt-bot-1",
        latestSeq: 5,
        channelId: "wt-bot-1",
      },
    })
    sentFrames.length = 0

    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: baseThread,
      message: {
        id: "msg-agent-trailing",
        seq: 5,
        authorId: "owner-1",
        createdAt: "2026-12-15T00:00:04.000Z",
        content: "checking\n@Claudette#4567 please take over",
        embeds: "[]",
      },
    })
    mocks.enrollAndExtractOwnerBotMentions.mockResolvedValueOnce({
      mentionedBotUserIds: ["bot-claudette"],
      ownerBots: [{ id: "bot-claudette", userId: "bot-claudette", name: "Claudette", discriminator: "4567" }],
      ownerBotHandles: ["Claudette#4567"],
    })
    mocks.findWakeCandidates.mockResolvedValueOnce([
      {
        botUserId: "bot-claudette",
        name: "Claudette",
        discriminator: "4567",
        ownerUserId: "owner-1",
        machineId: "mach-1",
        runtime: "claude",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
      },
    ])
    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-bot-1",
      turnId: "t-trailing",
      status: "completed",
      finalText: "checking\n@Claudette#4567 please take over",
      blocks: [
        { kind: "text", text: "checking" },
        { kind: "tool_call", callId: "c2", name: "Bash", category: "command", status: "completed" },
        { kind: "text", text: "@Claudette#4567 please take over" },
      ],
    }, identity, ws)
    expect(mocks.enrollAndExtractOwnerBotMentions).toHaveBeenCalledWith(expect.anything(), {
      channelId: "wt-bot-1",
      ownerUserId: "owner-1",
      messageId: "msg-agent-trailing",
      content: "@Claudette#4567 please take over",
    })
    expect(sentFrames).toHaveLength(1)

    // work:session_close forwards cleanupScratch: true
    const forwarded: string[] = []
    await handleMachineWorkFetch(
      ctx,
      new Request("http://internal/work/command", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "work:session_close", channelId: "wt-bot-1", cleanupScratch: true }),
      }),
      new URL("http://internal/work/command"),
      (frame) => {
        forwarded.push(frame)
        return { sent: 1, unsupported: 0 }
      },
    )
    expect(JSON.parse(forwarded[0]!)).toEqual({
      type: "work:session_close",
      channelId: "wt-bot-1",
      cleanupScratch: true,
    })

    // Offline delete convergence on work:reconcile emits work:session_close { cleanupScratch: true }
    sentFrames.length = 0
    mocks.reconcileMachineWorkThreads.mockResolvedValueOnce({
      reconciledFailed: [],
      reconciledActive: [],
      attentionChangedChannelIds: [],
    })
    mocks.listExistingWorkThreadChannelIds.mockResolvedValueOnce(new Set(["wt-alive"]))
    await handleWorkUplinkFrame(ctx, {
      type: "work:reconcile",
      activeTurns: [],
      warmChannelIds: ["wt-alive", "wt-deleted-offline"],
    }, identity, ws)
    expect(sentFrames.map((s) => JSON.parse(s))).toEqual([
      { type: "work:session_close", channelId: "wt-deleted-offline", cleanupScratch: true },
    ])
  })

  it("P1-8 & P2: wakes @mentions on reconciledLocal user messages & queued follow-ups (with ownerHandle/sender), skips level='nothing' bots, and skips typing when no socket is open", async () => {
    const sentFrames: string[] = []
    const ws = makeMockMachineWs({ sentFrames, authenticated: true })
    const ctx = makeContext()
    ;(ctx as unknown as { ctx?: { getWebSockets: () => WebSocket[] } }).ctx = { getWebSockets: () => [ws] }

    // 1. Reconciled local userMessage with @Claudette#4567 + queued follow-up with @Helper#8674
    const baseThread = {
      channelId: "wt-q-1",
      ownerUserId: "owner-1",
      machineId: "mach-1",
      title: "Queue test",
      cwd: "/repo",
      gitBranch: "main",
      runtime: "claude" as const,
      model: null,
      effort: null,
      externalSessionId: "sess-q1",
      status: "idle" as const,
      activeTurnId: null,
      lastError: null,
      archivedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:02.000Z",
      queuedPrompts: [{ id: "qp-1", content: "@Helper#8674 check queued", createdAt: "2026-01-01T00:00:01.000Z" }],
    }
    const ownerProfile = {
      resourceProfile: { id: "owner-1", name: "Gus", discriminator: "1813", avatar: null, avatarVersion: 0 },
    }
    mocks.completeWorkTurn.mockResolvedValueOnce(null)
    mocks.reconcileUnsyncedLocalWorkTurn.mockResolvedValueOnce({
      alreadyPersisted: false,
      wasWaitingInput: false,
      thread: baseThread,
      userAttachments: [],
      userMessage: {
        id: "msg-local-u1",
        seq: 1,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:00.000Z",
        content: "@Claudette#4567 local prompt",
        clientNonce: "nonce-u1",
        authorProfile: ownerProfile,
      },
      assistantMessage: {
        id: "msg-local-a1",
        seq: 2,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:01.000Z",
        content: "Done without mentions",
        authorProfile: ownerProfile,
      },
    })
    mocks.popAndStartQueuedWorkTurn.mockResolvedValueOnce({
      thread: { ...baseThread, status: "running", activeTurnId: "turn-next", queuedPrompts: [] },
      prompt: { id: "qp-1", content: "@Helper#8674 check queued", createdAt: "2026-01-01T00:00:01.000Z" },
      message: {
        id: "msg-queued-u2",
        seq: 3,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:02.000Z",
        content: "@Helper#8674 check queued",
        authorProfile: ownerProfile,
      },
    })
    // Local userMessage mentions bot-claudette (muted: level='nothing' -> must be skipped!)
    // Queued prompt mentions bot-helper (active -> must be woken!)
    mocks.enrollAndExtractOwnerBotMentions
      .mockResolvedValueOnce({
        mentionedBotUserIds: ["bot-claudette"],
        ownerBots: [],
        ownerBotHandles: ["Claudette#4567"],
      })
      .mockResolvedValueOnce({
        mentionedBotUserIds: ["bot-helper"],
        ownerBots: [],
        ownerBotHandles: ["Helper#8674"],
      })
    mocks.listWorkThreadAllNotifyBotIds.mockResolvedValue([])
    mocks.findWakeCandidates
      .mockResolvedValueOnce([{
        botUserId: "bot-claudette", name: "Claudette", discriminator: "4567", ownerUserId: "owner-1",
        machineId: "mach-1", runtime: "claude", modelName: null, reasoningEffort: null, runtimeConfigRevision: 1,
      }])
      .mockResolvedValueOnce([{
        botUserId: "bot-helper", name: "Helper", discriminator: "8674", ownerUserId: "owner-1",
        machineId: "mach-1", runtime: "claude", modelName: null, reasoningEffort: null, runtimeConfigRevision: 1,
      }])
    mocks.loadNotificationSettingLookupsForUsers
      .mockResolvedValueOnce(new Map([["bot-claudette", { byChannelId: new Map([["wt-q-1", "nothing"]]), byServerId: new Map() }]]))
      .mockResolvedValueOnce(new Map([["bot-helper", { byChannelId: new Map([["wt-q-1", "mentions"]]), byServerId: new Map() }]]))

    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-q-1",
      turnId: "turn-local-1",
      status: "completed",
      finalText: "Done without mentions",
      blocks: [{ kind: "text", text: "Done without mentions" }],
      localOrigin: { prompt: "@Claudette#4567 local prompt", clientNonce: "nonce-u1" },
    }, identity, ws)

    const parsed = sentFrames.map((s) => JSON.parse(s) as Record<string, unknown>)
    // Muted bot-claudette was NOT woken; queued bot-helper WAS woken; queued work:send carries ownerHandle + sender!
    const wakes = parsed.filter((f) => f.type === "agent:wake")
    expect(wakes).toHaveLength(1)
    expect(wakes[0]?.agentId).toBe("bot-helper")
    const queuedSend = parsed.find((f) => f.type === "work:send")
    expect(queuedSend).toMatchObject({
      channelId: "wt-q-1",
      prompt: "@Helper#8674 check queued",
      ownerHandle: "Gus#1813",
      sender: { role: "owner", handle: "Gus#1813" },
    })
    expect(WorkHostCommandSchema.safeParse(queuedSend).success).toBe(true)

    // 1b. Queued follow-up with missing/blank owner profile omits ownerHandle & sender and still passes WorkHostCommandSchema
    sentFrames.length = 0
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      wasWaitingInput: false,
      thread: baseThread,
      message: {
        id: "msg-no-prof-a1",
        seq: 3,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:02.000Z",
        content: "Done",
        authorProfile: ownerProfile,
      },
    })
    mocks.popAndStartQueuedWorkTurn.mockResolvedValueOnce({
      thread: { ...baseThread, status: "running", activeTurnId: "turn-next-2", queuedPrompts: [] },
      prompt: { id: "qp-2", content: "follow up without profile", createdAt: "2026-01-01T00:00:02.000Z" },
      message: {
        id: "msg-queued-u3",
        seq: 4,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:02.000Z",
        content: "follow up without profile",
        authorProfile: {
          resourceProfile: { id: "owner-1", name: "   ", discriminator: "1813", avatar: null, avatarVersion: 0 },
        },
      },
    })
    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-q-1",
      turnId: "turn-no-prof-1",
      status: "completed",
      finalText: "Done",
      blocks: [{ kind: "text", text: "Done" }],
    }, identity, ws)
    const blankProfileSend = sentFrames.map((s) => JSON.parse(s) as Record<string, unknown>).find((f) => f.type === "work:send")
    expect(blankProfileSend).toBeDefined()
    expect(blankProfileSend?.ownerHandle).toBeUndefined()
    expect(blankProfileSend?.sender).toBeUndefined()
    expect(WorkHostCommandSchema.safeParse(blankProfileSend).success).toBe(true)

    // 2. Closed socket: broadcastWakeTyping must NOT emit typing when attempted === 0
    mocks.notify.mockClear()
    const closedWs = makeMockMachineWs({ readyState: WebSocket.CLOSED, authenticated: true })
    const closedCtx = makeContext()
    ;(closedCtx as unknown as { ctx?: { getWebSockets: () => WebSocket[] } }).ctx = { getWebSockets: () => [closedWs] }
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      wasWaitingInput: false,
      thread: { ...baseThread, queuedPrompts: [] },
      message: {
        id: "msg-closed-a1",
        seq: 4,
        authorId: "owner-1",
        createdAt: "2026-01-01T00:00:03.000Z",
        content: "@Helper#8674 ping",
        authorProfile: ownerProfile,
      },
    })
    mocks.enrollAndExtractOwnerBotMentions.mockResolvedValueOnce({
      mentionedBotUserIds: ["bot-helper"],
      ownerBots: [],
      ownerBotHandles: ["Helper#8674"],
    })
    mocks.findWakeCandidates.mockResolvedValueOnce([{
      botUserId: "bot-helper", name: "Helper", discriminator: "8674", ownerUserId: "owner-1",
      machineId: "mach-1", runtime: "claude", modelName: null, reasoningEffort: null, runtimeConfigRevision: 1,
    }])
    mocks.loadNotificationSettingLookupsForUsers.mockResolvedValueOnce(
      new Map([["bot-helper", { byChannelId: new Map(), byServerId: new Map() }]]),
    )
    await handleWorkUplinkFrame(closedCtx, {
      type: "work:turn_done",
      channelId: "wt-q-1",
      turnId: "turn-closed-1",
      status: "completed",
      finalText: "@Helper#8674 ping",
      blocks: [{ kind: "text", text: "@Helper#8674 ping" }],
    }, identity, closedWs)
    const typingCalls = mocks.notify.mock.calls.filter((call) => {
      const payload = call[2] as { type?: string } | undefined
      return payload?.type === "community:typing.start"
    })
    expect(typingCalls).toHaveLength(0)
  })

  it("records malformed outbound work:* frames in outboundFrameErrors even when ws.send is wrapped in try/catch", () => {
    const badFrame = JSON.stringify({
      type: "work:send",
      channelId: "wt-q-1",
      turnId: "turn-bad-1",
      cwd: "/repo",
      runtime: "claude",
      model: null,
      effort: null,
      externalSessionId: null,
      prompt: "hi",
      sender: { role: "owner", handle: "" },
    })
    expect(validateOutboundWorkFrame(badFrame)).toMatch(/invalid outbound work:send frame/)
    expect(validateOutboundWorkFrame(JSON.stringify({ type: "agent:wake", agentId: "bot-1" }))).toBeNull()

    // Simulate machine-work.ts try/catch around a throwing ws.send: schema failure MUST survive catch!
    const guardedThrowingWs = makeMockMachineWs({
      onSend: () => { throw new Error("socket closed mid-write") },
    })
    let caughtError: unknown = null
    try {
      guardedThrowingWs.send(badFrame)
    } catch (err) {
      caughtError = err
    }
    expect(caughtError).toBeInstanceOf(Error)
    expect((caughtError as Error).message).toBe("socket closed mid-write")
    expect(outboundFrameErrors).toEqual([expect.stringMatching(/invalid outbound work:send frame/)])
    outboundFrameErrors = []
  })
})
