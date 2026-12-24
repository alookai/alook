import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { WorkHostCommandSchema } from "@alook/shared"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"
import {
  buildAssistantWorkMessageEvent,
  buildUserWorkMessageEvent,
  type BroadcastableWorkMessage,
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
  getActiveDoNamesForMachine: vi.fn(),
  getActiveDoNamesForMachines: vi.fn(),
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
      communityMachine: {
        ...mod.queries.communityMachine,
        getActiveDoNamesForMachine: mocks.getActiveDoNamesForMachine,
        getActiveDoNamesForMachines: mocks.getActiveDoNamesForMachines,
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

const T0 = "2026-01-01T00:00:00.000Z"

const OWNER_PROFILE: NonNullable<BroadcastableWorkMessage["authorProfile"]> = {
  resourceProfile: {
    id: "owner-1",
    name: "Owner",
    discriminator: "0001",
    avatar: null,
    avatarVersion: 0,
  },
}

const makeAuthorProfile = (overrides: Partial<typeof OWNER_PROFILE.resourceProfile> = {}) => ({
  resourceProfile: { ...OWNER_PROFILE.resourceProfile, ...overrides },
})

function makeThreadRecord(overrides: Record<string, unknown> = {}) {
  return {
    channelId: "wt-1",
    ownerUserId: "owner-1",
    title: "Fix",
    projectId: null,
    machineId: "mach-1",
    cwd: "/repo",
    gitBranch: "main",
    runtime: "claude" as const,
    model: null as string | null,
    effort: null as string | null,
    externalSessionId: null as string | null,
    status: "idle" as const,
    activeTurnId: null as string | null,
    lastError: null as string | null,
    pinnedAt: null as string | null,
    archivedAt: null as string | null,
    queuedPrompts: [] as Array<{ id: string; content: string; createdAt: string }>,
    lastUsage: null,
    lastMessageAt: null as string | null,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  }
}

function makeWorkMessage(
  overrides: Partial<BroadcastableWorkMessage & { channelId: string; readStateRevision?: number }> = {},
) {
  return {
    id: "msg-1",
    channelId: "wt-1",
    seq: 2,
    authorId: "owner-1",
    createdAt: T0,
    content: "Done",
    authorProfile: OWNER_PROFILE as BroadcastableWorkMessage["authorProfile"],
    ...overrides,
  }
}

function makeWorkTurnEmbed(turnId: string, overrides: Record<string, unknown> = {}) {
  return JSON.stringify([
    { kind: "work_turn", turnId, runtime: "claude", status: "completed", blocks: [], ...overrides },
  ])
}

function makeWakeCandidate(botUserId: string, name: string, discriminator: string) {
  return {
    botUserId,
    name,
    discriminator,
    ownerUserId: "owner-1",
    machineId: "mach-1",
    runtime: "claude",
    modelName: null,
    reasoningEffort: null,
    runtimeConfigRevision: 1,
  }
}

function makeDeferred<T = unknown>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

type WorkForward = (frame: string) => { sent: number; unsupported: number }
const defaultForward: WorkForward = () => ({ sent: 1, unsupported: 0 })

function postWorkCommand(
  ctx: WsDurableContext,
  payload: Record<string, unknown>,
  forward: WorkForward = defaultForward,
) {
  const req = new Request("http://internal/work/command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  })
  return handleMachineWorkFetch(ctx, req, new URL(req.url), forward)
}

function postWorkSend(
  ctx: WsDurableContext,
  overrides: Record<string, unknown>,
  forward: WorkForward = defaultForward,
) {
  return postWorkCommand(
    ctx,
    {
      type: "work:send",
      channelId: "wt-1",
      turnId: "turn-1",
      cwd: "/repo",
      runtime: "claude",
      model: null,
      effort: null,
      externalSessionId: null,
      prompt: "hi",
      ...overrides,
    },
    forward,
  )
}

function getWorkLive(
  ctx: WsDurableContext,
  channelId: string,
  forward: WorkForward = () => ({ sent: 0, unsupported: 0 }),
) {
  const req = new Request(`http://internal/work/live?channelId=${channelId}`)
  return handleMachineWorkFetch(ctx, req, new URL(req.url), forward)
}

function makeContext(webSockets?: WebSocket[]): WsDurableContext {
  return {
    ...(webSockets ? { ctx: { getWebSockets: () => webSockets } } : {}),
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
    const res = await postWorkSend(ctx, { model: "claude-sonnet-4-6", effort: "medium" })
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

    const liveRes = await getWorkLive(ctx, "wt-1")
    const liveJson = await liveRes?.json() as { live: { blocks: unknown[]; streamSeq: number } }
    expect(liveJson.live.streamSeq).toBe(1)
    expect(liveJson.live.blocks).toEqual([{ kind: "text", text: "Hello world" }])
  })

  it("awaits work:check_cwd_result and commits finalized turns with message.create + work_thread.updated", async () => {
    const ctx = makeContext()
    const cwdRes = await postWorkCommand(ctx, { type: "work:check_cwd", requestId: "req-1", cwd: "/repo" }, () => {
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
    expect(await cwdRes?.json()).toEqual({ ok: true, exists: true, isGitRepo: true, gitBranch: "main" })

    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: makeThreadRecord({ model: "claude-sonnet-4-6", effort: "medium", externalSessionId: "sess-1", lastMessageAt: T0 }),
      message: makeWorkMessage({
        embeds: makeWorkTurnEmbed("turn-1", { blocks: [{ kind: "text", text: "Done" }] }),
      }),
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
      startedAt: T0,
    })

    await clearWorkStateOnMachineOffline(ctx, identity)
    expect(ctx.workState!.liveTurns.size).toBe(0)

    mocks.reconcileMachineWorkThreads.mockResolvedValueOnce({
      reconciledActive: [makeThreadRecord({ channelId: "wt-1", status: "running", activeTurnId: "turn-1" })],
      reconciledFailed: [makeThreadRecord({ channelId: "wt-dead", status: "failed", lastError: "Session interrupted before completion" })],
    })

    await handleWorkUplinkFrame(ctx, {
      type: "work:reconcile",
      activeTurns: [{
        channelId: "wt-1",
        turnId: "turn-1",
        runtime: "claude",
        streamSeq: 4,
        blocks: [{ kind: "text", text: "still running" }],
        startedAt: T0,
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
      startedAt: T0,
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
    const baseThread = makeThreadRecord({ externalSessionId: "ext-1" })
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce({
      ...baseThread,
      status: "waiting_input",
      activeTurnId: "turn-1",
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
        queuedPrompts: [{ id: "q-1", content: "next step", createdAt: "2026-01-01T00:00:02.000Z" }],
      },
      message: makeWorkMessage({ createdAt: "2026-01-01T00:00:03.000Z", embeds: "[]", authorProfile: null }),
    })
    mocks.popAndStartQueuedWorkTurn.mockResolvedValueOnce({
      thread: { ...baseThread, status: "running", activeTurnId: "turn-2", queuedPrompts: [] },
      prompt: { id: "q-1", content: "next step", createdAt: "2026-01-01T00:00:02.000Z" },
      message: makeWorkMessage({ id: "msg-2", seq: 3, createdAt: "2026-01-01T00:00:04.000Z", content: "next step", authorProfile: null }),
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
    const completeGate = makeDeferred()
    const baseThread = makeThreadRecord({ externalSessionId: "ext-1" })

    mocks.completeWorkTurn.mockImplementationOnce(async () => {
      events.push("complete:start")
      const result = await completeGate.promise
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

    completeGate.resolve({
      isDuplicate: false,
      thread: baseThread,
      message: makeWorkMessage({
        createdAt: "2026-01-01T00:00:01.000Z",
        content: "Finished cleanly",
        embeds: "[]",
        authorProfile: null,
      }),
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
    const baseThread = makeThreadRecord({ model: "claude-sonnet-4-6", effort: "medium", externalSessionId: "ext-1" })

    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: {
        ...baseThread,
        queuedPrompts: [{ id: "q-1", content: "follow up", createdAt: "2026-01-01T00:00:01.000Z" }],
      },
      message: makeWorkMessage({ createdAt: "2026-01-01T00:00:02.000Z", content: "Done T1", embeds: "[]", authorProfile: null }),
    })

    let drainedTurnId = ""
    mocks.popAndStartQueuedWorkTurn.mockImplementationOnce(async (_db, input: { turnId: string }) => {
      drainedTurnId = input.turnId
      return {
        thread: { ...baseThread, status: "running", activeTurnId: input.turnId, queuedPrompts: [] },
        prompt: { id: "q-1", content: "follow up", createdAt: "2026-01-01T00:00:01.000Z" },
        message: makeWorkMessage({ id: "msg-2", seq: 3, createdAt: "2026-01-01T00:00:03.000Z", content: "follow up", authorProfile: null }),
      }
    })

    mocks.reconcileMachineWorkThreads.mockImplementationOnce(
      async (_db, input: { activeTurns: Array<{ channelId: string; turnId: string; waiting?: boolean }> }) => {
        const kept = input.activeTurns.find((t) => t.channelId === "wt-1")
        if (kept) {
          return {
            reconciledActive: [{ ...baseThread, status: "running", activeTurnId: kept.turnId }],
            reconciledFailed: [],
          }
        }
        return {
          reconciledActive: [],
          reconciledFailed: [{ ...baseThread, status: "failed", lastError: "Session interrupted before completion" }],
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
    const res = await postWorkSend(ctx, {
      channelId: "wt-2",
      turnId: "turn-2",
      model: "claude-sonnet-4-6",
      effort: "medium",
      prompt: "fresh prompt after reconnect",
    })
    expect(await res?.json()).toEqual({ sent: 1, unsupported: 0 })

    // Even if T2 already started streaming before stale work:reconcile([]) arrives, preserve blocks.
    await handleWorkUplinkFrame(ctx, {
      type: "work:stream",
      channelId: "wt-2",
      turnId: "turn-2",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Streaming T2..." },
    }, identity)

    const baseThread = makeThreadRecord({ channelId: "wt-2", title: "Fresh", model: "claude-sonnet-4-6", effort: "medium" })
    mocks.reconcileMachineWorkThreads.mockResolvedValueOnce({
      reconciledActive: [{ ...baseThread, status: "running", activeTurnId: "turn-2" }],
      reconciledFailed: [],
    })

    await handleWorkUplinkFrame(ctx, { type: "work:reconcile", activeTurns: [] }, identity)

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
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce({ ...baseThread, status: "waiting_input", activeTurnId: "turn-2" })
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
      reconciledActive: [{ ...baseThread, status: "waiting_input", activeTurnId: "turn-2" }],
      reconciledFailed: [],
    })
    await handleWorkUplinkFrame(ctx, { type: "work:reconcile", activeTurns: [] }, identity)

    expect(mocks.reconcileMachineWorkThreads).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        machineId: "mach-1",
        activeTurns: [{ channelId: "wt-2", turnId: "turn-2", waiting: true }],
      }),
    )
  })

  it("still marks stale turns absent from activeTurns and dispatchedTurns as failed, including after disconnect or overlap reconnect", async () => {
    const ws1 = makeMockMachineWs({ authenticated: true })
    const ws2 = makeMockMachineWs({ authenticated: true })
    const ctx = makeContext([ws1])

    // Dispatch T_old on ws1.
    await postWorkSend(ctx, { channelId: "wt-old", turnId: "turn-old", prompt: "old turn" })
    expect(ctx.workState!.dispatchedTurns.get("wt-old")?.turnId).toBe("turn-old")

    // Overlap reconnect: ws2 arrives before ws1 closes and reports activeTurns: [].
    // T_old was dispatched on ws1, NOT ws2, so ws2 reconcile must NOT protect T_old.
    mocks.reconcileMachineWorkThreads.mockResolvedValueOnce({
      reconciledActive: [],
      reconciledFailed: [makeThreadRecord({ channelId: "wt-old", title: "Old", status: "failed", lastError: "Session interrupted before completion" })],
    })
    await handleWorkUplinkFrame(ctx, { type: "work:reconcile", activeTurns: [] }, identity, ws2)

    expect(mocks.reconcileMachineWorkThreads).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ machineId: "mach-1", activeTurns: [] }),
    )
    expect(ctx.workState!.dispatchedTurns.has("wt-old")).toBe(false)
    expect(ctx.workState!.liveTurns.has("wt-old")).toBe(false)
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:work_thread.updated",
      channelId: "wt-old",
      thread: expect.objectContaining({ status: "failed" }),
    }))

    // Normal offline disconnect also clears dispatchedTurns.
    await postWorkSend(ctx, { channelId: "wt-old", turnId: "turn-old-2", prompt: "before offline" })
    expect(ctx.workState!.dispatchedTurns.has("wt-old")).toBe(true)
    await clearWorkStateOnMachineOffline(ctx, identity)
    expect(ctx.workState!.dispatchedTurns.size).toBe(0)
    expect(ctx.workState!.liveTurns.size).toBe(0)
  })

  it("never wedges subsequent queued work:reconcile when an earlier work:turn_done throws", async () => {
    const ctx = makeContext()
    ctx.workState!.dispatchedTurns.set("wt-err", { turnId: "turn-err", status: "running", sockets: null })
    mocks.completeWorkTurn.mockRejectedValueOnce(new Error("transient D1 timeout"))
    mocks.reconcileMachineWorkThreads.mockResolvedValueOnce({ reconciledActive: [], reconciledFailed: [] })

    const p1 = handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-err",
      turnId: "turn-err",
      status: "completed",
      finalText: "done",
      blocks: [],
    }, identity)
    const p2 = handleWorkUplinkFrame(ctx, { type: "work:reconcile", activeTurns: [] }, identity)

    await expect(p1).rejects.toThrow("transient D1 timeout")
    await expect(p2).resolves.toBe(true)
    expect(ctx.workState!.dispatchedTurns.has("wt-err")).toBe(false)
    expect(mocks.reconcileMachineWorkThreads).toHaveBeenCalledTimes(1)
  })

  it("does not clobber a turn dispatched while reconcileMachineWorkThreads is in flight", async () => {
    const ctx = makeContext()
    const reconcileGate = makeDeferred()
    mocks.reconcileMachineWorkThreads.mockImplementationOnce(() => reconcileGate.promise)

    const reconcilePromise = handleWorkUplinkFrame(ctx, { type: "work:reconcile", activeTurns: [] }, identity)

    await Promise.resolve()
    await Promise.resolve()

    // While reconcileMachineWorkThreads is awaiting D1, a fresh work:send(T_new) arrives for wt-1.
    await postWorkSend(ctx, { turnId: "turn-new", prompt: "new prompt during reconcile" })

    // Reconcile resolves with an older failed result for wt-1.
    reconcileGate.resolve({
      reconciledActive: [],
      reconciledFailed: [makeThreadRecord({ title: "Thread", status: "failed", lastError: "Session interrupted before completion" })],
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
    const threadRecord = makeThreadRecord({
      channelId: "wt-local",
      title: "Recovered prompt",
      model: "claude-sonnet-4-6",
      effort: "medium",
      externalSessionId: "ext-local",
      queuedPrompts: [{ id: "q-next", content: "follow up after recovery", createdAt: "2026-01-01T00:00:02.000Z" }],
      lastMessageAt: "2026-01-01T00:00:03.000Z",
      updatedAt: "2026-01-01T00:00:03.000Z",
    })

    mocks.completeWorkTurn.mockResolvedValueOnce(null)
    mocks.reconcileUnsyncedLocalWorkTurn.mockResolvedValueOnce({
      alreadyPersisted: false,
      userAttachments: [{ id: "att-u-1", filename: "notes.txt", contentType: "text/plain", size: 42 }],
      userMessage: makeWorkMessage({
        id: "msg-user-1",
        channelId: "wt-local",
        seq: 1,
        createdAt: "2026-01-01T00:00:01.000Z",
        content: "Recovered prompt",
        clientNonce: "cn-local-1",
      }),
      assistantMessage: makeWorkMessage({
        id: "msg-asst-1",
        channelId: "wt-local",
        seq: 2,
        createdAt: "2026-01-01T00:00:03.000Z",
        content: "Recovered reply",
        embeds: makeWorkTurnEmbed("local_turn_1", { blocks: [{ kind: "text", text: "Recovered reply" }] }),
      }),
      thread: threadRecord,
    })
    mocks.popAndStartQueuedWorkTurn.mockResolvedValueOnce({
      thread: { ...threadRecord, status: "running", activeTurnId: "turn-q2", queuedPrompts: [] },
      prompt: { id: "q-next", content: "follow up after recovery", createdAt: "2026-01-01T00:00:02.000Z" },
      message: makeWorkMessage({
        id: "msg-q-1",
        channelId: "wt-local",
        seq: 3,
        createdAt: "2026-01-01T00:00:04.000Z",
        content: "follow up after recovery",
      }),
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
    }))
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({
      type: "community:message.create",
      channelId: "wt-local",
      message: expect.objectContaining({ id: "msg-asst-1", content: "Recovered reply" }),
    }))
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
      startedAt: T0,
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

    const forward = vi.fn(defaultForward)
    const res = await postWorkCommand(ctx, {
      type: "work:respond",
      channelId: "wt-1",
      turnId: "turn_wait_1",
      requestId: "req-1",
      approved: true,
      skipDaemonForward: true,
    }, forward)
    expect(await res?.json()).toEqual({ sent: 0, unsupported: 0, skipped: true })
    expect(forward).not.toHaveBeenCalled()
    expect(ctx.workState!.liveTurns.get("wt-1")?.pendingInput).toBeNull()
    expect(ctx.workState!.liveTurns.get("wt-1")?.sessionPhase).toBe("running")
    expect(ctx.workState!.dispatchedTurns.get("wt-1")?.status).toBe("running")
  })

  it("P1-2: calls failWorkTurn and broadcasts WORK_THREAD_UPDATED when auto-drain ws.send throws", async () => {
    const ctx = makeContext()
    const throwingWs = makeMockMachineWs({
      onSend: () => { throw new Error("socket closed mid-write") },
    })
    const baseThread = makeThreadRecord({ channelId: "wt-drain-err", title: "Drain err", lastMessageAt: T0 })
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: {
        ...baseThread,
        queuedPrompts: [{ id: "q-err", content: "next prompt", createdAt: "2026-01-01T00:00:01.000Z" }],
      },
      message: makeWorkMessage({
        id: "m-done",
        channelId: "wt-drain-err",
        seq: 1,
        createdAt: "2026-01-01T00:00:01.000Z",
        embeds: makeWorkTurnEmbed("t1"),
      }),
    })
    let poppedTurnId = ""
    mocks.popAndStartQueuedWorkTurn.mockImplementationOnce(async (_db, input: { turnId: string }) => {
      poppedTurnId = input.turnId
      return {
        thread: { ...baseThread, status: "running", activeTurnId: input.turnId, queuedPrompts: [] },
        prompt: { id: "q-err", content: "next prompt", createdAt: "2026-01-01T00:00:01.000Z" },
        message: makeWorkMessage({
          id: "m-q",
          channelId: "wt-drain-err",
          seq: 2,
          createdAt: "2026-01-01T00:00:02.000Z",
          content: "next prompt",
        }),
      }
    })
    mocks.failWorkTurn.mockResolvedValueOnce({
      ...baseThread,
      status: "failed",
      lastError: "Target machine is offline",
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
    const sessionGate = makeDeferred()
    const threadBase = makeThreadRecord({
      channelId: "wt-sess-race",
      title: "Race",
      model: "claude-sonnet-4-6",
      effort: "medium",
      externalSessionId: "ext-1",
    })
    mocks.recordWorkSession.mockImplementationOnce(async () => {
      order.push("session:start")
      const res = await sessionGate.promise
      order.push("session:end")
      return res
    })
    mocks.completeWorkTurn.mockImplementationOnce(async () => {
      order.push("done:run")
      return {
        isDuplicate: false,
        thread: threadBase,
        message: makeWorkMessage({
          id: "m-1",
          channelId: "wt-sess-race",
          seq: 1,
          createdAt: "2026-01-01T00:00:01.000Z",
          content: "done",
          embeds: makeWorkTurnEmbed("t-race"),
          authorProfile: null,
        }),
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
    sessionGate.resolve(threadBase)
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
    const lookupGate = makeDeferred()
    mocks.getWorkThreadByChannelId.mockImplementationOnce(() => lookupGate.promise)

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

    lookupGate.resolve({
      channelId: "wt-cold",
      ownerUserId: "owner-1",
      machineId: "mach-1",
      activeTurnId: "t-cold",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "medium",
      updatedAt: T0,
    })
    await Promise.all([p2, p0, p1])

    expect(mocks.getWorkThreadByChannelId).toHaveBeenCalledTimes(1)
    expect(ctx.workState!.liveTurns.get("wt-cold")?.streamSeq).toBe(2)
    expect(ctx.workState!.liveTurns.get("wt-cold")?.blocks).toEqual([{ kind: "text", text: "Hello world!" }])
    const emittedSeqs = mocks.notify.mock.calls.map(([, , ev]) => (ev as { streamSeq: number }).streamSeq)
    expect(emittedSeqs).toEqual([0, 1, 2])
  })

  it("P2-3: work:session_close during in-flight work:reconcile prevents resurrecting liveTurns or broadcasting stale running", async () => {
    const ctx = makeContext()
    const reconcileGate = makeDeferred()
    mocks.reconcileMachineWorkThreads.mockImplementationOnce(() => reconcileGate.promise)

    const reconcilePromise = handleWorkUplinkFrame(ctx, {
      type: "work:reconcile",
      activeTurns: [
        { channelId: "wt-closed", turnId: "t-closed", runtime: "claude", streamSeq: 3, blocks: [{ kind: "text", text: "partial" }], startedAt: T0 },
        { channelId: "wt-alive", turnId: "t-alive", runtime: "claude", streamSeq: 1, blocks: [{ kind: "text", text: "still running" }], startedAt: T0 },
      ],
    }, identity)

    await Promise.resolve()
    await Promise.resolve()

    // While reconcile is awaiting D1, archive/delete sends work:session_close for wt-closed.
    await postWorkCommand(ctx, { type: "work:session_close", channelId: "wt-closed" })

    reconcileGate.resolve({
      reconciledActive: [
        makeThreadRecord({ channelId: "wt-closed", title: "wt-closed", status: "running", activeTurnId: "t-closed" }),
        makeThreadRecord({ channelId: "wt-alive", title: "wt-alive", status: "running", activeTurnId: "t-alive" }),
      ],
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
    const listPromise = postWorkCommand(ctx, { type: "work:list_dirs", requestId: "ld-1", prefix: "\uff5e/Des" }, () => {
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
    const pendingPromise = postWorkCommand(ctx, { type: "work:list_dirs", requestId: "ld-2", prefix: "" })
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
      thread: makeThreadRecord({ title: "HTML", cwd: null, gitBranch: null, model: "claude-sonnet-4-6", externalSessionId: "sess-1", lastMessageAt: T0 }),
      message: makeWorkMessage({
        id: "msg-att-1",
        content: "[alook-html-preview](att-html-1)",
        embeds: makeWorkTurnEmbed("turn-att-1", { durationMs: 4200 }),
      }),
    })
    mocks.listMessageAttachments.mockResolvedValueOnce([
      { id: "att-html-1", filename: "demo.html", thumbnailR2Key: null, contentType: "text/html", size: 128, width: null, height: null },
      { id: "att-img-2", filename: "shot.png", thumbnailR2Key: "thumb/key", contentType: "image/png", size: 68, width: 1, height: 1 },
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
    }))
  })

  it("strips target, diff, and outputPreview from tool_call blocks on work:stream, work:reconcile, and work:turn_done while preserving reasoning and tool metadata", async () => {
    const ctx = makeContext()
    const ws = makeMockMachineWs()

    await postWorkSend(ctx, { channelId: "wt-strip", turnId: "turn-strip-1", prompt: "Inspect private file" })

    const longTarget = `${"a".repeat(260)}\nSECOND_LINE_SECRET=1`
    const expectedShortTarget = `${"a".repeat(199)}\u2026`
    const strippedToolBlock = {
      kind: "tool_call" as const,
      callId: "call_secret",
      name: "Edit",
      category: "edit" as const,
      target: expectedShortTarget,
      status: "completed" as const,
      durationMs: 120,
    }
    const rawToolBlock = {
      ...strippedToolBlock,
      target: longTarget,
      diff: { added: 1, removed: 0, preview: "+SECRET_KEY=top-secret" },
      outputPreview: "Wrote /Users/alice/.env",
    }

    await handleWorkUplinkFrame(ctx, {
      type: "work:stream",
      channelId: "wt-strip",
      turnId: "turn-strip-1",
      streamSeq: 0,
      patch: { op: "tool_upsert", blockIndex: 0, block: rawToolBlock },
    }, identity, ws)

    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", {
      type: "community:work.stream",
      channelId: "wt-strip",
      turnId: "turn-strip-1",
      streamSeq: 0,
      patch: { op: "tool_upsert", blockIndex: 0, block: strippedToolBlock },
    })

    const liveRes = await getWorkLive(ctx, "wt-strip")
    const liveBody = (await liveRes!.json()) as { live: { blocks: unknown[] } }
    expect(liveBody.live.blocks).toEqual([strippedToolBlock])

    await handleWorkUplinkFrame(ctx, {
      type: "work:turn_done",
      channelId: "wt-strip",
      turnId: "turn-strip-1",
      status: "completed",
      finalText: "Done.",
      blocks: [
        { kind: "reasoning", text: "Checking configuration safely." },
        rawToolBlock,
        { kind: "text", text: "Done." },
      ],
    }, identity, ws)

    expect(mocks.completeWorkTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        blocks: [
          { kind: "reasoning", text: "Checking configuration safely." },
          strippedToolBlock,
          { kind: "text", text: "Done." },
        ],
      }),
    )
  })

  it("seeds DO liveTurns on skipDaemonForward work:send and work:session/work:waiting_input, and isolates cold-start work:stream recovery per channel", async () => {
    const ctx = makeContext()
    const ws = makeMockMachineWs()
    const forward = vi.fn(defaultForward)
    const localSendPayload = {
      channelId: "wt-local-xclient",
      turnId: "turn-local-1",
      model: "claude-sonnet-4-6",
      effort: "medium",
      prompt: "Inspect repo",
      skipDaemonForward: true,
    }

    // 1. Local-Win verified send seeds liveTurns without forwarding to daemon
    const seedRes = await postWorkSend(ctx, localSendPayload, forward)
    expect(await seedRes?.json()).toEqual({ sent: 0, unsupported: 0, skipped: true })
    expect(forward).not.toHaveBeenCalled()

    const liveBeforeStreamRes = await getWorkLive(ctx, "wt-local-xclient", forward)
    expect(await liveBeforeStreamRes?.json()).toMatchObject({
      live: { channelId: "wt-local-xclient", turnId: "turn-local-1", streamSeq: -1, blocks: [] },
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
    await postWorkSend(ctx, localSendPayload, forward)
    const liveAfterDupSeed = await getWorkLive(ctx, "wt-local-xclient", forward)
    expect(await liveAfterDupSeed?.json()).toMatchObject({
      live: { turnId: "turn-local-1", streamSeq: 0, blocks: [{ kind: "text", text: "Hello from Client A" }] },
    })

    // 2. work:session seeds liveTurns when DO had no entry (e.g. post-eviction)
    mocks.recordWorkSession.mockResolvedValueOnce(makeThreadRecord({
      channelId: "wt-evicted",
      title: "Evicted",
      runtime: "codex",
      model: "gpt-5.4",
      effort: "high",
      status: "running",
      activeTurnId: "turn-ev-1",
      updatedAt: "2026-01-01T00:00:05.000Z",
    }))
    await handleWorkUplinkFrame(ctx, {
      type: "work:session",
      channelId: "wt-evicted",
      turnId: "turn-ev-1",
      sessionPhase: "running",
    }, identity, ws)
    const evictedLiveRes = await getWorkLive(ctx, "wt-evicted", forward)
    expect(await evictedLiveRes?.json()).toMatchObject({
      live: { channelId: "wt-evicted", turnId: "turn-ev-1", sessionPhase: "running" },
    })

    // 3. Cold-start work:stream recovery on wt-a is NOT aborted by work:send on wt-other
    const lookupGate = makeDeferred<Record<string, unknown>>()
    mocks.getWorkThreadByChannelId.mockImplementationOnce(() => lookupGate.promise)
    const streamPromise = handleWorkUplinkFrame(ctx, {
      type: "work:stream",
      channelId: "wt-a",
      turnId: "turn-a-1",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Isolated stream" },
    }, identity, ws)

    await postWorkSend(ctx, { channelId: "wt-other", turnId: "turn-other-1", runtime: "codex", prompt: "Unrelated thread" }, forward)

    lookupGate.resolve({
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

    const liveARes = await getWorkLive(ctx, "wt-a", forward)
    expect(await liveARes?.json()).toMatchObject({
      live: { channelId: "wt-a", turnId: "turn-a-1", streamSeq: 0, blocks: [{ kind: "text", text: "Isolated stream" }] },
    })
  })

  it("rolls back liveTurns on offline work:send, seeds liveTurns on cold work:waiting_input, stops mid-emit recovery on session_close, and clamps oversized broadcasts", async () => {
    const ctx = makeContext()
    const ws = makeMockMachineWs()

    // 1. Offline work:send (forward returns sent: 0) rolls back liveTurns and dispatchedTurns
    const offlineForward = vi.fn(() => ({ sent: 0, unsupported: 0 }))
    const offlineRes = await postWorkSend(ctx, {
      channelId: "wt-offline-send",
      turnId: "turn-off-1",
      model: "claude-sonnet-4-6",
      effort: "medium",
      prompt: "Offline prompt",
    }, offlineForward)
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
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce(makeThreadRecord({
      channelId: "wt-cold-wait",
      title: "Cold wait",
      model: "claude-sonnet-4-6",
      effort: "medium",
      status: "waiting_input",
      activeTurnId: "turn-cold-wait",
      updatedAt: "2026-01-01T00:00:05.000Z",
    }))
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
    const coldLookupGate = makeDeferred<Record<string, unknown>>()
    mocks.getWorkThreadByChannelId.mockImplementationOnce(() => coldLookupGate.promise)
    const forward = vi.fn(defaultForward)
    let emitCount = 0
    mocks.notify.mockImplementation(async () => {
      emitCount += 1
      if (emitCount === 1) {
        await postWorkCommand(ctx, { type: "work:session_close", channelId: "wt-abort-emit" }, forward)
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
    coldLookupGate.resolve({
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
    const slimEv = buildAssistantWorkMessageEvent("wt-big", makeWorkMessage({
      id: "m-slim",
      channelId: "wt-big",
      seq: 1,
      content: "Short summary",
      embeds: makeWorkTurnEmbed("t-slim", { blocks: [{ kind: "reasoning", text: "r".repeat(70_000) }] }),
    }))
    expect(slimEv).toMatchObject({
      type: "community:message.create",
      message: { id: "m-slim", content: "Short summary" },
    })

    const truncAssistantEv = buildAssistantWorkMessageEvent("wt-big", makeWorkMessage({
      id: "m-trunc-assistant",
      channelId: "wt-big",
      seq: 2,
      createdAt: "2026-01-01T00:00:01.000Z",
      content: "a".repeat(70_000),
      embeds: makeWorkTurnEmbed("t-trunc", { blocks: [{ kind: "text", text: "b".repeat(10_000) }] }),
    }))
    expect(truncAssistantEv).not.toBeNull()
    expect(truncAssistantEv!.message.content.length).toBeLessThan(70_000)
    expect(truncAssistantEv!.message.content.length).toBeGreaterThan(0)

    const truncUserEv = buildUserWorkMessageEvent("wt-big", makeWorkMessage({
      id: "m-trunc-user",
      channelId: "wt-big",
      seq: 3,
      createdAt: "2026-01-01T00:00:02.000Z",
      content: "u".repeat(70_000),
    }))
    expect(truncUserEv).not.toBeNull()
    expect(truncUserEv!.message.content.length).toBeLessThan(70_000)
    expect(truncUserEv!.message.content.length).toBeGreaterThan(0)
  })

  it("ignores late skipDaemonForward work:send seed when turnId already finished via work:turn_done", async () => {
    const ctx = makeContext()
    const ws = makeMockMachineWs()
    const forward = vi.fn(defaultForward)
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: makeThreadRecord({
        channelId: "wt-fast-local",
        title: "Fast local",
        model: "claude-sonnet-4-6",
        effort: "medium",
        lastMessageAt: "2026-01-01T00:00:01.000Z",
        updatedAt: "2026-01-01T00:00:01.000Z",
      }),
      message: makeWorkMessage({
        id: "m-fast-done",
        channelId: "wt-fast-local",
        createdAt: "2026-01-01T00:00:01.000Z",
        content: "Instant reply",
        embeds: makeWorkTurnEmbed("turn-fast-done"),
      }),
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
    const lateSeedRes = await postWorkSend(ctx, {
      channelId: "wt-fast-local",
      turnId: "turn-fast-done",
      model: "claude-sonnet-4-6",
      effort: "medium",
      prompt: "Instant prompt",
      skipDaemonForward: true,
    }, forward)

    expect(await lateSeedRes?.json()).toEqual({ sent: 0, unsupported: 0, skipped: true })
    expect(forward).not.toHaveBeenCalled()
    expect(ctx.workState!.liveTurns.has("wt-fast-local")).toBe(false)
    expect(ctx.workState!.dispatchedTurns.has("wt-fast-local")).toBe(false)
  })

  it("emits community:unread.bump on work:turn_done (passive), work:waiting_input, local reconcile, and work:reconcile transitions", async () => {
    const ctx = makeContext()
    const baseThread = makeThreadRecord({
      channelId: "wt-bump",
      title: "Bump test",
      model: "claude-sonnet-4-6",
      externalSessionId: "sess-1",
      lastMessageAt: T0,
    })
    const baseMsg = makeWorkMessage({
      id: "msg-bump-1",
      channelId: "wt-bump",
      seq: 3,
      content: "Finished",
      embeds: makeWorkTurnEmbed("t-1"),
    })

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
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce({ ...baseThread, status: "waiting_input", activeTurnId: "t-wait" })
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
    expect(enterBump).toEqual({ type: "community:unread.bump", userId: "owner-1", channelId: "wt-bump" })

    mocks.notify.mockClear()
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce({ ...baseThread, status: "running", activeTurnId: "t-wait" })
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
    await handleWorkUplinkFrame(ctx, { type: "work:reconcile", activeTurns: [] }, identity)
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
      startedAt: T0,
      pendingInput: {
        requestId: "req-clear",
        turnId: "t-clear-wait",
        kind: "approval",
        title: "Approve",
        options: [{ id: "allow", label: "Allow" }],
        createdAt: T0,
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
    const claudetteCandidate = makeWakeCandidate("bot-claudette", "Claudette", "4567")
    const silentCandidate = makeWakeCandidate("bot-unmentioned", "Silent", "9999")
    const baseThread = makeThreadRecord({
      channelId: "wt-bot-1",
      title: "Handoff",
      lastMessageAt: "2026-12-15T00:00:01.000Z",
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:01.000Z",
    })

    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: baseThread,
      message: makeWorkMessage({
        id: "msg-agent-1",
        channelId: "wt-bot-1",
        createdAt: "2026-12-15T00:00:01.000Z",
        content: "Looping in @Claudette#4567 to review this patch.",
        embeds: makeWorkTurnEmbed("t-1"),
        authorProfile: makeAuthorProfile({ name: "Gus", discriminator: "1813" }),
      }),
    })
    mocks.enrollAndExtractOwnerBotMentions.mockResolvedValueOnce({
      mentionedBotUserIds: ["bot-claudette"],
      ownerBots: [{ id: "bot-claudette", userId: "bot-claudette", name: "Claudette", discriminator: "4567" }],
      ownerBotHandles: ["Claudette#4567"],
    })
    mocks.findWakeCandidates.mockResolvedValueOnce([claudetteCandidate, silentCandidate])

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
      messageSeq: 2,
      messageCreatedAt: "2026-12-15T00:00:01.000Z",
      content: "Looping in @Claudette#4567 to review this patch.",
      allowEnroll: false,
    })
    // Owner receives MESSAGE_CREATE; bot receives mention-only agent:wake with canonical /.work/<id> ref
    expect(mocks.notify).toHaveBeenCalledWith(ctx, "owner-1", expect.objectContaining({ type: "community:message.create", channelId: "wt-bot-1" }))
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
    const nextThread = { ...baseThread, lastMessageAt: "2026-12-15T00:00:02.000Z", updatedAt: "2026-12-15T00:00:02.000Z" }
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: nextThread,
      message: makeWorkMessage({
        id: "msg-agent-narration",
        channelId: "wt-bot-1",
        seq: 3,
        createdAt: "2026-12-15T00:00:02.000Z",
        content: "checking @Claudette#4567\nall done",
        embeds: "[]",
        authorProfile: null,
      }),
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
      thread: nextThread,
      message: makeWorkMessage({
        id: "msg-agent-failed",
        channelId: "wt-bot-1",
        seq: 4,
        createdAt: "2026-12-15T00:00:03.000Z",
        content: "@Claudette#4567 crashed",
        embeds: "[]",
        authorProfile: null,
      }),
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
    mocks.findWakeCandidates.mockResolvedValueOnce([claudetteCandidate, silentCandidate])
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: nextThread,
      message: makeWorkMessage({
        id: "msg-agent-all-notify",
        channelId: "wt-bot-1",
        seq: 5,
        createdAt: "2026-12-15T00:00:03.000Z",
        content: "Turn completed with no mentions.",
        embeds: "[]",
        authorProfile: null,
      }),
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
      thread: nextThread,
      message: makeWorkMessage({
        id: "msg-agent-trailing",
        channelId: "wt-bot-1",
        seq: 5,
        createdAt: "2026-12-15T00:00:04.000Z",
        content: "checking\n@Claudette#4567 please take over",
        embeds: "[]",
        authorProfile: null,
      }),
    })
    mocks.enrollAndExtractOwnerBotMentions.mockResolvedValueOnce({
      mentionedBotUserIds: ["bot-claudette"],
      ownerBots: [{ id: "bot-claudette", userId: "bot-claudette", name: "Claudette", discriminator: "4567" }],
      ownerBotHandles: ["Claudette#4567"],
    })
    mocks.findWakeCandidates.mockResolvedValueOnce([claudetteCandidate])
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
      messageSeq: 5,
      messageCreatedAt: "2026-12-15T00:00:04.000Z",
      content: "@Claudette#4567 please take over",
      allowEnroll: false,
    })
    expect(sentFrames).toHaveLength(1)

    // Cross-machine wakes MUST respect allowRemoteMachines=false (blocked) vs true (allowed)
    const remoteFetchCalls: Array<{ name: string; url: string }> = []
    const remoteCtx = {
      ...ctx,
      env: {
        ...ctx.env,
        WS_DO: {
          idFromName: (name: string) => name as unknown as DurableObjectId,
          get: (id: DurableObjectId) => ({
            fetch: async (req: Request) => {
              remoteFetchCalls.push({ name: String(id), url: req.url })
              return new Response("ok", { status: 200 })
            },
          }),
        },
      },
    } as unknown as typeof ctx
    mocks.getActiveDoNamesForMachine.mockResolvedValue(["do-remote-b"])
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: nextThread,
      message: makeWorkMessage({
        id: "msg-remote-blocked",
        channelId: "wt-bot-1",
        seq: 6,
        createdAt: "2026-12-15T00:00:05.000Z",
        content: "@RemoteBlocked#1111 ping",
        embeds: "[]",
        authorProfile: null,
      }),
    })
    mocks.enrollAndExtractOwnerBotMentions.mockResolvedValueOnce({
      mentionedBotUserIds: ["bot-remote-blocked"],
      ownerBots: [],
      ownerBotHandles: ["RemoteBlocked#1111"],
    })
    mocks.findWakeCandidates.mockResolvedValueOnce([{
      ...claudetteCandidate,
      botUserId: "bot-remote-blocked",
      name: "RemoteBlocked",
      discriminator: "1111",
      machineId: "machine-remote-b",
      allowRemoteMachines: false,
    }])
    await handleWorkUplinkFrame(remoteCtx, {
      type: "work:turn_done",
      channelId: "wt-bot-1",
      turnId: "t-remote-blocked",
      status: "completed",
      finalText: "@RemoteBlocked#1111 ping",
      blocks: [{ kind: "text", text: "@RemoteBlocked#1111 ping" }],
    }, identity, ws)
    const machineFetches = () => remoteFetchCalls.filter((call) => call.name.startsWith("community-machine:"))
    expect(machineFetches()).toHaveLength(0)

    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: nextThread,
      message: makeWorkMessage({
        id: "msg-remote-allowed",
        channelId: "wt-bot-1",
        seq: 7,
        createdAt: "2026-12-15T00:00:06.000Z",
        content: "@RemoteAllowed#2222 ping",
        embeds: "[]",
        authorProfile: null,
      }),
    })
    mocks.enrollAndExtractOwnerBotMentions.mockResolvedValueOnce({
      mentionedBotUserIds: ["bot-remote-allowed"],
      ownerBots: [],
      ownerBotHandles: ["RemoteAllowed#2222"],
    })
    mocks.findWakeCandidates.mockResolvedValueOnce([{
      ...claudetteCandidate,
      botUserId: "bot-remote-allowed",
      name: "RemoteAllowed",
      discriminator: "2222",
      machineId: "machine-remote-b",
      allowRemoteMachines: true,
    }])
    await handleWorkUplinkFrame(remoteCtx, {
      type: "work:turn_done",
      channelId: "wt-bot-1",
      turnId: "t-remote-allowed",
      status: "completed",
      finalText: "@RemoteAllowed#2222 ping",
      blocks: [{ kind: "text", text: "@RemoteAllowed#2222 ping" }],
    }, identity, ws)
    expect(machineFetches()).toHaveLength(1)
    expect(machineFetches()[0]?.name).toBe("community-machine:do-remote-b")

    // work:session_close forwards cleanupScratch: true
    const forwarded: string[] = []
    await postWorkCommand(ctx, { type: "work:session_close", channelId: "wt-bot-1", cleanupScratch: true }, (frame) => {
      forwarded.push(frame)
      return { sent: 1, unsupported: 0 }
    })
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
    const ctx = makeContext([ws])

    // 1. Reconciled local userMessage with @Claudette#4567 + queued follow-up with @Helper#8674
    const baseThread = makeThreadRecord({
      channelId: "wt-q-1",
      title: "Queue test",
      externalSessionId: "sess-q1",
      updatedAt: "2026-01-01T00:00:02.000Z",
      queuedPrompts: [{ id: "qp-1", content: "@Helper#8674 check queued", createdAt: "2026-01-01T00:00:01.000Z" }],
    })
    const ownerProfile = makeAuthorProfile({ name: "Gus", discriminator: "1813" })
    mocks.completeWorkTurn.mockResolvedValueOnce(null)
    mocks.reconcileUnsyncedLocalWorkTurn.mockResolvedValueOnce({
      alreadyPersisted: false,
      wasWaitingInput: false,
      thread: baseThread,
      userAttachments: [],
      userMessage: makeWorkMessage({
        id: "msg-local-u1",
        channelId: "wt-q-1",
        seq: 1,
        content: "@Claudette#4567 local prompt",
        clientNonce: "nonce-u1",
        authorProfile: ownerProfile,
      }),
      assistantMessage: makeWorkMessage({
        id: "msg-local-a1",
        channelId: "wt-q-1",
        createdAt: "2026-01-01T00:00:01.000Z",
        content: "Done without mentions",
        authorProfile: ownerProfile,
      }),
    })
    mocks.popAndStartQueuedWorkTurn.mockResolvedValueOnce({
      thread: { ...baseThread, status: "running", activeTurnId: "turn-next", queuedPrompts: [] },
      prompt: { id: "qp-1", content: "@Helper#8674 check queued", createdAt: "2026-01-01T00:00:01.000Z" },
      message: makeWorkMessage({
        id: "msg-queued-u2",
        channelId: "wt-q-1",
        seq: 3,
        createdAt: "2026-01-01T00:00:02.000Z",
        content: "@Helper#8674 check queued",
        authorProfile: ownerProfile,
      }),
    })
    // Local userMessage mentions bot-claudette (muted: level='nothing' -> must be skipped!)
    // Queued prompt mentions bot-helper (active -> must be woken!)
    mocks.enrollAndExtractOwnerBotMentions
      .mockResolvedValueOnce({ mentionedBotUserIds: ["bot-claudette"], ownerBots: [], ownerBotHandles: ["Claudette#4567"] })
      .mockResolvedValueOnce({ mentionedBotUserIds: ["bot-helper"], ownerBots: [], ownerBotHandles: ["Helper#8674"] })
    mocks.listWorkThreadAllNotifyBotIds.mockResolvedValue([])
    mocks.findWakeCandidates
      .mockResolvedValueOnce([makeWakeCandidate("bot-claudette", "Claudette", "4567")])
      .mockResolvedValueOnce([makeWakeCandidate("bot-helper", "Helper", "8674")])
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
      message: makeWorkMessage({
        id: "msg-no-prof-a1",
        channelId: "wt-q-1",
        seq: 3,
        createdAt: "2026-01-01T00:00:02.000Z",
        authorProfile: ownerProfile,
      }),
    })
    mocks.popAndStartQueuedWorkTurn.mockResolvedValueOnce({
      thread: { ...baseThread, status: "running", activeTurnId: "turn-next-2", queuedPrompts: [] },
      prompt: { id: "qp-2", content: "follow up without profile", createdAt: "2026-01-01T00:00:02.000Z" },
      message: makeWorkMessage({
        id: "msg-queued-u3",
        channelId: "wt-q-1",
        seq: 4,
        createdAt: "2026-01-01T00:00:02.000Z",
        content: "follow up without profile",
        authorProfile: makeAuthorProfile({ name: "   ", discriminator: "1813" }),
      }),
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
    const closedCtx = makeContext([closedWs])
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      wasWaitingInput: false,
      thread: { ...baseThread, queuedPrompts: [] },
      message: makeWorkMessage({
        id: "msg-closed-a1",
        channelId: "wt-q-1",
        seq: 4,
        createdAt: "2026-01-01T00:00:03.000Z",
        content: "@Helper#8674 ping",
        authorProfile: ownerProfile,
      }),
    })
    mocks.enrollAndExtractOwnerBotMentions.mockResolvedValueOnce({
      mentionedBotUserIds: ["bot-helper"],
      ownerBots: [],
      ownerBotHandles: ["Helper#8674"],
    })
    mocks.findWakeCandidates.mockResolvedValueOnce([makeWakeCandidate("bot-helper", "Helper", "8674")])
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

  it("coalesces work:waiting_input and work:turn_done owner notifications into 1 UserDO batch RPC in exact order, flushes on queue pop error, and batches multi-machine mentions", async () => {
    const userBatchCalls: Array<{ url: string; events: Array<{ type: string }> }> = []
    const machineWakeCalls: string[] = []
    const batchCtx = {
      ...makeContext(),
      env: {
        DB: {} as D1Database,
        WS_DO: {
          idFromName: (name: string) => name as unknown as DurableObjectId,
          get: (id: DurableObjectId) => ({
            fetch: async (req: Request) => {
              const name = String(id)
              const body = (await req.json()) as { events?: Array<{ type: string }>; type?: string }
              if (name.startsWith("user:")) {
                userBatchCalls.push({ url: req.url, events: Array.isArray(body.events) ? body.events : [body as { type: string }] })
              } else if (name.startsWith("community-machine:")) {
                machineWakeCalls.push(name)
              }
              return Response.json({ sent: 1 })
            },
          }),
        },
      },
    } as unknown as WsDurableContext
    const ws = makeMockMachineWs({ authenticated: true })
    const ownerProfile = { resourceProfile: { id: "owner-1", name: "Owner", discriminator: "0001", avatar: null, avatarVersion: 0 } }
    const baseThread = makeThreadRecord({ channelId: "wt-batch-1", title: "Batch", lastMessageAt: T0 })

    // 1. work:waiting_input coalesces WORK_THREAD_UPDATED + UNREAD_BUMP into 1 batch RPC
    mocks.setWorkThreadWaitingInput.mockResolvedValueOnce({ ...baseThread, status: "waiting_input", activeTurnId: "t-wait" })
    await handleWorkUplinkFrame(batchCtx, {
      type: "work:waiting_input",
      channelId: "wt-batch-1",
      turnId: "t-wait",
      pendingInput: { requestId: "req-1", turnId: "t-wait", kind: "approval", title: "Allow?", options: [{ id: "allow", label: "Allow", style: "primary" }], createdAt: T0 },
    }, identity, ws)
    expect(userBatchCalls).toHaveLength(1)
    expect(userBatchCalls[0]!.url).toContain("/community-broadcast-batch")
    expect(userBatchCalls[0]!.events.map((e) => e.type)).toEqual(["community:work_thread.updated", "community:unread.bump"])

    // 2. work:turn_done with localOrigin + queued follow-up coalesces all 7 owner events into 1 batch RPC in exact order
    userBatchCalls.length = 0
    mocks.completeWorkTurn.mockResolvedValueOnce(null)
    mocks.reconcileUnsyncedLocalWorkTurn.mockResolvedValueOnce({
      alreadyPersisted: false,
      wasWaitingInput: false,
      userMessage: { ...makeWorkMessage({ id: "m-u1", channelId: "wt-batch-1", seq: 1, content: "Local prompt", authorProfile: ownerProfile }), readStateRevision: 12 },
      userAttachments: [],
      assistantMessage: makeWorkMessage({ id: "m-a1", channelId: "wt-batch-1", seq: 2, content: "@BotA#1111 @BotB#2222 review", embeds: makeWorkTurnEmbed("t-local-1"), authorProfile: ownerProfile }),
      thread: { ...baseThread, queuedPrompts: [{ id: "q-1", content: "Follow up", createdAt: T0 }] },
    })
    mocks.popAndStartQueuedWorkTurn.mockImplementationOnce(async (_db, input: { turnId: string }) => ({
      thread: { ...baseThread, status: "running", activeTurnId: input.turnId, queuedPrompts: [] },
      prompt: { id: "q-1", content: "Follow up", createdAt: T0 },
      message: makeWorkMessage({ id: "m-q1", channelId: "wt-batch-1", seq: 3, content: "Follow up", authorProfile: ownerProfile }),
    }))
    mocks.enrollAndExtractOwnerBotMentions.mockResolvedValueOnce({ mentionedBotUserIds: ["bot-a", "bot-b"], ownerBots: [], ownerBotHandles: ["BotA#1111", "BotB#2222"] })
    mocks.listWorkThreadAllNotifyBotIds.mockResolvedValue([])
    mocks.findWakeCandidates.mockResolvedValueOnce([
      { botUserId: "bot-a", name: "BotA", discriminator: "1111", ownerUserId: "owner-1", machineId: "mach-remote-1", runtime: "codex", allowRemoteMachines: true },
      { botUserId: "bot-b", name: "BotB", discriminator: "2222", ownerUserId: "owner-1", machineId: "mach-remote-2", runtime: "claude", allowRemoteMachines: true },
    ])
    mocks.loadNotificationSettingLookupsForUsers.mockResolvedValueOnce(new Map())
    mocks.getActiveDoNamesForMachines.mockResolvedValueOnce(new Map([["mach-remote-1", ["do-r1"]], ["mach-remote-2", ["do-r2"]]]))

    await handleWorkUplinkFrame(batchCtx, {
      type: "work:turn_done", channelId: "wt-batch-1", turnId: "t-local-1", status: "completed",
      finalText: "@BotA#1111 @BotB#2222 review", blocks: [{ kind: "text", text: "@BotA#1111 @BotB#2222 review" }], localOrigin: { prompt: "Local prompt" },
    }, identity, ws)

    expect(userBatchCalls).toHaveLength(1)
    expect(userBatchCalls[0]!.url).toContain("/community-broadcast-batch")
    expect(userBatchCalls[0]!.events.map((e) => e.type)).toEqual([
      "community:message.create", "community:read_state.advanced", "community:message.create",
      "community:work_thread.updated", "community:unread.bump", "community:message.create", "community:work_thread.updated",
    ])
    expect(mocks.getActiveDoNamesForMachines).toHaveBeenCalledTimes(1)
    expect(mocks.getActiveDoNamesForMachines).toHaveBeenCalledWith(expect.anything(), ["mach-remote-1", "mach-remote-2"])
    expect(machineWakeCalls.sort()).toEqual(["community-machine:do-r1", "community-machine:do-r2"])

    // 3. When popAndStartQueuedWorkTurn throws, completed-turn owner events are STILL flushed before rethrowing
    userBatchCalls.length = 0
    mocks.completeWorkTurn.mockResolvedValueOnce({
      isDuplicate: false,
      thread: { ...baseThread, queuedPrompts: [{ id: "q-2", content: "Next", createdAt: T0 }] },
      message: makeWorkMessage({ id: "m-a2", channelId: "wt-batch-1", seq: 4, content: "Reply", authorProfile: ownerProfile }),
    })
    mocks.popAndStartQueuedWorkTurn.mockRejectedValueOnce(new Error("d1 queue pop failed"))
    await expect(handleWorkUplinkFrame(batchCtx, {
      type: "work:turn_done", channelId: "wt-batch-1", turnId: "t-err-pop", status: "completed", finalText: "Reply", blocks: [],
    }, identity, ws)).rejects.toThrow("d1 queue pop failed")
    expect(userBatchCalls).toHaveLength(1)
    expect(userBatchCalls[0]!.events.map((e) => e.type)).toEqual(["community:message.create", "community:work_thread.updated", "community:unread.bump"])
  })
})
