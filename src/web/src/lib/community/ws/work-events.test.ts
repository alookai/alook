import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { WorkThreadSummary } from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import { clearWorkEventClientState } from "@/lib/community/work/work-event-state"
import { runWorkMessagePersistedHooks } from "@/lib/community/work/work-lifecycle-hooks"
import { handleLocalWorkFrame } from "@/lib/community/work/local-work-events"
import {
  getWorkPendingTerminalTurns,
  isWorkTurnFinalized,
  markWorkLiveTurnCloudSynced,
  resetWorkStreamStore,
  startOptimisticWorkLiveTurn,
  workStreamStore,
} from "@/stores/community/work-stream"
import {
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
  useRealRegistry: false,
  registry: null as null | { collections: { messages: Map<string, { channelId: string; clientNonce?: string | null; embeds?: unknown[] }> } },
}))

vi.mock("@/lib/community/messages/message-reconcile", () => ({
  reconcileFocusedMessageQueries: (...args: unknown[]) => mocks.reconcile(...(args as [])),
}))
vi.mock("@/lib/community-db/collections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community-db/collections")>()
  return {
    ...actual,
    getCommunityDbRegistry: (queryClient: QueryClient) =>
      mocks.useRealRegistry ? actual.getCommunityDbRegistry(queryClient) : mocks.registry,
  }
})
vi.mock("@/lib/community-db/sync", () => ({
  retireCommunityChannelReading: (...args: unknown[]) => mocks.retire(...args),
  projectCommunityWsEventToDb: () => undefined,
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
    mocks.useRealRegistry = false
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

  it("drops empty failed local terminal turns immediately, while keeping non-empty failed turns until persistence", async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "wt_fail_empty_1" })],
    })

    // Empty failed turn (no assistant text) is dropped immediately instead of lingering as a zombie card
    handleLocalWorkFrame(
      {
        type: "work:turn_done",
        channelId: "ch_wt_1",
        turnId: "wt_fail_empty_1",
        status: "failed",
        blocks: [{ kind: "reasoning", text: "Thinking..." }],
        finalText: "",
        error: "API quota exceeded",
      },
      { queryClient },
    )
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()

    // Non-empty failed turn (produced partial assistant text) stays visible until cloud persistence reconciles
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
        blocks: [{ kind: "text", text: "Partial reply before error" }],
        finalText: "Partial reply before error",
        error: "API quota exceeded",
      },
      { queryClient },
    )
    expect(workStreamStore.state.get("ch_wt_1")?.terminal).toMatchObject({
      status: "failed",
      finalText: "Partial reply before error",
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

  it("does not scan registry.collections.messages.values() or inspect other channels' messages in hasPersistedWorkTurnMessage", () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "turn_perf_1" })],
    })
    queryClient.setQueryData(communityKeys.channelMessages("ch_wt_1"), {
      pages: [{ messages: [{ id: "m_wt_other_turn", seq: 1 }] }],
      pageParams: [{ mode: "newest" }],
    })
    mocks.registry!.collections.messages.set("m_wt_other_turn", {
      channelId: "ch_wt_1",
      clientNonce: "srv:work-turn:turn_unrelated",
    })
    // Another channel has a message with the exact same turnId nonce — must NEVER be inspected or matched!
    mocks.registry!.collections.messages.set("m_other_channel_same_turn", {
      channelId: "ch_other_99",
      clientNonce: "srv:work-turn:turn_perf_1",
      embeds: [{ kind: "work_turn", turnId: "turn_perf_1" }],
    })
    const valuesSpy = vi.spyOn(mocks.registry!.collections.messages, "values")
    const getSpy = vi.spyOn(mocks.registry!.collections.messages, "get")

    expect(hasPersistedWorkTurnMessage(queryClient, "ch_wt_1", "turn_perf_1")).toBe(false)
    expect(valuesSpy).not.toHaveBeenCalled()
    expect(getSpy).toHaveBeenCalledWith("m_wt_other_turn")
    expect(getSpy).not.toHaveBeenCalledWith("m_other_channel_same_turn")
    getSpy.mockClear()

    // Admission frame (seq 0) checks only ch_wt_1's window once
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
    expect(valuesSpy).not.toHaveBeenCalled()
    expect(getSpy).toHaveBeenCalledTimes(1)
    getSpy.mockClear()

    // 20 subsequent streaming deltas across both cloud WS and local SSE paths must NOT inspect messages at all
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
    expect(getSpy).not.toHaveBeenCalled()
    expect(workStreamStore.state.get("ch_wt_1")?.streamSeq).toBe(20)
    expect(workStreamStore.state.get("ch_wt_1")?.blocks).toEqual([
      { kind: "text", text: "start-1-2-3-4-5-6-7-8-9-10-11-12-13-14-15-16-17-18-19-20" },
    ])

    // Already-persisted turn in ch_wt_1's window is detected, recorded, and blocks subsequent frames without rescanning
    mocks.registry!.collections.messages.set("m_already_persisted", {
      channelId: "ch_wt_1",
      clientNonce: "srv:work-turn:turn_persisted_old",
    })
    queryClient.setQueryData(communityKeys.channelMessages("ch_wt_1"), {
      pages: [{ messages: [{ id: "m_wt_other_turn", seq: 1 }, { id: "m_already_persisted", seq: 2 }] }],
      pageParams: [{ mode: "newest" }],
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
    expect(valuesSpy).not.toHaveBeenCalled()
    expect(getSpy).toHaveBeenCalledWith("m_already_persisted")
    getSpy.mockClear()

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
    expect(getSpy).not.toHaveBeenCalled()
    valuesSpy.mockRestore()
    getSpy.mockRestore()
  })

  it("does not mutate workThreads() cache reference or run sortThreads on work:session usage/phase ticks", () => {
    const queryClient = new QueryClient()
    const threadA = makeThread({
      channelId: "ch_wt_1",
      status: "running",
      activeTurnId: "turn_sess_1",
      lastMessageAt: "2026-12-12T08:05:00.000Z",
      updatedAt: "2026-12-12T08:05:00.000Z",
    })
    const threadB = makeThread({
      channelId: "ch_wt_2",
      status: "idle",
      activeTurnId: null,
      lastMessageAt: "2026-12-12T08:00:00.000Z",
      updatedAt: "2026-12-12T08:00:00.000Z",
    })
    const initialList: WorkThreadsListData = { projects: [], threads: [threadA, threadB] }
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), initialList)

    const sortSpy = vi.spyOn(Array.prototype, "sort")
    try {
      // 1. Local SSE work:session usage/phase/subagents tick updates workStreamStore ONLY
      handleLocalWorkFrame(
        {
          type: "work:session",
          channelId: "ch_wt_1",
          turnId: "turn_sess_1",
          sessionPhase: "running",
          usage: { inputTokens: 1_200, outputTokens: 250, contextPercent: 14 },
          subagents: [{ id: "sa_1", label: "Explore", status: "running" }],
        },
        { queryClient },
      )
      expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())).toBe(initialList)
      expect(workStreamStore.state.get("ch_wt_1")).toMatchObject({
        turnId: "turn_sess_1",
        sessionPhase: "running",
        usage: { inputTokens: 1_200, outputTokens: 250, contextPercent: 14 },
      })

      // 2. Cloud WS work_thread.updated usage/phase tick (even with bumped updatedAt) updates workStreamStore ONLY
      handleWorkThreadUpdated(
        {
          type: "community:work_thread.updated",
          channelId: "ch_wt_1",
          thread: makeThread({
            channelId: "ch_wt_1",
            status: "running",
            activeTurnId: "turn_sess_1",
            sessionPhase: "compacting",
            lastUsage: { inputTokens: 4_000, outputTokens: 900, contextPercent: 32 },
            lastMessageAt: "2026-12-12T08:05:00.000Z",
            updatedAt: "2026-12-12T08:05:30.000Z",
          }),
        },
        { queryClient },
      )
      expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())).toBe(initialList)
      expect(workStreamStore.state.get("ch_wt_1")).toMatchObject({
        sessionPhase: "compacting",
        usage: { inputTokens: 4_000, outputTokens: 900, contextPercent: 32 },
      })
      expect(sortSpy).not.toHaveBeenCalled()

      // 3. Sidebar-visible metadata update (resolvedModel) updates cache in-place without calling sort when sort key unchanged
      handleLocalWorkFrame(
        {
          type: "work:session",
          channelId: "ch_wt_1",
          turnId: "turn_sess_1",
          resolvedModel: "gpt-5.4-pro",
        },
        { queryClient },
      )
      const afterModel = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())
      expect(afterModel).not.toBe(initialList)
      expect(afterModel?.threads[0]?.model).toBe("gpt-5.4-pro")
      expect(sortSpy).not.toHaveBeenCalled()
    } finally {
      sortSpy.mockRestore()
    }
  })

  it("lazily imports work-events in ws/registry.ts and drains queued work frames in strict FIFO order", async () => {
    const order: string[] = []
    let resolveWorkModule!: (mod: {
      handleWorkStream: (event: { streamSeq: number }) => void
      handleWorkThreadUpdated: (event: { channelId: string }) => void
    }) => void
    const deferredWorkModule = new Promise<{
      handleWorkStream: (event: { streamSeq: number }) => void
      handleWorkThreadUpdated: (event: { channelId: string }) => void
    }>((resolve) => {
      resolveWorkModule = resolve
    })

    vi.resetModules()
    vi.doMock("./work-events", () => deferredWorkModule)
    mocks.useRealRegistry = true
    try {
      const { dispatchCommunityWsEvent } = await import("./registry")
      const { createCommunityDbRegistry } = await import("@/lib/community-db/collections")
      const queryClient = new QueryClient()
      const runtime = createCommunityDbRegistry(queryClient, "u_lazy").runtime
      const context = {
        deliveryMode: "single" as const,
        queryClient,
        communityStore: runtime.ui,
        wsStore: runtime.ws,
        sub: {},
        viewerUserIdRef: { current: "u_lazy" },
        matchesFocus: () => false,
      }

      const p1 = dispatchCommunityWsEvent(
        {
          type: "community:work.stream",
          channelId: "ch_lazy",
          turnId: "turn_lazy",
          streamSeq: 0,
          patch: { op: "text_delta", blockIndex: 0, text: "A" },
        },
        context,
      )
      const p2 = dispatchCommunityWsEvent(
        {
          type: "community:work.stream",
          channelId: "ch_lazy",
          turnId: "turn_lazy",
          streamSeq: 1,
          patch: { op: "text_delta", blockIndex: 0, text: "B" },
        },
        context,
      )
      const p3 = dispatchCommunityWsEvent(
        {
          type: "community:work_thread.updated",
          channelId: "ch_lazy",
          thread: makeThread({ channelId: "ch_lazy" }),
        },
        context,
      )

      expect(order).toEqual([])

      resolveWorkModule({
        handleWorkStream: (event) => {
          order.push(`stream:${event.streamSeq}`)
        },
        handleWorkThreadUpdated: (event) => {
          order.push(`updated:${event.channelId}`)
        },
      })

      await Promise.all([p1, p2, p3])
      expect(order).toEqual(["stream:0", "stream:1", "updated:ch_lazy"])

      // Once loaded, subsequent work events dispatch synchronously
      const syncResult = dispatchCommunityWsEvent(
        {
          type: "community:work.stream",
          channelId: "ch_lazy",
          turnId: "turn_lazy",
          streamSeq: 2,
          patch: { op: "text_delta", blockIndex: 0, text: "C" },
        },
        context,
      )
      expect(syncResult).toBeUndefined()
      expect(order).toEqual(["stream:0", "stream:1", "updated:ch_lazy", "stream:2"])
    } finally {
      mocks.useRealRegistry = false
      vi.doUnmock("./work-events")
      vi.resetModules()
    }
  })

  it("drops queued work WS frames on sign-out or runtime lifecycle generation bump mid-lazy-import", async () => {
    let resolveWorkModule!: (mod: typeof import("./work-events")) => void
    const deferredWorkModule = new Promise<typeof import("./work-events")>((resolve) => {
      resolveWorkModule = resolve
    })

    vi.resetModules()
    vi.doMock("./work-events", () => deferredWorkModule)
    mocks.useRealRegistry = true
    try {
      const { dispatchCommunityWsEvent } = await import("./registry")
      const { createCommunityDbRegistry } = await import("@/lib/community-db/collections")
      const { retireCommunityAccount } = await import("@/lib/community/account-cache-lifecycle")
      const workStreamMod = await import("@/stores/community/work-stream")
      workStreamMod.resetWorkStreamStore()

      const qcA = new QueryClient()
      const regA = createCommunityDbRegistry(qcA, "user_a")
      const ctxA = {
        deliveryMode: "single" as const,
        queryClient: qcA,
        communityStore: regA.runtime.ui,
        wsStore: regA.runtime.ws,
        sub: {},
        viewerUserIdRef: { current: "user_a" },
        matchesFocus: () => false,
      }

      const qcB = new QueryClient()
      const regB = createCommunityDbRegistry(qcB, "user_b")
      const ctxB = {
        deliveryMode: "single" as const,
        queryClient: qcB,
        communityStore: regB.runtime.ui,
        wsStore: regB.runtime.ws,
        sub: {},
        viewerUserIdRef: { current: "user_b" },
        matchesFocus: () => false,
      }

      const qcC = new QueryClient()
      const regC = createCommunityDbRegistry(qcC, "user_c")
      const ctxC = {
        deliveryMode: "single" as const,
        queryClient: qcC,
        communityStore: regC.runtime.ui,
        wsStore: regC.runtime.ws,
        sub: {},
        viewerUserIdRef: { current: "user_c" },
        matchesFocus: () => false,
      }

      const pA1 = dispatchCommunityWsEvent(
        {
          type: "community:work.stream",
          channelId: "ch_user_a",
          turnId: "turn_user_a",
          streamSeq: 0,
          patch: { op: "text_delta", blockIndex: 0, text: "Secret A" },
        },
        ctxA,
      )
      const pA2 = dispatchCommunityWsEvent(
        {
          type: "community:work_thread.updated",
          channelId: "ch_user_a",
          thread: makeThread({ channelId: "ch_user_a", title: "Secret A Thread" }),
        },
        ctxA,
      )
      const pC1 = dispatchCommunityWsEvent(
        {
          type: "community:work.stream",
          channelId: "ch_user_c",
          turnId: "turn_user_c",
          streamSeq: 0,
          patch: { op: "text_delta", blockIndex: 0, text: "Stale Gen C" },
        },
        ctxC,
      )
      const pB1 = dispatchCommunityWsEvent(
        {
          type: "community:work.stream",
          channelId: "ch_user_b",
          turnId: "turn_user_b",
          streamSeq: 0,
          patch: { op: "text_delta", blockIndex: 0, text: "Active B" },
        },
        ctxB,
      )

      retireCommunityAccount(regA)
      regC.runtime.lifecycle.setState((state) => ({ ...state, generation: state.generation + 1 }))

      const actualWorkEvents = await vi.importActual<typeof import("./work-events")>("./work-events")
      actualWorkEvents.ensureWorkLifecycleHooksRegistered()
      resolveWorkModule(actualWorkEvents)

      await Promise.all([pA1, pA2, pC1, pB1])

      expect(workStreamMod.workStreamStore.state.get("ch_user_a")).toBeUndefined()
      expect(qcA.getQueryData(communityKeys.workThreads())).toBeUndefined()
      expect(workStreamMod.workStreamStore.state.get("ch_user_c")).toBeUndefined()
      expect(workStreamMod.workStreamStore.state.get("ch_user_b")?.blocks).toEqual([
        { kind: "text", text: "Active B" },
      ])
    } finally {
      mocks.useRealRegistry = false
      vi.doUnmock("./work-events")
      vi.resetModules()
    }
  })

  it("buffers persisted turn and pruned channel hooks in arrival order while work-events is lazy-loading", async () => {
    let resolveWorkModule!: (mod: typeof import("./work-events")) => void
    const deferredWorkModule = new Promise<typeof import("./work-events")>((resolve) => {
      resolveWorkModule = resolve
    })

    vi.resetModules()
    vi.doMock("./work-events", () => deferredWorkModule)
    mocks.useRealRegistry = true
    try {
      const { dispatchCommunityWsEvent } = await import("./registry")
      const { createCommunityDbRegistry } = await import("@/lib/community-db/collections")
      const hooksMod = await import("@/lib/community/work/work-lifecycle-hooks")
      const workStreamMod = await import("@/stores/community/work-stream")
      workStreamMod.resetWorkStreamStore()

      const queryClient = new QueryClient()
      const reg = createCommunityDbRegistry(queryClient, "u_order")
      queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
        projects: [],
        threads: [
          makeThread({ channelId: "ch_persist", status: "running", activeTurnId: "turn_p1" }),
          makeThread({ channelId: "ch_prune", status: "running", activeTurnId: "turn_del" }),
        ],
      })
      const context = {
        deliveryMode: "single" as const,
        queryClient,
        communityStore: reg.runtime.ui,
        wsStore: reg.runtime.ws,
        sub: {},
        viewerUserIdRef: { current: "u_order" },
        matchesFocus: () => false,
      }

      const p1 = dispatchCommunityWsEvent(
        {
          type: "community:work.stream",
          channelId: "ch_persist",
          turnId: "turn_p1",
          streamSeq: 0,
          patch: { op: "text_delta", blockIndex: 0, text: "Before persist" },
        },
        context,
      )
      hooksMod.runWorkMessagePersistedHooks(queryClient, {
        channelId: "ch_persist",
        clientNonce: "srv:work-turn:turn_p1",
        createdAt: "2026-12-12T08:30:00.000Z",
      })
      const p2 = dispatchCommunityWsEvent(
        {
          type: "community:work.stream",
          channelId: "ch_persist",
          turnId: "turn_p1",
          streamSeq: 1,
          patch: { op: "text_delta", blockIndex: 0, text: " Stale after persist" },
        },
        context,
      )
      const p3 = dispatchCommunityWsEvent(
        {
          type: "community:work_thread.updated",
          channelId: "ch_prune",
          thread: makeThread({ channelId: "ch_prune", status: "running", activeTurnId: "turn_del" }),
        },
        context,
      )
      hooksMod.runWorkPruneChannelHooks(queryClient, "ch_prune")

      const actualWorkEvents = await vi.importActual<typeof import("./work-events")>("./work-events")
      actualWorkEvents.ensureWorkLifecycleHooksRegistered()
      resolveWorkModule(actualWorkEvents)

      await Promise.all([p1, p2, p3])

      expect(workStreamMod.workStreamStore.state.get("ch_persist")).toBeUndefined()
      expect(workStreamMod.isWorkTurnFinalized("turn_p1")).toBe(true)
      const listAfter = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())
      expect(listAfter?.threads.find((t) => t.channelId === "ch_persist")).toMatchObject({
        status: "idle",
        activeTurnId: null,
        lastMessageAt: "2026-12-12T08:30:00.000Z",
      })
      expect(listAfter?.threads.find((t) => t.channelId === "ch_prune")).toBeUndefined()
      expect(workStreamMod.workStreamStore.state.get("ch_prune")).toBeUndefined()
    } finally {
      mocks.useRealRegistry = false
      vi.doUnmock("./work-events")
      vi.resetModules()
    }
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

  it("dispatches work turn persistence through runWorkMessagePersistedHooks from clientNonce or work_turn embed", () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "turn_hook_nonce" })],
    })
    startOptimisticWorkLiveTurn("ch_wt_1", "turn_hook_nonce")

    runWorkMessagePersistedHooks(queryClient, {
      channelId: "ch_wt_1",
      clientNonce: "srv:work-turn:turn_hook_nonce",
      createdAt: "2026-12-12T08:10:00.000Z",
    })
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]).toMatchObject({
      status: "idle",
      activeTurnId: null,
      lastMessageAt: "2026-12-12T08:10:00.000Z",
    })

    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "running", activeTurnId: "turn_hook_embed" })],
    })
    startOptimisticWorkLiveTurn("ch_wt_1", "turn_hook_embed")

    runWorkMessagePersistedHooks(queryClient, {
      channelId: "ch_wt_1",
      embeds: [{ kind: "work_turn", turnId: "turn_hook_embed" }],
      createdAt: "2026-12-12T08:11:00.000Z",
    })
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]).toMatchObject({
      status: "idle",
      activeTurnId: null,
      lastMessageAt: "2026-12-12T08:11:00.000Z",
    })
  })

  it("invalidates active workThreads once per turn when community:work.stream arrives on a stale idle cache without resurrecting an unverified ghost turn", () => {
    const queryClient = new QueryClient()
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ status: "idle", activeTurnId: null })],
    })

    handleWorkStream(
      {
        type: "community:work.stream",
        channelId: "ch_wt_1",
        turnId: "turn_remote_1",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "Working on Client A" },
      },
      { queryClient },
    )
    handleWorkStream(
      {
        type: "community:work.stream",
        channelId: "ch_wt_1",
        turnId: "turn_remote_1",
        streamSeq: 1,
        patch: { op: "text_delta", blockIndex: 0, text: "…" },
      },
      { queryClient },
    )

    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
    expect(invalidateSpy).toHaveBeenCalledTimes(1)
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: communityKeys.workThreads(),
      exact: true,
      refetchType: "active",
    })
  })

  it("P1-3: preserves optimistic Reading live turn when a concurrent idle WORK_THREAD_UPDATED (e.g. PATCH) arrives while sending", () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [makeThread({ title: "Original title", status: "idle", activeTurnId: null })],
    })

    startOptimisticWorkLiveTurn("ch_wt_1", "opt-reading-1", {
      sessionPhase: "reading",
      optimisticPending: true,
    })

    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({
          title: "Renamed while sending",
          status: "idle",
          activeTurnId: null,
          updatedAt: "2026-12-12T08:05:00.000Z",
        }),
      },
      { queryClient },
    )

    expect(workStreamStore.state.get("ch_wt_1")).toMatchObject({
      turnId: "opt-reading-1",
      sessionPhase: "reading",
      optimisticPending: true,
    })
    expect(mocks.reconcile).not.toHaveBeenCalled()
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]?.title).toBe(
      "Renamed while sending",
    )
  })

  it("syncs wsStore.activeWorkThreadsById on WORK_THREAD_UPDATED even when communityKeys.workThreads() cache is undefined", async () => {
    mocks.useRealRegistry = true
    try {
      const { createCommunityDbRegistry, registerCommunityDbRegistry } = await import("@/lib/community-db/collections")
      const queryClient = new QueryClient()
      const registry = createCommunityDbRegistry(queryClient, "u_owner")
      registerCommunityDbRegistry(registry)
      const send = (channelId: string, thread: WorkThreadSummary | null, deleted?: boolean) =>
        handleWorkThreadUpdated({ type: "community:work_thread.updated", channelId, thread, ...(deleted ? { deleted: true } : {}) }, { queryClient })

      send("ch_wt_live", makeThread({ channelId: "ch_wt_live", title: "Live running on server route", status: "running", activeTurnId: "wt_live_1", updatedAt: "2026-12-18T01:00:00.000Z" }))
      expect(queryClient.getQueryData(communityKeys.workThreads())).toBeUndefined()
      expect(registry.runtime.ws.get().activeWorkThreadsById.get("ch_wt_live")).toMatchObject({ channelId: "ch_wt_live", title: "Live running on server route", projectId: null })

      send("ch_wt_live", makeThread({ channelId: "ch_wt_live", title: "Live running on server route", status: "idle", activeTurnId: null, updatedAt: "2026-12-18T01:01:00.000Z" }))
      expect(registry.runtime.ws.get().activeWorkThreadsById.has("ch_wt_live")).toBe(false)

      send("ch_wt_del", makeThread({ channelId: "ch_wt_del", title: "Will be deleted", status: "running", activeTurnId: "wt_del_1", updatedAt: "2026-12-18T01:02:00.000Z" }))
      expect(registry.runtime.ws.get().activeWorkThreadsById.has("ch_wt_del")).toBe(true)
      send("ch_wt_del", null, true)
      expect(registry.runtime.ws.get().activeWorkThreadsById.has("ch_wt_del")).toBe(false)

      // Terminal cleanup matrix: archived, failed, waiting_input all remove from activeWorkThreadsById; patchCachedWorkThread syncs overlay
      for (const [id, patch] of [
        ["ch_wt_arch", { status: "running" as const, archivedAt: "2026-12-18T01:05:00.000Z" }],
        ["ch_wt_fail", { status: "failed" as const, activeTurnId: null }],
        ["ch_wt_wait", { status: "waiting_input" as const, activeTurnId: null }],
      ] as const) {
        send(id, makeThread({ channelId: id, title: id, status: "running", activeTurnId: `t_${id}`, updatedAt: "2026-12-18T01:03:00.000Z" }))
        expect(registry.runtime.ws.get().activeWorkThreadsById.has(id)).toBe(true)
        send(id, makeThread({ channelId: id, title: id, updatedAt: "2026-12-18T01:06:00.000Z", ...patch }))
        expect(registry.runtime.ws.get().activeWorkThreadsById.has(id)).toBe(false)
      }
      patchWorkThreadCacheSafe(queryClient, makeThread({ channelId: "ch_wt_patch", title: "Patched", status: "running", activeTurnId: "t_p", updatedAt: "2026-12-18T01:17:00.000Z" }))
      expect(registry.runtime.ws.get().activeWorkThreadsById.has("ch_wt_patch")).toBe(true)
      // +10min client clock local upsert is cleared cleanly by server snapshot (never treated as serverUpdatedAt)
      registry.runtime.ws.actions.applyBotRuntimeSnapshot([], [], "2026-12-18T01:08:00.000Z")
      expect(registry.runtime.ws.get().activeWorkThreadsById.has("ch_wt_patch")).toBe(false)
      // +10min client clock local idle patch never writes a local tombstone blocking a server snapshot
      const { patchCachedWorkThread } = await import("./work-events")
      patchCachedWorkThread(queryClient, "ch_wt_patch", (t) => ({ ...t, status: "idle", activeTurnId: null, updatedAt: "2026-12-18T01:18:00.000Z" }))
      registry.runtime.ws.actions.applyBotRuntimeSnapshot([], [{ channelId: "ch_wt_patch", title: "Server Live", projectId: null, projectName: null, updatedAt: "2026-12-18T01:09:00.000Z", lastMessageAt: "2026-12-18T01:09:00.000Z" }], "2026-12-18T01:09:05.000Z")
      expect(registry.runtime.ws.get().activeWorkThreadsById.has("ch_wt_patch")).toBe(true)
      // markWorkThreadTurnPersisted syncs overlay with server createdAt (blocks older snapshot) without clearing a different active turn
      patchWorkThreadCacheSafe(queryClient, makeThread({ channelId: "ch_wt_patch", title: "Server Live", status: "running", activeTurnId: "t_2", updatedAt: "2026-12-18T01:09:10.000Z" }), { source: "server" })
      markWorkThreadTurnPersisted(queryClient, "ch_wt_patch", "t_1", "2026-12-18T01:09:01.000Z")
      expect(registry.runtime.ws.get().activeWorkThreadsById.has("ch_wt_patch")).toBe(true)
      markWorkThreadTurnPersisted(queryClient, "ch_wt_patch", "t_2", "2026-12-18T01:09:20.000Z")
      expect(registry.runtime.ws.get().activeWorkThreadsById.has("ch_wt_patch")).toBe(false)
      registry.runtime.ws.actions.applyBotRuntimeSnapshot([], [{ channelId: "ch_wt_patch", title: "Server Live", projectId: null, projectName: null, updatedAt: "2026-12-18T01:09:10.000Z", lastMessageAt: "2026-12-18T01:09:10.000Z" }], "2026-12-18T01:09:15.000Z")
      expect(registry.runtime.ws.get().activeWorkThreadsById.has("ch_wt_patch")).toBe(false)

      // Guard mergeSafeNonStatusMetadata must NEVER leak local +10m prev.updatedAt into serverUpdatedAt or tombstones
      startOptimisticWorkLiveTurn("ch_wt_skew_run", "t_skew_run", { localPendingSync: true })
      patchWorkThreadCacheSafe(queryClient, makeThread({ channelId: "ch_wt_skew_run", title: "Local +10m", status: "running", activeTurnId: "t_skew_run", updatedAt: "2026-12-18T01:20:00.000Z" }))
      send("ch_wt_skew_run", makeThread({ channelId: "ch_wt_skew_run", title: "Retitled", status: "idle", activeTurnId: null, updatedAt: "2026-12-18T01:10:00.000Z" }))
      registry.runtime.ws.actions.applyBotRuntimeSnapshot([], [], "2026-12-18T01:10:05.000Z")
      expect(registry.runtime.ws.get().activeWorkThreadsById.has("ch_wt_skew_run")).toBe(false)

      markWorkThreadTurnPersisted(queryClient, "ch_wt_skew_idle", "t_skew_done")
      patchWorkThreadCacheSafe(queryClient, makeThread({ channelId: "ch_wt_skew_idle", title: "Local idle +10m", status: "idle", activeTurnId: null, updatedAt: "2026-12-18T01:20:00.000Z" }))
      patchWorkThreadCacheSafe(queryClient, makeThread({ channelId: "ch_wt_skew_idle", title: "Stale running", status: "running", activeTurnId: "t_skew_done", updatedAt: "2026-12-18T01:10:00.000Z" }), { source: "server" })
      registry.runtime.ws.actions.applyBotRuntimeSnapshot([], [{ channelId: "ch_wt_skew_idle", title: "Next Turn", projectId: null, projectName: null, updatedAt: "2026-12-18T01:11:00.000Z", lastMessageAt: "2026-12-18T01:11:00.000Z" }], "2026-12-18T01:11:05.000Z")
      expect(registry.runtime.ws.get().activeWorkThreadsById.has("ch_wt_skew_idle")).toBe(true)
    } finally {
      mocks.useRealRegistry = false
    }
  })
})
