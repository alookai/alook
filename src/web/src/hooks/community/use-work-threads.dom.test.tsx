import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"
import type { WorkLiveTurnSnapshot, WorkThreadSummary } from "@alook/shared"
import { act, render, waitFor } from "@/test/react-dom-harness"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { handleWorkThreadUpdated, type WorkThreadsListData } from "@/lib/community/ws/work-events"
import { applyWorkStreamEvent, resetWorkStreamStore, workStreamStore } from "@/stores/community/work-stream"
import { useWorkLiveSnapshot, useWorkThreads } from "./use-work-threads"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  reconcile: vi.fn<() => Promise<void>>(),
}))

vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
}))
vi.mock("@/lib/community/messages/message-reconcile", () => ({
  reconcileFocusedMessageQueries: (...args: unknown[]) => mocks.reconcile(...(args as [])),
}))

function makeThread(overrides: Partial<WorkThreadSummary> = {}): WorkThreadSummary {
  return {
    channelId: "ch_wt_1",
    title: "Reconnect test",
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

function LiveSnapshotProbe({
  channelId,
  thread,
  machineOnline,
}: {
  channelId: string | null
  thread: WorkThreadSummary | null
  machineOnline: boolean
}) {
  useWorkLiveSnapshot(channelId, thread, machineOnline)
  return null
}

function ThreadsListProbe() {
  useWorkThreads()
  return null
}

function withQueryClient(client: QueryClient, node: ReactNode) {
  return <QueryClientProvider client={client}>{node}</QueryClientProvider>
}

describe("useWorkLiveSnapshot (reconnect reconcile & disconnect preservation)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetWorkStreamStore()
    mocks.reconcile.mockResolvedValue(undefined)
  })

  it("preserves live blocks when /live returns null while offline and refetches + hydrates metadata when machine reconnects", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const thread = makeThread({ status: "running", activeTurnId: "turn_1" })
    queryClient.setQueryData(communityKeys.workThreads(), { projects: [], threads: [thread] })

    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "turn_1",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Before disconnect." },
    })

    // First fetch while machine is offline returns live: null, thread still active -> must NOT clear live turn
    mocks.apiFetch.mockResolvedValueOnce({ thread, live: null })
    const view = render(
      withQueryClient(queryClient, <LiveSnapshotProbe channelId="ch_wt_1" thread={thread} machineOnline={false} />),
    )

    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    })
    expect(workStreamStore.state.get("ch_wt_1")?.blocks).toEqual([{ kind: "text", text: "Before disconnect." }])

    // Machine transitions offline -> online: triggers immediate /live refetch and reconciles snapshot metadata
    const pendingInput = {
      requestId: "req_reconnect",
      turnId: "turn_1",
      kind: "approval" as const,
      title: "Approve push?",
      options: [{ id: "approve", label: "Approve", style: "primary" as const }],
      createdAt: "2026-12-12T08:01:00.000Z",
    }
    const reconnectedSnapshot: WorkLiveTurnSnapshot = {
      channelId: "ch_wt_1",
      turnId: "turn_1",
      runtime: "codex",
      streamSeq: 1,
      blocks: [{ kind: "text", text: "Before disconnect. After reconnect." }],
      startedAt: "2026-12-12T08:00:00.000Z",
      pendingInput,
      sessionPhase: "waiting_input",
      usage: { inputTokens: 10_000, outputTokens: 2_000, contextPercent: 30 },
      subagents: [{ id: "sub_1", label: "Tester", status: "completed" }],
    }
    mocks.apiFetch.mockResolvedValueOnce({
      thread: makeThread({ status: "waiting_input", activeTurnId: "turn_1", updatedAt: "2026-12-12T08:01:00.000Z" }),
      live: reconnectedSnapshot,
    })

    view.rerender(
      withQueryClient(queryClient, <LiveSnapshotProbe channelId="ch_wt_1" thread={thread} machineOnline={true} />),
    )

    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
      expect(workStreamStore.state.get("ch_wt_1")?.pendingInput).toEqual(pendingInput)
    })
    expect(workStreamStore.state.get("ch_wt_1")?.blocks).toEqual([
      { kind: "text", text: "Before disconnect. After reconnect." },
    ])
    expect(workStreamStore.state.get("ch_wt_1")?.sessionPhase).toBe("waiting_input")
    expect(workStreamStore.state.get("ch_wt_1")?.usage?.contextPercent).toBe(30)
    expect(workStreamStore.state.get("ch_wt_1")?.subagents).toHaveLength(1)
  })

  it("preserves buffered gapped work:stream patches across a null /live response until retry returns the full snapshot", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const thread = makeThread({ status: "running", activeTurnId: "turn_gap" })
    queryClient.setQueryData(communityKeys.workThreads(), { projects: [], threads: [thread] })

    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "turn_gap",
      streamSeq: 2,
      patch: { op: "text_delta", blockIndex: 0, text: " world!" },
    })
    expect(workStreamStore.state.get("ch_wt_1")?.needsHydration).toBe(true)

    mocks.apiFetch
      .mockResolvedValueOnce({ thread, live: null })
      .mockResolvedValueOnce({
        thread,
        live: {
          channelId: "ch_wt_1",
          turnId: "turn_gap",
          runtime: "codex",
          streamSeq: 1,
          blocks: [{ kind: "text", text: "Hello" }],
          startedAt: "2026-12-12T08:00:00.000Z",
        } satisfies WorkLiveTurnSnapshot,
      })

    render(
      withQueryClient(queryClient, <LiveSnapshotProbe channelId="ch_wt_1" thread={thread} machineOnline={true} />),
    )

    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
      expect(workStreamStore.state.get("ch_wt_1")?.needsHydration).toBe(false)
    })
    expect(workStreamStore.state.get("ch_wt_1")?.streamSeq).toBe(2)
    expect(workStreamStore.state.get("ch_wt_1")?.blocks).toEqual([{ kind: "text", text: "Hello world!" }])
  })

  it("reconciles messages, updates thread cache to idle, and clears stale live stream when reconnect /live returns idle", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const activeThread = makeThread({ status: "running", activeTurnId: "turn_1" })
    queryClient.setQueryData(communityKeys.workThreads(), { projects: [], threads: [activeThread] })

    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "turn_1",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Streaming before offline." },
    })

    mocks.apiFetch.mockResolvedValueOnce({ thread: activeThread, live: null })
    const view = render(
      withQueryClient(queryClient, <LiveSnapshotProbe channelId="ch_wt_1" thread={activeThread} machineOnline={false} />),
    )
    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    })
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe("turn_1")

    const idleThread = makeThread({
      status: "idle",
      activeTurnId: null,
      updatedAt: "2026-12-12T08:02:00.000Z",
    })
    mocks.apiFetch.mockResolvedValueOnce({ thread: idleThread, live: null })

    view.rerender(
      withQueryClient(queryClient, <LiveSnapshotProbe channelId="ch_wt_1" thread={activeThread} machineOnline={true} />),
    )

    await waitFor(() => {
      expect(mocks.reconcile).toHaveBeenCalledWith(queryClient, "dm", "ch_wt_1")
      expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
    })
    const cached = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())
    expect(cached?.threads[0]?.status).toBe("idle")
    expect(cached?.threads[0]?.activeTurnId).toBeNull()
  })

  it("clears live turn and invalidates work threads list on /live HTTP 404", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const thread = makeThread({ status: "running", activeTurnId: "turn_404" })
    queryClient.setQueryData(communityKeys.workThreads(), { projects: [], threads: [thread] })
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "turn_404",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Stale live output" },
    })

    mocks.apiFetch.mockRejectedValueOnce(new ApiError("Thread not found", 404))
    render(
      withQueryClient(queryClient, <LiveSnapshotProbe channelId="ch_wt_1" thread={thread} machineOnline={true} />),
    )

    await waitFor(() => {
      expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: communityKeys.workThreads(), exact: true })
    })
  })

  it("does not fire duplicate /live fetches when switching channelId from an offline thread to an online thread", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const offlineThread = makeThread({ channelId: "ch_offline", machineId: "m_off", status: "running", activeTurnId: "turn_off" })
    const onlineThread = makeThread({ channelId: "ch_online", machineId: "m_on", status: "running", activeTurnId: "turn_on" })
    queryClient.setQueryData(communityKeys.workThreads(), { projects: [], threads: [offlineThread, onlineThread] })

    mocks.apiFetch
      .mockResolvedValueOnce({ thread: offlineThread, live: null })
      .mockResolvedValueOnce({
        thread: onlineThread,
        live: {
          channelId: "ch_online",
          turnId: "turn_on",
          runtime: "codex",
          streamSeq: 0,
          blocks: [{ kind: "text", text: "Online output" }],
          startedAt: "2026-12-12T08:00:00.000Z",
        } satisfies WorkLiveTurnSnapshot,
      })

    const view = render(
      withQueryClient(queryClient, <LiveSnapshotProbe channelId="ch_offline" thread={offlineThread} machineOnline={false} />),
    )
    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    })

    view.rerender(
      withQueryClient(queryClient, <LiveSnapshotProbe channelId="ch_online" thread={onlineThread} machineOnline={true} />),
    )
    await waitFor(() => {
      expect(workStreamStore.state.get("ch_online")?.turnId).toBe("turn_on")
    })
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
    expect(mocks.apiFetch.mock.calls.filter(([path]) => String(path).includes("ch_online"))).toHaveLength(1)
  })

  it("preserves ephemeral pendingInput, sessionPhase, and subagents across D1 useWorkThreads refetch before first work:stream", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const baseThread = makeThread({ status: "running", activeTurnId: "turn_meta" })
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [baseThread],
    })

    const pendingInput = {
      requestId: "req_early",
      turnId: "turn_meta",
      kind: "approval" as const,
      title: "Approve migration?",
      options: [{ id: "approve", label: "Approve", style: "primary" as const }],
      createdAt: "2026-12-12T08:00:10.000Z",
    }
    const subagents = [
      { id: "sub_early", label: "Reviewer", status: "running" as const, detail: "Checking schema" },
    ]

    handleWorkThreadUpdated(
      {
        type: "community:work_thread.updated",
        channelId: "ch_wt_1",
        thread: makeThread({
          status: "waiting_input",
          activeTurnId: "turn_meta",
          pendingInput,
          sessionPhase: "waiting_input",
          subagents,
        }),
      },
      { queryClient },
    )

    // No work:stream has arrived yet, and D1 refetch returns raw row without ephemeral fields
    mocks.apiFetch.mockResolvedValueOnce({
      projects: [],
      threads: [
        makeThread({
          status: "waiting_input",
          activeTurnId: "turn_meta",
          updatedAt: "2026-12-12T08:00:15.000Z",
        }),
      ],
    } satisfies WorkThreadsListData)

    render(withQueryClient(queryClient, <ThreadsListProbe />))
    await queryClient.refetchQueries({ queryKey: communityKeys.workThreads(), exact: true })

    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    })

    const merged = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]
    expect(merged?.pendingInput).toEqual(pendingInput)
    expect(merged?.sessionPhase).toBe("waiting_input")
    expect(merged?.subagents).toEqual(subagents)
    expect(workStreamStore.state.get("ch_wt_1")?.pendingInput).toEqual(pendingInput)
    expect(workStreamStore.state.get("ch_wt_1")?.sessionPhase).toBe("waiting_input")
    expect(workStreamStore.state.get("ch_wt_1")?.subagents).toEqual(subagents)
  })

  it("triggers a second /live fetch and hydrates when WORK_THREAD_UPDATED(T1) arrives while reconnect /live is in flight and settles with stale { T0, live: null }", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const threadT0 = makeThread({
      status: "running",
      activeTurnId: "turn_1",
      updatedAt: "2026-12-12T08:00:00.000Z",
    })
    const threadT1 = makeThread({
      status: "running",
      activeTurnId: "turn_1",
      updatedAt: "2026-12-12T08:01:00.000Z",
    })
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [],
      threads: [threadT0],
    })

    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "turn_1",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Before disconnect." },
    })

    mocks.apiFetch.mockResolvedValueOnce({ thread: threadT0, live: null })
    const view = render(
      withQueryClient(queryClient, <LiveSnapshotProbe channelId="ch_wt_1" thread={threadT0} machineOnline={false} />),
    )
    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    })

    let resolveInFlight!: (value: { thread?: WorkThreadSummary; live: WorkLiveTurnSnapshot | null }) => void
    const inFlightReconnect = new Promise<{ thread?: WorkThreadSummary; live: WorkLiveTurnSnapshot | null }>(
      (resolve) => { resolveInFlight = resolve },
    )
    const recoveredSnapshot: WorkLiveTurnSnapshot = {
      channelId: "ch_wt_1",
      turnId: "turn_1",
      runtime: "codex",
      streamSeq: 1,
      blocks: [{ kind: "text", text: "Before disconnect. Recovered on second /live." }],
      startedAt: "2026-12-12T08:00:00.000Z",
      sessionPhase: "running",
      usage: { inputTokens: 8_000, outputTokens: 1_500, contextPercent: 24 },
    }
    mocks.apiFetch
      .mockReturnValueOnce(inFlightReconnect)
      .mockResolvedValueOnce({ thread: threadT1, live: recoveredSnapshot })

    // Machine comes online -> starts in-flight reconnect /live fetch #2
    view.rerender(
      withQueryClient(queryClient, <LiveSnapshotProbe channelId="ch_wt_1" thread={threadT0} machineOnline={true} />),
    )
    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
    })

    // While fetch #2 is still in flight, WORK_THREAD_UPDATED(T1) arrives
    act(() => {
      handleWorkThreadUpdated(
        {
          type: "community:work_thread.updated",
          channelId: "ch_wt_1",
          thread: threadT1,
        },
        { queryClient },
      )
    })
    view.rerender(
      withQueryClient(queryClient, <LiveSnapshotProbe channelId="ch_wt_1" thread={threadT1} machineOnline={true} />),
    )
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2)

    // In-flight fetch #2 settles with stale { T0, live: null } -> must trigger fetch #3 and hydrate
    await act(async () => {
      resolveInFlight({ thread: threadT0, live: null })
      await inFlightReconnect
    })

    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(3)
      expect(workStreamStore.state.get("ch_wt_1")?.blocks).toEqual([
        { kind: "text", text: "Before disconnect. Recovered on second /live." },
      ])
    })
    expect(workStreamStore.state.get("ch_wt_1")?.usage?.contextPercent).toBe(24)
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]?.updatedAt).toBe(
      "2026-12-12T08:01:00.000Z",
    )
  })

  it("schedules 600ms timed retry when reconnect /live returns { active, live: null } (including olderThanCurrent) and recovers cleanly on retry", async () => {
    vi.useFakeTimers()
    try {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      })
      const threadT0 = makeThread({
        status: "running",
        activeTurnId: "turn_1",
        updatedAt: "2026-12-12T08:00:00.000Z",
      })
      const threadT1 = makeThread({
        status: "running",
        activeTurnId: "turn_1",
        updatedAt: "2026-12-12T08:01:00.000Z",
      })
      queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
        projects: [],
        threads: [threadT1],
      })

      applyWorkStreamEvent({
        type: "community:work.stream",
        channelId: "ch_wt_1",
        turnId: "turn_1",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "Before reconnect." },
      })

      const recoveredSnapshot: WorkLiveTurnSnapshot = {
        channelId: "ch_wt_1",
        turnId: "turn_1",
        runtime: "codex",
        streamSeq: 1,
        blocks: [{ kind: "text", text: "Before reconnect. Recovered on 600ms retry." }],
        startedAt: "2026-12-12T08:00:00.000Z",
        sessionPhase: "running",
      }

      mocks.apiFetch
        .mockResolvedValueOnce({ thread: threadT1, live: null })
        .mockResolvedValueOnce({ thread: threadT1, live: null })
        .mockResolvedValueOnce({ thread: threadT0, live: null })
        .mockResolvedValueOnce({ thread: threadT1, live: recoveredSnapshot })

      const view = render(
        withQueryClient(queryClient, <LiveSnapshotProbe channelId="ch_wt_1" thread={threadT1} machineOnline={false} />),
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(mocks.apiFetch).toHaveBeenCalledTimes(1)

      // Machine comes online -> immediate /live returns { active, live: null } -> schedules 600ms retry #1
      view.rerender(
        withQueryClient(queryClient, <LiveSnapshotProbe channelId="ch_wt_1" thread={threadT1} machineOnline={true} />),
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(mocks.apiFetch).toHaveBeenCalledTimes(2)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(590)
      })
      expect(mocks.apiFetch).toHaveBeenCalledTimes(2)

      // 600ms retry #1 returns stale { T0, live: null } (olderThanCurrent) -> still schedules 600ms retry #2
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(mocks.apiFetch).toHaveBeenCalledTimes(3)
      expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[0]?.updatedAt).toBe(
        "2026-12-12T08:01:00.000Z",
      )

      await act(async () => {
        await vi.advanceTimersByTimeAsync(590)
      })
      expect(mocks.apiFetch).toHaveBeenCalledTimes(3)

      // 600ms retry #2 returns live snapshot -> recovers cleanly and stops retrying
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(mocks.apiFetch).toHaveBeenCalledTimes(4)
      expect(workStreamStore.state.get("ch_wt_1")?.blocks).toEqual([
        { kind: "text", text: "Before reconnect. Recovered on 600ms retry." },
      ])

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
      })
      expect(mocks.apiFetch).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
    }
  })
})
