import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { WorkThreadSummary } from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import { clearWorkEventClientState } from "@/lib/community/work/work-event-state"
import {
  getWorkPendingTerminalTurns,
  isWorkTurnFinalized,
  markWorkLiveTurnCloudSynced,
  resetWorkStreamStore,
  startOptimisticWorkLiveTurn,
  workStreamStore,
} from "@/stores/community/work-stream"
import {
  handleLocalWorkFrame,
  handleWorkStream,
  handleWorkThreadUpdated,
  hasPersistedWorkTurnMessage,
  markWorkThreadTurnPersisted,
  patchWorkThreadCacheSafe,
  pruneWorkThreadFromCache,
  type WorkThreadsListData,
} from "./work-events"

const mocks = vi.hoisted(() => ({
  reconcile: vi.fn<() => Promise<void>>(),
  retire: vi.fn(),
  registry: null as null | { collections: { messages: Map<string, { channelId: string; clientNonce?: string | null; embeds?: unknown[] }> } },
}))

vi.mock("@/lib/community/messages/message-reconcile", () => ({
  reconcileFocusedMessageQueries: (...args: unknown[]) => mocks.reconcile(...(args as [])),
}))
vi.mock("@/lib/community-db/collections", () => ({
  getCommunityDbRegistry: () => mocks.registry,
}))
vi.mock("@/lib/community-db/sync", () => ({
  retireCommunityChannelReading: (...args: unknown[]) => mocks.retire(...args),
}))

function makeThread(overrides: Partial<WorkThreadSummary> = {}): WorkThreadSummary {
  return {
    channelId: "ch_wt_1",
    title: "Fix jitter",
    projectId: null,
    machineId: "m_1",
    cwd: "~/work/alook",
    gitBranch: "main",
    runtime: "codex",
    model: "gpt-5.4",
    effort: "high",
    status: "running",
    activeTurnId: "turn_1",
    lastError: null,
    lastMessageAt: "2026-12-12T08:00:00.000Z",
    createdAt: "2026-12-12T08:00:00.000Z",
    updatedAt: "2026-12-12T08:00:00.000Z",
    ...overrides,
  }
}

