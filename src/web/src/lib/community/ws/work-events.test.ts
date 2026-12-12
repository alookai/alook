import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { WorkThreadSummary } from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import { resetWorkStreamStore, workStreamStore } from "@/stores/community/work-stream"
import {
  handleWorkStream,
  handleWorkThreadUpdated,
  markWorkThreadTurnPersisted,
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
})