describe("work WS events (Route B)", () => {
  beforeEach(() => {
    resetWorkStreamStore()
    mocks.reconcile.mockReset().mockResolvedValue(undefined)
    mocks.retire.mockReset()
    mocks.registry = { collections: { messages: new Map() } }
  })

  it("rejects delayed frames on non-running threads, conflicting turnIds, and finalized/persisted turns", () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "idle", activeTurnId: null })],
    })

    // Delayed frame arriving while thread is idle (e.g. post-reload) is rejected
    handleWorkStream(
      {
        type: "community:work.stream",
        channelId: "ch_wt_1",
        turnId: "turn_old",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "Ghost" },
      },
      { queryClient },
    )
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()

    // Active running turn accepts contiguous stream frames
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "turn_1" })],
    })
    handleWorkStream(
      {
        type: "community:work.stream",
        channelId: "ch_wt_1",
        turnId: "turn_1",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "Working…" },
      },
      { queryClient },
    )
    expect(workStreamStore.state.get("ch_wt_1")?.blocks).toEqual([{ kind: "text", text: "Working…" }])

    // Conflicting turnId is rejected
    handleWorkStream(
      {
        type: "community:work.stream",
        channelId: "ch_wt_1",
        turnId: "turn_stale",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "Stale" },
      },
      { queryClient },
    )
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe("turn_1")

    // Finalizing via message.create clears live turn, patches thread idle (clearing sessionPhase/subagents/pendingInput), and blocks late frames
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "turn_1", sessionPhase: "compacting", subagents: [{ id: "s1", label: "Sub", status: "running" }] })],
    })
    markWorkThreadTurnPersisted(queryClient, "ch_wt_1", "turn_1", "2026-12-12T08:01:00.000Z")
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
    const persistedThread = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]
    expect(persistedThread?.status).toBe("idle")
    expect(persistedThread?.sessionPhase).toBeUndefined()
    expect(persistedThread?.pendingInput).toBeNull()
    expect(persistedThread?.subagents).toBeUndefined()

    handleWorkStream(
      {
        type: "community:work.stream",
        channelId: "ch_wt_1",
        turnId: "turn_1",
        streamSeq: 1,
        patch: { op: "text_delta", blockIndex: 0, text: "Late frame" },
      },
      { queryClient },
    )
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
  })

  it("defers clearing live turn and triggers reconcile when work_thread.updated arrives before persisted message", async () => {
    let resolveReconcile!: () => void
    mocks.reconcile.mockImplementationOnce(() => new Promise<void>((r) => { resolveReconcile = r }))

    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "turn_big" })],
    })

    handleWorkStream(
      {
        type: "community:work.stream",
        channelId: "ch_wt_1",
        turnId: "turn_big",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "Oversized reply" },
      },
      { queryClient },
    )

    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({ status: "idle", activeTurnId: null }),
      },
      { queryClient },
    )

    expect(mocks.reconcile).toHaveBeenCalledWith(queryClient, "dm", "ch_wt_1")
    // Kept visible until reconcile finishes (no flicker)
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe("turn_big")

    resolveReconcile()
    await Promise.resolve()
    await Promise.resolve()
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
  })

  it("retires channel reading and prunes cache when deleted", () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread()],
    })

    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: null,
        deleted: true,
      },
      { queryClient },
    )

    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads).toEqual([])
    expect(mocks.retire).toHaveBeenCalledWith(mocks.registry, "ch_wt_1", {
      reason: "resource-deleted",
      serverId: null,
    })
  })

  it("keeps waiting_input turns active, preserves ephemeral metadata across D1 updates, and syncs live store meta", () => {
    const queryClient = new QueryClient()
    const pendingInput = {
      requestId: "req_1",
      turnId: "turn_1",
      kind: "approval" as const,
      title: "Run tests?",
      toolName: "Bash",
      target: "pnpm test",
      options: [
        { id: "approve", label: "Approve", style: "primary" as const },
        { id: "deny", label: "Deny", style: "danger" as const },
      ],
      createdAt: "2026-12-12T08:00:01.000Z",
    }
    const subagents = [
      { id: "sub_1", label: "Explore", status: "running" as const, detail: "Searching tests" },
    ]
    const liveUsage = { inputTokens: 1200, outputTokens: 300, contextPercent: 18 }
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "turn_1" })],
    })

    handleWorkStream(
      {
        type: "community:work.stream",
        channelId: "ch_wt_1",
        turnId: "turn_1",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "Preparing command…" },
      },
      { queryClient },
    )

    // Session update with subagents & phase
    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({
          status: "running",
          activeTurnId: "turn_1",
          sessionPhase: "compacting",
          subagents,
          lastUsage: liveUsage,
        }),
      },
      { queryClient },
    )
    expect(workStreamStore.state.get("ch_wt_1")?.sessionPhase).toBe("compacting")
    expect(workStreamStore.state.get("ch_wt_1")?.subagents).toEqual(subagents)

    // Transition to waiting_input must NOT clear live turn
    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({
          status: "waiting_input",
          activeTurnId: "turn_1",
          pendingInput,
          sessionPhase: "waiting_input",
        }),
      },
      { queryClient },
    )
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe("turn_1")
    expect(workStreamStore.state.get("ch_wt_1")?.pendingInput).toEqual(pendingInput)
    expect(workStreamStore.state.get("ch_wt_1")?.subagents).toEqual(subagents)

    // D1-only update (e.g. pinning/queuing while waiting_input) omits ephemeral fields and sends lastUsage: null -> must preserve them!
    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({
          status: "waiting_input",
          activeTurnId: "turn_1",
          pinnedAt: "2026-12-12T08:02:00.000Z",
          queuedPrompts: [{ id: "q_1", content: "Follow-up", createdAt: "2026-12-12T08:02:00.000Z" }],
          lastUsage: null,
        }),
      },
      { queryClient },
    )
    const cachedThread = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]
    expect(cachedThread?.pinnedAt).toBe("2026-12-12T08:02:00.000Z")
    expect(cachedThread?.queuedPrompts).toHaveLength(1)
    expect(cachedThread?.pendingInput).toEqual(pendingInput)
    expect(cachedThread?.subagents).toEqual(subagents)
    expect(cachedThread?.lastUsage).toEqual(liveUsage)

    // Stream frames remain accepted during waiting_input
    handleWorkStream(
      {
        type: "community:work.stream",
        channelId: "ch_wt_1",
        turnId: "turn_1",
        streamSeq: 1,
        patch: { op: "text_delta", blockIndex: 0, text: " ready." },
      },
      { queryClient },
    )
    expect(workStreamStore.state.get("ch_wt_1")?.blocks).toEqual([{ kind: "text", text: "Preparing command… ready." }])

    // Transitioning back to running clears pendingInput
    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({
          status: "running",
          activeTurnId: "turn_1",
          pendingInput: null,
          sessionPhase: "running",
        }),
      },
      { queryClient },
    )
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]?.pendingInput).toBeNull()
    expect(workStreamStore.state.get("ch_wt_1")?.pendingInput).toBeNull()

    // Starting a new turn with lastUsage: null must not leak unpersisted usage from turn_1
    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({
          status: "running",
          activeTurnId: "turn_2",
          lastUsage: null,
        }),
      },
      { queryClient },
    )
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]?.lastUsage).toBeNull()
  })

  it("ingests local SSE frames, deduplicates late cloud WS frames, locks terminal UI on local work:turn_done, and replaces cleanly on cloud message.create", async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ title: "", status: "running", activeTurnId: "wt_local_1234" })],
    })

    // Local SSE work:stream seq 0 & 1
    handleLocalWorkFrame(
      {
        type: "work:stream",
        channelId: "ch_wt_1",
        turnId: "wt_local_1234",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "Local " },
      },
      { queryClient },
    )
    // Late cloud WS duplicate seq 0 is ignored
    handleWorkStream(
      {
        type: "community:work.stream",
        channelId: "ch_wt_1",
        turnId: "wt_local_1234",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "DUP" },
      },
      { queryClient },
    )
    // Local work:session & work:waiting_input update both live store and React Query cache
    handleLocalWorkFrame(
      {
        type: "work:session",
        channelId: "ch_wt_1",
        turnId: "wt_local_1234",
        resolvedModel: "gpt-5.4-mini",
        sessionPhase: "running",
        usage: { inputTokens: 500, outputTokens: 80, contextPercent: 10 },
      },
      { queryClient },
    )
    const pendingInput = {
      requestId: "req_local_1",
      turnId: "wt_local_1234",
      kind: "approval" as const,
      title: "Run tests?",
      options: [{ id: "approve", label: "Approve", style: "primary" as const }],
      createdAt: "2026-12-12T08:00:02.000Z",
    }
    handleLocalWorkFrame(
      {
        type: "work:waiting_input",
        channelId: "ch_wt_1",
        turnId: "wt_local_1234",
        pendingInput,
      },
      { queryClient },
    )
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]).toMatchObject({
      status: "waiting_input",
      model: "gpt-5.4-mini",
      pendingInput,
    })
    expect(workStreamStore.state.get("ch_wt_1")?.pendingInput).toEqual(pendingInput)

    // Local work:turn_done immediately locks terminal state and unlocks thread status to idle
    handleLocalWorkFrame(
      {
        type: "work:turn_done",
        channelId: "ch_wt_1",
        turnId: "wt_local_1234",
        status: "completed",
        blocks: [{ kind: "text", text: "Local answer complete." }],
        finalText: "Local answer complete.",
      },
      { queryClient },
    )
    expect(workStreamStore.state.get("ch_wt_1")?.terminal).toMatchObject({
      status: "completed",
      finalText: "Local answer complete.",
    })
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]?.status).toBe("idle")
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]?.activeTurnId).toBeNull()

    // Stale cloud WORK_THREAD_UPDATED(running, activeTurnId: wt_local_1234) with auto-title must NOT revert status back to running
    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({ title: "Auto-titled prompt", status: "running", activeTurnId: "wt_local_1234" }),
      },
      { queryClient },
    )
    const afterStaleRunning = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]
    expect(afterStaleRunning?.status).toBe("idle")
    expect(afterStaleRunning?.activeTurnId).toBeNull()
    expect(afterStaleRunning?.title).toBe("Auto-titled prompt")

    // Cloud WORK_THREAD_UPDATED(idle) arriving before persisted message keeps terminal snapshot rendered (no flicker)
    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({ title: "Auto-titled prompt", status: "idle", activeTurnId: null }),
      },
      { queryClient },
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(workStreamStore.state.get("ch_wt_1")?.terminal?.finalText).toBe("Local answer complete.")

    // Cloud message.create (srv:work-turn:wt_local_1234) atomically clears terminal snapshot
    mocks.registry?.collections.messages.set("m_cloud_1", {
      channelId: "ch_wt_1",
      clientNonce: "srv:work-turn:wt_local_1234",
    })
    markWorkThreadTurnPersisted(queryClient, "ch_wt_1", "wt_local_1234", "2026-12-12T08:01:00.000Z")
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
  })

  it("keeps Turn 2 active and streaming when Turn 1's delayed cloud WORK_THREAD_UPDATED(idle) arrives during localPendingSync", () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "wt_1" })],
    })

    // Turn 1 finishes locally
    handleLocalWorkFrame(
      {
        type: "work:turn_done",
        channelId: "ch_wt_1",
        turnId: "wt_1",
        status: "completed",
        blocks: [{ kind: "text", text: "Turn 1 done" }],
        finalText: "Turn 1 done",
      },
      { queryClient },
    )

    // User immediately starts Turn 2 locally (localPendingSync = true)
    startOptimisticWorkLiveTurn("ch_wt_1", "wt_2", { sessionPhase: "starting", localPendingSync: true })
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "wt_2" })],
    })

    // 50ms later Turn 1's delayed cloud WORK_THREAD_UPDATED(idle) arrives
    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({ title: "Turn 1 title", status: "idle", activeTurnId: null }),
      },
      { queryClient },
    )

    const cached = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]
    expect(cached?.status).toBe("running")
    expect(cached?.activeTurnId).toBe("wt_2")
    expect(cached?.title).toBe("Turn 1 title")
    expect(isWorkTurnFinalized("wt_2")).toBe(false)
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe("wt_2")

    // Subsequent Turn 2 SSE stream frame is accepted
    handleLocalWorkFrame(
      {
        type: "work:stream",
        channelId: "ch_wt_1",
        turnId: "wt_2",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "Turn 2 streaming!" },
      },
      { queryClient },
    )
    expect(workStreamStore.state.get("ch_wt_1")?.blocks).toEqual([{ kind: "text", text: "Turn 2 streaming!" }])
  })

  it("ignores delayed Turn 1 WS idle (T1 < T2) after Turn 2 cloud HTTP 201 clears localPendingSync without letting client clock skew block genuine T3 > T2", async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "idle", activeTurnId: null, updatedAt: "2026-12-12T08:00:00.000Z" })],
    })

    // Turn 2 starts locally with skewed local client clock (must NOT be recorded as server updatedAt)
    startOptimisticWorkLiveTurn("ch_wt_1", "wt_2", { sessionPhase: "starting", localPendingSync: true })
    patchWorkThreadCacheSafe(
      queryClient,
      makeThread({ status: "running", activeTurnId: "wt_2", updatedAt: "2099-01-01T00:00:00.000Z" }),
      { source: "local" },
    )

    // Turn 2 cloud HTTP 201 clears localPendingSync and records server updatedAt T2
    markWorkLiveTurnCloudSynced("ch_wt_1", "wt_2")
    patchWorkThreadCacheSafe(
      queryClient,
      makeThread({ status: "running", activeTurnId: "wt_2", updatedAt: "2026-12-12T08:01:00.000Z" }),
      { source: "server" },
    )
    expect(workStreamStore.state.get("ch_wt_1")?.localPendingSync).toBe(false)

    // Delayed Turn 1 WS WORK_THREAD_UPDATED(idle, T1 < T2) must NOT overwrite active Turn 2 or clear/finalize live turn
    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({ status: "idle", activeTurnId: null, updatedAt: "2026-12-12T08:00:55.000Z" }),
      },
      { queryClient },
    )
    const afterStaleIdle = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]
    expect(afterStaleIdle?.status).toBe("running")
    expect(afterStaleIdle?.activeTurnId).toBe("wt_2")
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe("wt_2")
    expect(isWorkTurnFinalized("wt_2")).toBe(false)

    // Genuine Turn 2 completion WS idle (T3 > T2, still < skewed local clock 2099) transitions cleanly to idle
    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({ status: "idle", activeTurnId: null, updatedAt: "2026-12-12T08:01:10.000Z" }),
      },
      { queryClient },
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]?.status).toBe("idle")
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()

    // Pruning clears server updatedAt tracking for that channel
    pruneWorkThreadFromCache(queryClient, "ch_wt_1")
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "wt_3", updatedAt: "2026-12-12T08:00:10.000Z" })],
    })
    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({ status: "idle", activeTurnId: null, updatedAt: "2026-12-12T08:00:20.000Z" }),
      },
      { queryClient },
    )
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]?.status).toBe("idle")
  })

  it("preserves unpersisted wt_1 in workPendingTerminalStore across unrelated idle WORK_THREAD_UPDATED without turnId", async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "wt_1" })],
    })

    // Turn 1 finishes locally with real output
    handleLocalWorkFrame(
      {
        type: "work:turn_done",
        channelId: "ch_wt_1",
        turnId: "wt_1",
        status: "completed",
        blocks: [{ kind: "text", text: "Turn 1 unpersisted output" }],
        finalText: "Turn 1 unpersisted output",
      },
      { queryClient },
    )

    // Turn 2 starts (archiving wt_1 into workPendingTerminalStore) and then completes & persists
    startOptimisticWorkLiveTurn("ch_wt_1", "wt_2", { sessionPhase: "starting", localPendingSync: false })
    expect(getWorkPendingTerminalTurns("ch_wt_1").map((t) => t.turnId)).toEqual(["wt_1"])
    markWorkThreadTurnPersisted(queryClient, "ch_wt_1", "wt_2")
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
    expect(getWorkPendingTerminalTurns("ch_wt_1").map((t) => t.turnId)).toEqual(["wt_1"])

    // Unrelated idle WORK_THREAD_UPDATED (e.g. pin/title change, completedTurnId undefined) must NOT wipe wt_1
    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({
          title: "Pinned while wt_1 pending",
          pinnedAt: "2026-12-12T08:02:00.000Z",
          status: "idle",
          activeTurnId: null,
        }),
      },
      { queryClient },
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(getWorkPendingTerminalTurns("ch_wt_1").map((t) => t.turnId)).toEqual(["wt_1"])
    expect(isWorkTurnFinalized("wt_1")).toBe(false)

    // Persisting wt_1 itself clears it cleanly
    markWorkThreadTurnPersisted(queryClient, "ch_wt_1", "wt_1")
    expect(getWorkPendingTerminalTurns("ch_wt_1")).toEqual([])
    expect(isWorkTurnFinalized("wt_1")).toBe(true)
  })

  it("preserves externalSessionId across same-runtime metadata merges and clears it to null when runtime changes", () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [
        makeThread({
          runtime: "codex",
          externalSessionId: "ext_codex_1",
          status: "running",
          activeTurnId: "wt_1",
        }),
      ],
    })

    // Turn 1 ends locally; stale running WS with externalSessionId: null must NOT wipe ext_codex_1
    handleLocalWorkFrame(
      {
        type: "work:turn_done",
        channelId: "ch_wt_1",
        turnId: "wt_1",
        status: "completed",
        blocks: [{ kind: "text", text: "Done" }],
        finalText: "Done",
      },
      { queryClient },
    )
    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({
          runtime: "codex",
          externalSessionId: null,
          title: "Updated title",
          status: "running",
          activeTurnId: "wt_1",
        }),
      },
      { queryClient },
    )
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]).toMatchObject({
      runtime: "codex",
      externalSessionId: "ext_codex_1",
      title: "Updated title",
    })

    // Same-runtime update omitting externalSessionId preserves ext_codex_1
    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({
          runtime: "codex",
          title: "Renamed again",
          status: "idle",
          activeTurnId: null,
        }),
      },
      { queryClient },
    )
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]?.externalSessionId).toBe(
      "ext_codex_1",
    )

    // Runtime change clears externalSessionId to null even if incoming omits or repeats old session id
    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({
          runtime: "claude",
          externalSessionId: "ext_codex_1",
          status: "idle",
          activeTurnId: null,
        }),
      },
      { queryClient },
    )
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]).toMatchObject({
      runtime: "claude",
      externalSessionId: null,
    })
  })

  it("clears empty-output local terminal turns cleanly on cloud idle without requiring a persisted message", () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "wt_empty_1" })],
    })

    handleLocalWorkFrame(
      {
        type: "work:turn_done",
        channelId: "ch_wt_1",
        turnId: "wt_empty_1",
        status: "interrupted",
        blocks: [],
        finalText: "   ",
      },
      { queryClient },
    )
    expect(workStreamStore.state.get("ch_wt_1")?.terminal?.status).toBe("interrupted")

    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({ status: "idle", activeTurnId: null }),
      },
      { queryClient },
    )
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
    expect(isWorkTurnFinalized("wt_empty_1")).toBe(true)
  })

  it("does not allow a snapshot work:turn_done for an older turn to overwrite an active non-terminal live turn", () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "idle", activeTurnId: null })],
    })

    startOptimisticWorkLiveTurn("ch_wt_1", "wt_live_2", { sessionPhase: "running", localPendingSync: true })
    handleLocalWorkFrame(
      {
        type: "work:turn_done",
        channelId: "ch_wt_1",
        turnId: "wt_old_1",
        status: "completed",
        blocks: [{ kind: "text", text: "Stale terminal snapshot" }],
        finalText: "Stale terminal snapshot",
      },
      { queryClient, fromSnapshot: true },
    )

    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe("wt_live_2")
    expect(workStreamStore.state.get("ch_wt_1")?.terminal).toBeUndefined()
  })

  it("does NOT clear a failed local terminal turn with error text as empty on cloud idle before persistence", async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "wt_fail_err_1" })],
    })

    handleLocalWorkFrame(
      {
        type: "work:turn_done",
        channelId: "ch_wt_1",
        turnId: "wt_fail_err_1",
        status: "failed",
        blocks: [],
        finalText: "",
        error: "API quota exceeded",
      },
      { queryClient },
    )
    expect(workStreamStore.state.get("ch_wt_1")?.terminal).toMatchObject({
      status: "failed",
      finalText: "",
      error: "API quota exceeded",
    })

    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({ status: "idle", activeTurnId: null }),
      },
      { queryClient },
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe("wt_fail_err_1")
    expect(workStreamStore.state.get("ch_wt_1")?.terminal?.error).toBe("API quota exceeded")
    expect(isWorkTurnFinalized("wt_fail_err_1")).toBe(false)

    markWorkThreadTurnPersisted(queryClient, "ch_wt_1", "wt_fail_err_1")
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
    expect(isWorkTurnFinalized("wt_fail_err_1")).toBe(true)
  })

  it("persists externalSessionId from local work:session and work:turn_done frames and resists same-runtime null clobber", () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ runtime: "codex", externalSessionId: null, status: "running", activeTurnId: "wt_ext_1" })],
    })

    handleLocalWorkFrame(
      {
        type: "work:session",
        channelId: "ch_wt_1",
        turnId: "wt_ext_1",
        externalSessionId: "ext_from_session_1",
      },
      { queryClient },
    )
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]?.externalSessionId).toBe(
      "ext_from_session_1",
    )

    handleLocalWorkFrame(
      {
        type: "work:turn_done",
        channelId: "ch_wt_1",
        turnId: "wt_ext_1",
        status: "completed",
        blocks: [{ kind: "text", text: "Done" }],
        finalText: "Done",
        externalSessionId: "ext_from_done_1",
      },
      { queryClient },
    )
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]?.externalSessionId).toBe(
      "ext_from_done_1",
    )

    // Same-runtime cloud summary with explicit externalSessionId: null must NOT wipe cached externalSessionId
    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({
          runtime: "codex",
          externalSessionId: null,
          title: "Cloud summary without session id",
          status: "idle",
          activeTurnId: null,
        }),
      },
      { queryClient },
    )
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]?.externalSessionId).toBe(
      "ext_from_done_1",
    )

    // Snapshot work:turn_done also writes externalSessionId when activeTurnId matches
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ runtime: "codex", externalSessionId: null, status: "running", activeTurnId: "wt_ext_snap_2" })],
    })
    handleLocalWorkFrame(
      {
        type: "work:turn_done",
        channelId: "ch_wt_1",
        turnId: "wt_ext_snap_2",
        status: "completed",
        blocks: [{ kind: "text", text: "Snap done" }],
        finalText: "Snap done",
        externalSessionId: "ext_from_snap_2",
      },
      { queryClient, fromSnapshot: true },
    )
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]?.externalSessionId).toBe(
      "ext_from_snap_2",
    )
  })

  it("does not rescan registry.collections.messages.values() on every streaming delta once a turn is admitted", () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "turn_perf_1" })],
    })
    const valuesSpy = vi.spyOn(mocks.registry!.collections.messages, "values")

    // Admission frame (seq 0) may check persistence once
    handleWorkStream(
      {
        type: "community:work.stream",
        channelId: "ch_wt_1",
        turnId: "turn_perf_1",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "start" },
      },
      { queryClient },
    )
    expect(valuesSpy).toHaveBeenCalledTimes(1)
    valuesSpy.mockClear()

    // 20 subsequent streaming deltas across both cloud WS and local SSE paths must NOT scan messages
    for (let seq = 1; seq <= 10; seq += 1) {
      handleWorkStream(
        {
          type: "community:work.stream",
          channelId: "ch_wt_1",
          turnId: "turn_perf_1",
          streamSeq: seq,
          patch: { op: "text_delta", blockIndex: 0, text: `-${seq}` },
        },
        { queryClient },
      )
    }
    for (let seq = 11; seq <= 20; seq += 1) {
      handleLocalWorkFrame(
        {
          type: "work:stream",
          channelId: "ch_wt_1",
          turnId: "turn_perf_1",
          streamSeq: seq,
          patch: { op: "text_delta", blockIndex: 0, text: `-${seq}` },
        },
        { queryClient },
      )
    }

    expect(valuesSpy).not.toHaveBeenCalled()
    expect(workStreamStore.state.get("ch_wt_1")?.streamSeq).toBe(20)
    expect(workStreamStore.state.get("ch_wt_1")?.blocks).toEqual([
      { kind: "text", text: "start-1-2-3-4-5-6-7-8-9-10-11-12-13-14-15-16-17-18-19-20" },
    ])

    // Already-persisted turn on admission scans once, finalizes/records it, and rejects subsequent frames without scanning
    mocks.registry!.collections.messages.set("m_already_persisted", {
      channelId: "ch_wt_1",
      clientNonce: "srv:work-turn:turn_persisted_old",
    })
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "turn_persisted_old" })],
    })
    handleWorkStream(
      {
        type: "community:work.stream",
        channelId: "ch_wt_1",
        turnId: "turn_persisted_old",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "stale" },
      },
      { queryClient },
    )
    expect(valuesSpy).toHaveBeenCalledTimes(1)
    valuesSpy.mockClear()

    handleLocalWorkFrame(
      {
        type: "work:stream",
        channelId: "ch_wt_1",
        turnId: "turn_persisted_old",
        streamSeq: 1,
        patch: { op: "text_delta", blockIndex: 0, text: "stale2" },
      },
      { queryClient },
    )
    expect(valuesSpy).not.toHaveBeenCalled()
    valuesSpy.mockRestore()
  })

  it("clears persistedTurnsByClient and lastServerUpdatedAtByClient via clearWorkEventClientState", () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "turn_logout_2", updatedAt: "2026-12-12T09:00:00.000Z" })],
    })

    markWorkThreadTurnPersisted(queryClient, "ch_wt_1", "turn_logout_1")
    patchWorkThreadCacheSafe(
      queryClient,
      makeThread({ status: "running", activeTurnId: "turn_logout_2", updatedAt: "2026-12-12T09:00:00.000Z" }),
      { source: "server" },
    )
    expect(hasPersistedWorkTurnMessage(queryClient, "ch_wt_1", "turn_logout_1")).toBe(true)

    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({ status: "idle", activeTurnId: null, updatedAt: "2026-12-12T08:00:00.000Z" }),
      },
      { queryClient },
    )
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]?.status).toBe("running")

    clearWorkEventClientState(queryClient)
    expect(hasPersistedWorkTurnMessage(queryClient, "ch_wt_1", "turn_logout_1")).toBe(false)

    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({ status: "idle", activeTurnId: null, updatedAt: "2026-12-12T08:00:00.000Z" }),
      },
      { queryClient },
    )
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]?.status).toBe("idle")
  })
})
