import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"
import {
  WORK_LOCAL_MACHINE_HEADER,
  WORK_TURN_ID_REGEX,
  type WorkLiveTurnSnapshot,
  type WorkThreadSummary,
} from "@alook/shared"
import { act, render, renderHook, waitFor } from "@/test/react-dom-harness"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { retireCommunityAccount } from "@/lib/community/account-cache-lifecycle"
import {
  bindAccountLocalStorageOwner,
  clearAccountLocalStorage,
} from "@/lib/community/account-local-storage"
import {
  markLocalBridgeUnavailable,
  refreshLocalBridgeStatus,
  resetDesktopLocalBridgeForTest,
} from "@/lib/community/notifications/desktop-local-bridge"
import {
  resetDesktopLocalWorkBridgeForTest,
  type LocalWorkBridgeChannelEvent,
} from "@/lib/community/notifications/desktop-local-work-bridge"
import { handleLocalWorkFrame } from "@/lib/community/work/local-work-events"
import {
  handleWorkThreadUpdated,
  markWorkThreadTurnPersisted,
  pruneWorkThreadFromCache,
  type WorkThreadsListData,
} from "@/lib/community/ws/work-events"
import {
  applyWorkStreamEvent,
  clearWorkLiveTurn,
  getWorkPendingTerminalTurns,
  isWorkTurnFinalized,
  resetWorkStreamStore,
  startOptimisticWorkLiveTurn,
  useWorkLiveTurnOptimisticPending,
  workStreamStore,
} from "@/stores/community/work-stream"
import { useLocalWorkBridgeSubscription } from "./use-work-local-win"
import {
  useWorkProjectCollapseOverrides,
  useWorkSidebarOrderPrefs,
  useWorkThreadUnread,
} from "./use-work-threads-prefs"
import {
  checkWorkProjectCwd,
  pickDefaultWorkRuntime,
  useCreateWorkThread,
  useRespondWorkInput,
  useSendWorkTurn,
  useStopWorkThread,
  useUpdateWorkProject,
  useUpdateWorkThread,
  useWorkLiveSnapshot,
  useWorkThreads,
} from "./use-work-threads"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  toastApiError: vi.fn(),
  reconcile: vi.fn<() => Promise<void>>(),
  tauri: false,
  desktop: false,
  tauriInvoke: vi.fn(),
}))

vi.mock("@alook/shared/mode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/mode")>()
  return {
    ...actual,
    isTauri: () => mocks.tauri,
    isDesktop: () => mocks.desktop,
    tauriInvoke: mocks.tauriInvoke,
  }
})
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
  toastApiError: (...args: unknown[]) => mocks.toastApiError(...args),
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

function makeLiveSnapshot(
  overrides: Partial<WorkLiveTurnSnapshot> & { text?: string } = {},
): WorkLiveTurnSnapshot {
  const { text, ...rest } = overrides
  return {
    channelId: "ch_wt_1",
    turnId: "turn_1",
    runtime: "codex",
    streamSeq: 0,
    blocks: text !== undefined ? [{ kind: "text", text }] : [],
    startedAt: "2026-12-12T08:00:00.000Z",
    ...rest,
  }
}

function makeApprovalInput(overrides: { requestId?: string; turnId?: string; title?: string; createdAt?: string } = {}) {
  return {
    requestId: overrides.requestId ?? "req_1",
    turnId: overrides.turnId ?? "turn_1",
    kind: "approval" as const,
    title: overrides.title ?? "Approve?",
    options: [{ id: "approve", label: "Approve", style: "primary" as const }],
    createdAt: overrides.createdAt ?? "2026-12-12T08:00:00.000Z",
  }
}

function emitTextDelta(
  text: string,
  opts: { channelId?: string; turnId?: string; streamSeq?: number } = {},
) {
  applyWorkStreamEvent({
    type: "community:work.stream",
    channelId: opts.channelId ?? "ch_wt_1",
    turnId: opts.turnId ?? "turn_1",
    streamSeq: opts.streamSeq ?? 0,
    patch: { op: "text_delta", blockIndex: 0, text },
  })
}

function emitLocalTurnDone(
  queryClient: QueryClient,
  opts: {
    channelId?: string
    turnId: string
    text: string
    status?: "completed" | "interrupted"
  },
) {
  handleLocalWorkFrame(
    {
      type: "work:turn_done",
      channelId: opts.channelId ?? "ch_wt_1",
      turnId: opts.turnId,
      status: opts.status ?? "completed",
      blocks: [{ kind: "text", text: opts.text }],
      finalText: opts.text,
    },
    { queryClient },
  )
}

function mockLocalBridgeCommands(status = 202) {
  const calls: Array<{ path: string; method?: string; body?: Record<string, unknown> }> = []
  mocks.tauriInvoke.mockImplementation(
    async (cmd: string, args?: { path?: string; method?: string; body?: Record<string, unknown> }) => {
      if (cmd === "daemon_local_bridge_work_command" && args?.path) {
        calls.push({ path: args.path, method: args.method, body: args.body })
        return { ok: true, status, body: { ok: true } }
      }
      return undefined
    },
  )
  return {
    calls,
    paths: () => calls.map((call) => call.path),
  }
}

function mockLocalSnapshotOnce(
  channelId: string,
  live: WorkLiveTurnSnapshot | null,
  terminal: Record<string, unknown> | null = null,
) {
  mocks.tauriInvoke.mockImplementationOnce(async () => ({
    ok: true,
    status: 200,
    body: { ok: true, channelId, live, terminal },
  }))
}

async function flushMicrotasks(count = 2) {
  await act(async () => {
    for (let i = 0; i < count; i += 1) {
      await Promise.resolve()
    }
  })
}

type MutationApi = {
  send: ReturnType<typeof useSendWorkTurn>["mutateAsync"]
  respond: ReturnType<typeof useRespondWorkInput>["mutateAsync"]
  stop: ReturnType<typeof useStopWorkThread>["mutateAsync"]
}

function MutationProbe({
  currentUserId = "u_owner",
  onReady,
}: {
  currentUserId?: string
  onReady: (api: MutationApi) => void
}) {
  const send = useSendWorkTurn(currentUserId)
  const respond = useRespondWorkInput(currentUserId)
  const stop = useStopWorkThread(currentUserId)
  onReady({ send: send.mutateAsync, respond: respond.mutateAsync, stop: stop.mutateAsync })
  return null
}

function createWorkThreadsHarness(
  seed?: WorkThreadSummary[] | { projects?: WorkThreadsListData["projects"]; threads?: WorkThreadSummary[] },
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const seedThreads = (threads: WorkThreadSummary[], projects: WorkThreadsListData["projects"] = []) => {
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), { projects, threads })
  }
  if (Array.isArray(seed)) {
    seedThreads(seed)
  } else if (seed) {
    seedThreads(seed.threads ?? [], seed.projects ?? [])
  }
  return {
    queryClient,
    seedThreads,
    getData: () => queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads()),
    getThread: (index = 0) => queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads[index],
    render: (node: ReactNode) => render(withQueryClient(queryClient, node)),
    renderLiveProbe(props: {
      channelId: string | null
      thread: WorkThreadSummary | null
      machineOnline: boolean
      currentUserId?: string | null
    }) {
      const view = render(withQueryClient(queryClient, <LiveSnapshotProbe {...props} />))
      return {
        ...view,
        rerenderProbe: (next: typeof props) => view.rerender(withQueryClient(queryClient, <LiveSnapshotProbe {...next} />)),
      }
    },
    mountMutations(currentUserId = "u_owner") {
      let api!: MutationApi
      const view = render(withQueryClient(queryClient, <MutationProbe currentUserId={currentUserId} onReady={(a) => { api = a }} />))
      return { get api() { return api }, view }
    },
  }
}

function LiveSnapshotProbe({
  channelId,
  thread,
  machineOnline,
  currentUserId,
}: {
  channelId: string | null
  thread: WorkThreadSummary | null
  machineOnline: boolean
  currentUserId?: string | null
}) {
  useWorkLiveSnapshot(channelId, thread, machineOnline, currentUserId)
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
    mocks.tauri = false
    mocks.desktop = false
    mocks.tauriInvoke.mockReset()
    resetDesktopLocalBridgeForTest()
    resetDesktopLocalWorkBridgeForTest()
    resetWorkStreamStore()
    mocks.reconcile.mockResolvedValue(undefined)
  })

  it("preserves live blocks when /live returns null while offline and refetches + hydrates metadata when machine reconnects", async () => {
    const thread = makeThread({ status: "running", activeTurnId: "turn_1" })
    const h = createWorkThreadsHarness([thread])
    emitTextDelta("Before disconnect.")

    // First fetch while machine is offline returns live: null, thread still active -> must NOT clear live turn
    mocks.apiFetch.mockResolvedValueOnce({ thread, live: null })
    const view = h.renderLiveProbe({ channelId: "ch_wt_1", thread, machineOnline: false })

    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    })
    expect(workStreamStore.state.get("ch_wt_1")?.blocks).toEqual([{ kind: "text", text: "Before disconnect." }])

    // Machine transitions offline -> online: triggers immediate /live refetch and reconciles snapshot metadata
    const pendingInput = makeApprovalInput({
      requestId: "req_reconnect",
      title: "Approve push?",
      createdAt: "2026-12-12T08:01:00.000Z",
    })
    mocks.apiFetch.mockResolvedValueOnce({
      thread: makeThread({ status: "waiting_input", activeTurnId: "turn_1", updatedAt: "2026-12-12T08:01:00.000Z" }),
      live: makeLiveSnapshot({
        streamSeq: 1,
        text: "Before disconnect. After reconnect.",
        pendingInput,
        sessionPhase: "waiting_input",
        usage: { inputTokens: 10_000, outputTokens: 2_000, contextPercent: 30 },
        subagents: [{ id: "sub_1", label: "Tester", status: "completed" }],
      }),
    })

    view.rerenderProbe({ channelId: "ch_wt_1", thread, machineOnline: true })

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
    const thread = makeThread({ status: "running", activeTurnId: "turn_gap" })
    const h = createWorkThreadsHarness([thread])
    emitTextDelta(" world!", { turnId: "turn_gap", streamSeq: 2 })
    expect(workStreamStore.state.get("ch_wt_1")?.needsHydration).toBe(true)

    mocks.apiFetch
      .mockResolvedValueOnce({ thread, live: null })
      .mockResolvedValueOnce({
        thread,
        live: makeLiveSnapshot({ turnId: "turn_gap", streamSeq: 1, text: "Hello" }),
      })

    h.renderLiveProbe({ channelId: "ch_wt_1", thread, machineOnline: true })

    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
      expect(workStreamStore.state.get("ch_wt_1")?.needsHydration).toBe(false)
    })
    expect(workStreamStore.state.get("ch_wt_1")?.streamSeq).toBe(2)
    expect(workStreamStore.state.get("ch_wt_1")?.blocks).toEqual([{ kind: "text", text: "Hello world!" }])
  })

  it("reconciles messages, updates thread cache to idle, and clears stale live stream when reconnect /live returns idle", async () => {
    const activeThread = makeThread({ status: "running", activeTurnId: "turn_1" })
    const h = createWorkThreadsHarness([activeThread])
    emitTextDelta("Streaming before offline.")

    mocks.apiFetch.mockResolvedValueOnce({ thread: activeThread, live: null })
    const view = h.renderLiveProbe({ channelId: "ch_wt_1", thread: activeThread, machineOnline: false })
    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    })
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe("turn_1")

    const idleThread = makeThread({ status: "idle", activeTurnId: null, updatedAt: "2026-12-12T08:02:00.000Z" })
    mocks.apiFetch.mockResolvedValueOnce({ thread: idleThread, live: null })
    view.rerenderProbe({ channelId: "ch_wt_1", thread: activeThread, machineOnline: true })

    await waitFor(() => {
      expect(mocks.reconcile).toHaveBeenCalledWith(h.queryClient, "dm", "ch_wt_1")
      expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
    })
    expect(h.getThread()?.status).toBe("idle")
    expect(h.getThread()?.activeTurnId).toBeNull()
  })

  it("clears live turn and invalidates work threads list on /live HTTP 404", async () => {
    const thread = makeThread({ status: "running", activeTurnId: "turn_404" })
    const h = createWorkThreadsHarness([thread])
    const invalidateSpy = vi.spyOn(h.queryClient, "invalidateQueries")
    emitTextDelta("Stale live output", { turnId: "turn_404" })

    mocks.apiFetch.mockRejectedValueOnce(new ApiError("Thread not found", 404))
    h.renderLiveProbe({ channelId: "ch_wt_1", thread, machineOnline: true })

    await waitFor(() => {
      expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: communityKeys.workThreads(), exact: true })
    })
  })

  it("does not fire duplicate /live fetches when switching channelId from an offline thread to an online thread", async () => {
    const offlineThread = makeThread({ channelId: "ch_offline", machineId: "m_off", status: "running", activeTurnId: "turn_off" })
    const onlineThread = makeThread({ channelId: "ch_online", machineId: "m_on", status: "running", activeTurnId: "turn_on" })
    const h = createWorkThreadsHarness([offlineThread, onlineThread])

    mocks.apiFetch
      .mockResolvedValueOnce({ thread: offlineThread, live: null })
      .mockResolvedValueOnce({
        thread: onlineThread,
        live: makeLiveSnapshot({ channelId: "ch_online", turnId: "turn_on", text: "Online output" }),
      })

    const view = h.renderLiveProbe({ channelId: "ch_offline", thread: offlineThread, machineOnline: false })
    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    })

    view.rerenderProbe({ channelId: "ch_online", thread: onlineThread, machineOnline: true })
    await waitFor(() => {
      expect(workStreamStore.state.get("ch_online")?.turnId).toBe("turn_on")
    })
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
    expect(mocks.apiFetch.mock.calls.filter(([path]) => String(path).includes("ch_online"))).toHaveLength(1)
  })

  it("preserves ephemeral pendingInput, sessionPhase, and subagents across D1 useWorkThreads refetch before first work:stream", async () => {
    const h = createWorkThreadsHarness([makeThread({ status: "running", activeTurnId: "turn_meta" })])
    const pendingInput = makeApprovalInput({
      requestId: "req_early",
      turnId: "turn_meta",
      title: "Approve migration?",
      createdAt: "2026-12-12T08:00:10.000Z",
    })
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
      { queryClient: h.queryClient },
    )

    // No work:stream has arrived yet, and D1 refetch returns raw row without ephemeral fields
    mocks.apiFetch.mockResolvedValueOnce({
      projects: [],
      threads: [
        makeThread({ status: "waiting_input", activeTurnId: "turn_meta", updatedAt: "2026-12-12T08:00:15.000Z" }),
      ],
    } satisfies WorkThreadsListData)

    h.render(<ThreadsListProbe />)
    await h.queryClient.refetchQueries({ queryKey: communityKeys.workThreads(), exact: true })

    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    })

    const merged = h.getThread()
    expect(merged?.pendingInput).toEqual(pendingInput)
    expect(merged?.sessionPhase).toBe("waiting_input")
    expect(merged?.subagents).toEqual(subagents)
    expect(workStreamStore.state.get("ch_wt_1")?.pendingInput).toEqual(pendingInput)
    expect(workStreamStore.state.get("ch_wt_1")?.sessionPhase).toBe("waiting_input")
    expect(workStreamStore.state.get("ch_wt_1")?.subagents).toEqual(subagents)
  })

  it("triggers a second /live fetch and hydrates when WORK_THREAD_UPDATED(T1) arrives while reconnect /live is in flight and settles with stale { T0, live: null }", async () => {
    const threadT0 = makeThread({ status: "running", activeTurnId: "turn_1", updatedAt: "2026-12-12T08:00:00.000Z" })
    const threadT1 = makeThread({ status: "running", activeTurnId: "turn_1", updatedAt: "2026-12-12T08:01:00.000Z" })
    const h = createWorkThreadsHarness([threadT0])
    emitTextDelta("Before disconnect.")

    mocks.apiFetch.mockResolvedValueOnce({ thread: threadT0, live: null })
    const view = h.renderLiveProbe({ channelId: "ch_wt_1", thread: threadT0, machineOnline: false })
    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    })

    let resolveInFlight!: (value: { thread?: WorkThreadSummary; live: WorkLiveTurnSnapshot | null }) => void
    const inFlightReconnect = new Promise<{ thread?: WorkThreadSummary; live: WorkLiveTurnSnapshot | null }>(
      (resolve) => { resolveInFlight = resolve },
    )
    mocks.apiFetch
      .mockReturnValueOnce(inFlightReconnect)
      .mockResolvedValueOnce({
        thread: threadT1,
        live: makeLiveSnapshot({
          streamSeq: 1,
          text: "Before disconnect. Recovered on second /live.",
          sessionPhase: "running",
          usage: { inputTokens: 8_000, outputTokens: 1_500, contextPercent: 24 },
        }),
      })

    // Machine comes online -> starts in-flight reconnect /live fetch #2
    view.rerenderProbe({ channelId: "ch_wt_1", thread: threadT0, machineOnline: true })
    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
    })

    // While fetch #2 is still in flight, WORK_THREAD_UPDATED(T1) arrives
    act(() => {
      handleWorkThreadUpdated(
        { type: "community:work_thread.updated", channelId: "ch_wt_1", thread: threadT1 },
        { queryClient: h.queryClient },
      )
    })
    view.rerenderProbe({ channelId: "ch_wt_1", thread: threadT1, machineOnline: true })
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
    expect(h.getThread()?.updatedAt).toBe("2026-12-12T08:01:00.000Z")
  })

  it("schedules 600ms timed retry when reconnect /live returns { active, live: null } (including olderThanCurrent) and recovers cleanly on retry", async () => {
    vi.useFakeTimers()
    try {
      const threadT0 = makeThread({ status: "running", activeTurnId: "turn_1", updatedAt: "2026-12-12T08:00:00.000Z" })
      const threadT1 = makeThread({ status: "running", activeTurnId: "turn_1", updatedAt: "2026-12-12T08:01:00.000Z" })
      const h = createWorkThreadsHarness([threadT1])
      emitTextDelta("Before reconnect.")

      const recoveredSnapshot = makeLiveSnapshot({
        streamSeq: 1,
        text: "Before reconnect. Recovered on 600ms retry.",
        sessionPhase: "running",
      })
      mocks.apiFetch
        .mockResolvedValueOnce({ thread: threadT1, live: null })
        .mockResolvedValueOnce({ thread: threadT1, live: null })
        .mockResolvedValueOnce({ thread: threadT0, live: null })
        .mockResolvedValueOnce({ thread: threadT1, live: recoveredSnapshot })

      const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

      const view = h.renderLiveProbe({ channelId: "ch_wt_1", thread: threadT1, machineOnline: false })
      await advance(1)
      expect(mocks.apiFetch).toHaveBeenCalledTimes(1)

      // Machine comes online -> immediate /live returns { active, live: null } -> schedules 600ms retry #1
      view.rerenderProbe({ channelId: "ch_wt_1", thread: threadT1, machineOnline: true })
      await advance(1)
      expect(mocks.apiFetch).toHaveBeenCalledTimes(2)

      await advance(590)
      expect(mocks.apiFetch).toHaveBeenCalledTimes(2)

      // 600ms retry #1 returns stale { T0, live: null } (olderThanCurrent) -> still schedules 600ms retry #2
      await advance(15)
      await advance(1)
      expect(mocks.apiFetch).toHaveBeenCalledTimes(3)
      expect(h.getThread()?.updatedAt).toBe("2026-12-12T08:01:00.000Z")

      await advance(590)
      expect(mocks.apiFetch).toHaveBeenCalledTimes(3)

      // 600ms retry #2 returns live snapshot -> recovers cleanly and stops retrying
      await advance(15)
      await advance(1)
      expect(mocks.apiFetch).toHaveBeenCalledTimes(4)
      expect(workStreamStore.state.get("ch_wt_1")?.blocks).toEqual([
        { kind: "text", text: "Before reconnect. Recovered on 600ms retry." },
      ])

      await advance(2000)
      expect(mocks.apiFetch).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("Desktop Web Local-Win (Phase 3B)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.tauri = true
    mocks.desktop = true
    mocks.tauriInvoke.mockReset()
    mocks.apiFetch.mockReset()
    mocks.toastApiError.mockReset()
    resetDesktopLocalBridgeForTest()
    resetDesktopLocalWorkBridgeForTest()
    resetWorkStreamStore()
  })

  async function primeHealthyBridge(machineId = "m_1", ownerUserId = "u_owner") {
    mocks.tauriInvoke.mockResolvedValueOnce({
      available: true,
      protocolVersion: 1,
      machineId,
      ownerUserId,
    })
    await refreshLocalBridgeStatus()
  }

  it("local send succeeds immediately, optimistically starts live turn, syncs cloud with localDispatched:true + header, and sends ack-sync on 201", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const h = createWorkThreadsHarness([makeThread({ status: "idle", activeTurnId: null, externalSessionId: "ext_sess_resume_1" })])
    const local = mockLocalBridgeCommands(202)

    let resolveCloud!: (v: unknown) => void
    mocks.apiFetch.mockImplementationOnce(() => new Promise((r) => { resolveCloud = r }))
    const { api } = h.mountMutations()

    const result = await act(async () =>
      api.send({ channelId: "ch_wt_1", content: "Fix bug", clientNonce: "nonce_1" }),
    )
    expect(result.localDispatched).toBe(true)
    expect(result.turnId).toMatch(WORK_TURN_ID_REGEX)
    // Optimistically started BEFORE cloud settles
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe(result.turnId)
    expect(h.getThread()).toMatchObject({ status: "running", activeTurnId: result.turnId })

    expect(local.calls[0]).toEqual({
      path: "/v1/work/send",
      method: "POST",
      body: expect.objectContaining({
        machineId: "m_1",
        channelId: "ch_wt_1",
        turnId: result.turnId,
        prompt: "Fix bug",
        clientNonce: "nonce_1",
        runtime: "codex",
        externalSessionId: "ext_sess_resume_1",
      }),
    })

    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/work/threads/ch_wt_1/send",
      expect.objectContaining({
        method: "POST",
        headers: { [WORK_LOCAL_MACHINE_HEADER]: "m_1" },
      }),
    )
    const sentCloudBody = JSON.parse(String((mocks.apiFetch.mock.calls[0]?.[1] as { body: string }).body)) as Record<string, unknown>
    expect(sentCloudBody).toMatchObject({
      content: "Fix bug",
      clientNonce: "nonce_1",
      turnId: result.turnId,
      localDispatched: true,
    })

    // Cloud 201 -> calls /v1/work/ack-sync and patches cloud thread response
    await act(async () => {
      resolveCloud({
        thread: makeThread({ title: "Fix bug", status: "running", activeTurnId: result.turnId }),
        turnId: result.turnId,
        localDispatched: true,
      })
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(local.calls).toContainEqual({
        path: "/v1/work/ack-sync",
        method: "POST",
        body: { machineId: "m_1", channelId: "ch_wt_1", turnId: result.turnId },
      })
    })
    expect(h.getThread()?.title).toBe("Fix bug")
  })

  it("calls cancel-unsynced, clears optimistic live turn, rolls back cache, and surfaces error on cloud 409 / 403", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const h = createWorkThreadsHarness([makeThread({ status: "idle", activeTurnId: null, externalSessionId: "ext_sess_resume_1" })])
    const invalidateSpy = vi.spyOn(h.queryClient, "invalidateQueries")
    const local = mockLocalBridgeCommands(200)
    mocks.apiFetch.mockRejectedValueOnce(new ApiError("A turn is already running", 409))
    const { api } = h.mountMutations()

    const res = await act(async () => api.send({ channelId: "ch_wt_1", content: "Conflict" }))
    await waitFor(() => {
      expect(local.paths()).toContain("/v1/work/cancel-unsynced")
      expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
      expect(mocks.toastApiError).toHaveBeenCalled()
    })
    expect(h.getThread()?.status).toBe("idle")
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: communityKeys.workThreads(), exact: true })
    expect(res.turnId).toBeTruthy()
  })

  it("does NOT cancel local turn on cloud 500 or network error so local SSE keeps streaming for localOrigin reconciliation", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const h = createWorkThreadsHarness([makeThread({ status: "idle", activeTurnId: null })])
    const local = mockLocalBridgeCommands(202)
    mocks.apiFetch.mockRejectedValueOnce(new ApiError("Gateway timeout", 502))
    const { api } = h.mountMutations()

    const res = await act(async () => api.send({ channelId: "ch_wt_1", content: "Offline resilient" }))
    await flushMicrotasks()

    expect(local.paths()).toEqual(["/v1/work/send"])
    expect(local.paths()).not.toContain("/v1/work/cancel-unsynced")
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe(res.turnId)
    expect(mocks.toastApiError).not.toHaveBeenCalled()
  })

  it("falls back seamlessly to normal cloud send when local /v1/work/send fails immediately", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const h = createWorkThreadsHarness([makeThread({ status: "idle", activeTurnId: null })])

    mocks.tauriInvoke.mockResolvedValueOnce({ ok: false, status: 503, body: { error: "busy" } })
    mocks.apiFetch.mockResolvedValueOnce({
      thread: makeThread({ status: "running", activeTurnId: "cloud_turn_1" }),
      turnId: "cloud_turn_1",
      localDispatched: false,
    })
    const { api } = h.mountMutations()

    const res = await act(async () =>
      api.send({
        channelId: "ch_wt_1",
        content: "Fallback prompt",
        attachments: ["att_1"],
        attachmentRefs: [{ id: "att_1", filename: "a.png", contentType: "image/png", size: 12 }],
      }),
    )
    expect(res.turnId).toBe("cloud_turn_1")
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/work/threads/ch_wt_1/send",
      expect.objectContaining({ method: "POST" }),
    )
    const callInit = mocks.apiFetch.mock.calls[0]?.[1] as { headers?: Record<string, string>; body: string }
    expect(callInit.headers).toBeUndefined()
    const parsedBody = JSON.parse(callInit.body) as Record<string, unknown>
    expect(parsedBody.localDispatched).toBeUndefined()
    expect(parsedBody.turnId).toBeUndefined()
    expect(parsedBody.attachmentRefs).toBeUndefined()
    expect(parsedBody.attachments).toEqual(["att_1"])
  })

  it("falls back to cloud send on local status 0 (transport) and status 404 (older daemon)", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const h = createWorkThreadsHarness([makeThread({ status: "idle", activeTurnId: null })])
    const { api } = h.mountMutations()

    for (const status of [0, 404] as const) {
      mocks.apiFetch.mockReset()
      mocks.tauriInvoke.mockResolvedValueOnce({ ok: false, status, body: null })
      mocks.apiFetch.mockResolvedValueOnce({
        thread: makeThread({ status: "running", activeTurnId: `cloud_turn_${status}` }),
        turnId: `cloud_turn_${status}`,
        localDispatched: false,
      })

      const res = await act(async () => api.send({ channelId: "ch_wt_1", content: `Fallback ${status}` }))
      expect(res.turnId).toBe(`cloud_turn_${status}`)
      expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    }
  })

  it("does NOT fall back to cloud on local HTTP 409 for send, steer, or respond; invalidates workThreads and hydrates snapshot on send", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const h = createWorkThreadsHarness([makeThread({ status: "idle", activeTurnId: null })])
    const invalidateSpy = vi.spyOn(h.queryClient, "invalidateQueries")

    const snapshotPaths: string[] = []
    mocks.tauriInvoke.mockImplementation(async (cmd: string, args?: { path?: string }) => {
      if (cmd !== "daemon_local_bridge_work_command") return undefined
      if (args?.path === "/v1/work/send") {
        return { ok: false, status: 409, body: { error: "Phone turn already running" } }
      }
      if (args?.path?.startsWith("/v1/work/snapshot")) {
        snapshotPaths.push(args.path)
        return { ok: true, status: 200, body: { ok: true, channelId: "ch_wt_1", live: null, terminal: null } }
      }
      if (args?.path === "/v1/work/steer" || args?.path === "/v1/work/respond") {
        return { ok: false, status: 409, body: { error: "Turn is no longer active" } }
      }
      return undefined
    })

    const { api } = h.mountMutations()
    const catchError = async (fn: () => Promise<unknown>) => {
      let caught: unknown
      await act(async () => {
        try {
          await fn()
        } catch (err) {
          caught = err
        }
      })
      return caught
    }

    // 1. Local send 409 -> rejects ApiError(409), 0 cloud calls, invalidates workThreads, hydrates snapshot
    const sendError = await catchError(() => api.send({ channelId: "ch_wt_1", content: "Duplicate prompt" }))
    expect(sendError).toBeInstanceOf(ApiError)
    expect((sendError as ApiError).status).toBe(409)
    expect((sendError as ApiError).message).toBe("Phone turn already running")
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: communityKeys.workThreads(), exact: true })
    await waitFor(() => {
      expect(snapshotPaths).toHaveLength(1)
    })

    // 2. Local steer 409 -> rejects ApiError(409), 0 cloud calls
    h.seedThreads([makeThread({ status: "running", activeTurnId: "wt_active_1234" })])
    const steerError = await catchError(() => api.send({ channelId: "ch_wt_1", content: "Steer stale", mode: "steer" }))
    expect(steerError).toBeInstanceOf(ApiError)
    expect((steerError as ApiError).status).toBe(409)
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    // 3. Local respond 409 -> rejects ApiError(409), 0 cloud calls
    const respondError = await catchError(() =>
      api.respond({ channelId: "ch_wt_1", requestId: "req_1", turnId: "wt_active_1234", approved: true }),
    )
    expect(respondError).toBeInstanceOf(ApiError)
    expect((respondError as ApiError).status).toBe(409)
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it("executes local-first steer, respond, parallel stop, and check-cwd with seamless cloud fallback", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const running = makeThread({ status: "waiting_input", activeTurnId: "wt_active_1234" })
    const h = createWorkThreadsHarness([running])

    const localCalls: Array<{ path: string; body?: Record<string, unknown> }> = []
    mocks.tauriInvoke.mockImplementation(async (cmd: string, args?: { path?: string; body?: Record<string, unknown> }) => {
      if (cmd === "daemon_local_bridge_work_command" && args?.path) {
        localCalls.push({ path: args.path, body: args.body })
        if (args.path === "/v1/work/check-cwd") {
          return { ok: true, status: 200, body: { ok: true, exists: true, isGitRepo: true, gitBranch: "feat/local" } }
        }
        return { ok: true, status: 200, body: { ok: true } }
      }
      return undefined
    })
    mocks.apiFetch.mockResolvedValue({ ok: true, thread: running })
    const { api } = h.mountMutations()

    // 1. Steer
    const steerRes = await act(async () =>
      api.send({ channelId: "ch_wt_1", content: "Use vitest", mode: "steer" }),
    )
    expect(steerRes.localDispatched).toBe(true)
    expect(steerRes.steerId).toMatch(WORK_TURN_ID_REGEX)
    expect(localCalls[0]).toMatchObject({
      path: "/v1/work/steer",
      body: expect.objectContaining({ turnId: "wt_active_1234", steerId: steerRes.steerId, prompt: "Use vitest" }),
    })
    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledWith(
        "/api/work/threads/ch_wt_1/send",
        expect.objectContaining({ headers: { [WORK_LOCAL_MACHINE_HEADER]: "m_1" } }),
      )
    })

    // 2. Respond
    const respondRes = await act(async () =>
      api.respond({ channelId: "ch_wt_1", requestId: "req_1", turnId: "wt_active_1234", approved: true }),
    )
    expect(respondRes).toEqual({ ok: true, localDispatched: true })
    expect(localCalls[1]).toMatchObject({
      path: "/v1/work/respond",
      body: expect.objectContaining({ requestId: "req_1", turnId: "wt_active_1234", approved: true }),
    })
    expect(h.getThread()?.status).toBe("running")
    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledWith(
        "/api/work/threads/ch_wt_1/respond",
        expect.objectContaining({ headers: { [WORK_LOCAL_MACHINE_HEADER]: "m_1" } }),
      )
    })

    // 3. Stop (parallel local + cloud)
    await act(async () => {
      await api.stop("ch_wt_1")
    })
    expect(localCalls[2]).toMatchObject({
      path: "/v1/work/stop",
      body: { machineId: "m_1", channelId: "ch_wt_1", turnId: "wt_active_1234" },
    })
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/work/threads/ch_wt_1/stop", { method: "POST" })

    // 4. Check CWD (local-first without cloud round-trip, then cloud fallback when local fails)
    const cloudCallsBeforeCwd = mocks.apiFetch.mock.calls.length
    const localCwd = await checkWorkProjectCwd("m_1", "~/work/alook", "u_owner")
    expect(localCwd).toEqual({ ok: true, exists: true, isGitRepo: true, gitBranch: "feat/local" })
    expect(mocks.apiFetch.mock.calls.length).toBe(cloudCallsBeforeCwd)

    mocks.tauriInvoke.mockResolvedValueOnce({ ok: false, status: 500, body: null })
    mocks.apiFetch.mockResolvedValueOnce({ ok: true, exists: true, isGitRepo: false, gitBranch: null })
    const fallbackCwd = await checkWorkProjectCwd("m_1", "~/work/other", "u_owner")
    expect(fallbackCwd).toEqual({ ok: true, exists: true, isGitRepo: false, gitBranch: null })
    expect(mocks.apiFetch).toHaveBeenLastCalledWith(
      "/api/work/projects/check-cwd",
      { method: "POST", body: JSON.stringify({ machineId: "m_1", cwd: "~/work/other" }) },
    )
  })

  it("hydrates recently-finished (~30s) local terminal turn from /v1/work/snapshot on reload even before cloud commits", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const idleThread = makeThread({ status: "idle", activeTurnId: null, externalSessionId: "ext_sess_resume_1" })
    const h = createWorkThreadsHarness([idleThread])

    mockLocalSnapshotOnce("ch_wt_1", null, {
      type: "work:turn_done",
      channelId: "ch_wt_1",
      turnId: "wt_recent_done_1",
      status: "completed",
      blocks: [{ kind: "text", text: "Finished 5s ago locally!" }],
      finalText: "Finished 5s ago locally!",
    })

    h.renderLiveProbe({ channelId: "ch_wt_1", thread: idleThread, machineOnline: true, currentUserId: "u_owner" })

    await waitFor(() => {
      expect(workStreamStore.state.get("ch_wt_1")?.terminal).toMatchObject({
        status: "completed",
        finalText: "Finished 5s ago locally!",
      })
    })
    expect(workStreamStore.state.get("ch_wt_1")?.blocks).toEqual([{ kind: "text", text: "Finished 5s ago locally!" }])
    // P1-5: hydrating snap.terminal on idle thread must preserve lastMessageAt and updatedAt without fake nowIso
    expect(h.getThread()?.updatedAt).toBe("2026-12-12T08:00:00.000Z")
    expect(h.getThread()?.lastMessageAt).toBe("2026-12-12T08:00:00.000Z")
  })

  it("keeps localPendingSync turn alive and streaming after cloud 502 even when useWorkThreads refetches idle and skips cloud /live", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const h = createWorkThreadsHarness([makeThread({ status: "idle", activeTurnId: null })])

    mocks.tauriInvoke.mockImplementation(async (cmd: string, args?: { path?: string }) => {
      if (cmd === "daemon_local_bridge_work_command" && args?.path === "/v1/work/send") {
        return { ok: true, status: 202, body: { ok: true } }
      }
      if (cmd === "daemon_local_bridge_work_command" && args?.path?.startsWith("/v1/work/snapshot")) {
        return { ok: true, status: 200, body: { ok: true, channelId: "ch_wt_1", live: null, terminal: null } }
      }
      return undefined
    })

    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path.endsWith("/send")) {
        throw new ApiError("Bad gateway", 502)
      }
      if (path.startsWith("/api/work/threads?includeArchived=1")) {
        return {
          projects: [],
          threads: [makeThread({ status: "idle", activeTurnId: null, updatedAt: "2026-12-12T09:00:00.000Z" })],
        }
      }
      if (path.endsWith("/live")) {
        return {
          thread: makeThread({ status: "idle", activeTurnId: null, updatedAt: "2026-12-12T09:00:00.000Z" }),
          live: null,
        }
      }
      return {}
    })

    const { api } = h.mountMutations()
    const res = await act(async () => api.send({ channelId: "ch_wt_1", content: "Weak network prompt" }))
    await flushMicrotasks()

    const activeThread = h.getThread() ?? null
    expect(activeThread?.status).toBe("running")
    expect(activeThread?.activeTurnId).toBe(res.turnId)

    // Mount both useWorkThreads and useWorkLiveSnapshot -> cloud /live must stay disabled while localPendingSync
    h.render(
      <>
        <ThreadsListProbe />
        <LiveSnapshotProbe channelId="ch_wt_1" thread={activeThread} machineOnline={true} currentUserId="u_owner" />
      </>,
    )
    await h.queryClient.refetchQueries({ queryKey: communityKeys.workThreads(), exact: true })

    expect(mocks.apiFetch.mock.calls.some(([path]) => String(path).endsWith("/live"))).toBe(false)
    expect(h.getThread()?.status).toBe("running")
    expect(h.getThread()?.activeTurnId).toBe(res.turnId)

    // Subsequent local SSE frame still streams into wt_1
    act(() => {
      handleLocalWorkFrame(
        {
          type: "work:stream",
          channelId: "ch_wt_1",
          turnId: res.turnId!,
          streamSeq: 0,
          patch: { op: "text_delta", blockIndex: 0, text: "Still streaming offline!" },
        },
        { queryClient: h.queryClient },
      )
    })
    expect(workStreamStore.state.get("ch_wt_1")?.blocks).toEqual([{ kind: "text", text: "Still streaming offline!" }])
  })

  it("keeps thread idle when useWorkThreads refetches stale running/wt_1 after local work:turn_done(wt_1)", async () => {
    const h = createWorkThreadsHarness([makeThread({ status: "running", activeTurnId: "wt_1" })])
    emitLocalTurnDone(h.queryClient, { turnId: "wt_1", text: "Done locally" })
    expect(h.getThread()?.status).toBe("idle")

    mocks.apiFetch.mockResolvedValueOnce({
      projects: [],
      threads: [makeThread({ title: "Server title", status: "running", activeTurnId: "wt_1" })],
    } satisfies WorkThreadsListData)

    h.render(<ThreadsListProbe />)
    await h.queryClient.refetchQueries({ queryKey: communityKeys.workThreads(), exact: true })

    expect(h.getThread()).toMatchObject({ status: "idle", activeTurnId: null, title: "Server title" })
  })

  it("retries transient Turn-1-lag cloud 409 once after Turn 1 finalizes instead of aborting Turn 2 with cancel-unsynced", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const h = createWorkThreadsHarness([makeThread({ status: "running", activeTurnId: "wt_turn_1" })])
    // Turn 1 finishes locally (not yet persisted on cloud)
    emitLocalTurnDone(h.queryClient, { turnId: "wt_turn_1", text: "Turn 1 answer" })

    const local = mockLocalBridgeCommands(202)
    mocks.apiFetch
      .mockRejectedValueOnce(new ApiError("Turn 1 still committing", 409))
      .mockResolvedValueOnce({
        thread: makeThread({ status: "running", activeTurnId: "wt_turn_2_cloud" }),
        localDispatched: true,
      })

    const { api } = h.mountMutations()
    const res = await act(async () => api.send({ channelId: "ch_wt_1", content: "Immediate Turn 2" }))
    await flushMicrotasks()

    // Turn 1 stays preserved in pending terminal store; Turn 2 is NOT aborted by transient 409
    expect(getWorkPendingTerminalTurns("ch_wt_1").map((t) => t.turnId)).toEqual(["wt_turn_1"])
    expect(local.paths()).not.toContain("/v1/work/cancel-unsynced")
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe(res.turnId)

    // Turn 1 finalizes on cloud -> Turn 2 retries POST /send and receives ack-sync
    act(() => {
      markWorkThreadTurnPersisted(h.queryClient, "ch_wt_1", "wt_turn_1")
    })

    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
      expect(local.paths()).toContain("/v1/work/ack-sync")
    })
    expect(local.paths()).not.toContain("/v1/work/cancel-unsynced")
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe(res.turnId)
    expect(workStreamStore.state.get("ch_wt_1")?.localPendingSync).toBe(false)
  })

  it("preserves early local SSE work:waiting_input and work:session arriving before localWorkSend resolves", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const h = createWorkThreadsHarness([makeThread({ status: "idle", activeTurnId: null })])

    let resolveLocalSend!: (value: { ok: boolean; status: number; body: unknown }) => void
    let capturedTurnId = ""
    mocks.tauriInvoke.mockImplementation((cmd: string, args?: { path?: string; body?: { turnId?: string } }) => {
      if (cmd === "daemon_local_bridge_work_command" && args?.path === "/v1/work/send") {
        capturedTurnId = String(args.body?.turnId ?? "")
        return new Promise((resolve) => {
          resolveLocalSend = resolve
        })
      }
      return Promise.resolve({ ok: true, status: 200, body: { ok: true } })
    })
    mocks.apiFetch.mockImplementation(() => new Promise(() => {}))

    const { api } = h.mountMutations()
    let sendPromise!: Promise<unknown>
    act(() => {
      sendPromise = api.send({ channelId: "ch_wt_1", content: "Needs approval immediately" })
    })
    await waitFor(() => {
      expect(capturedTurnId).toMatch(WORK_TURN_ID_REGEX)
    })

    const earlyPendingInput = makeApprovalInput({
      requestId: "req_early_sse",
      turnId: capturedTurnId,
      title: "Run rm?",
      createdAt: "2026-12-12T08:05:00.000Z",
    })

    // Early local SSE arrives BEFORE localWorkSend resolves
    act(() => {
      handleLocalWorkFrame(
        {
          type: "work:session",
          channelId: "ch_wt_1",
          turnId: capturedTurnId,
          resolvedModel: "gpt-5.4-pro",
          gitBranch: "feat/early",
          sessionPhase: "running",
          subagents: [{ id: "sa_1", label: "Planner", status: "running" }],
        },
        { queryClient: h.queryClient },
      )
      handleLocalWorkFrame(
        {
          type: "work:waiting_input",
          channelId: "ch_wt_1",
          turnId: capturedTurnId,
          pendingInput: earlyPendingInput,
        },
        { queryClient: h.queryClient },
      )
    })

    await act(async () => {
      resolveLocalSend({ ok: true, status: 202, body: { ok: true } })
      await sendPromise
    })

    expect(h.getThread()).toMatchObject({
      status: "waiting_input",
      pendingInput: earlyPendingInput,
      sessionPhase: "waiting_input",
      model: "gpt-5.4-pro",
      gitBranch: "feat/early",
      subagents: [{ id: "sa_1", label: "Planner", status: "running" }],
    })
    expect(workStreamStore.state.get("ch_wt_1")).toMatchObject({
      turnId: capturedTurnId,
      pendingInput: earlyPendingInput,
      sessionPhase: "waiting_input",
      localPendingSync: true,
    })
  })

  it("ref-counts useLocalWorkBridgeSubscription per QueryClient, dedupes work:turn_done, and keeps SSE alive across transient bridge dips", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const h = createWorkThreadsHarness([makeThread({ status: "running", activeTurnId: "wt_dedupe_1" })])

    const createdChannels: Array<{ onmessage: (payload: LocalWorkBridgeChannelEvent) => void }> = []
    class FakeChannel {
      onmessage: (payload: LocalWorkBridgeChannelEvent) => void = () => {}
      constructor() {
        createdChannels.push(this)
      }
    }
    const prevTauri = (window as unknown as { __TAURI__?: unknown }).__TAURI__
    ;(window as unknown as { __TAURI__?: unknown }).__TAURI__ = { core: { Channel: FakeChannel } }

    try {
      mocks.tauriInvoke.mockImplementation(async (cmd: string) =>
        cmd === "daemon_local_bridge_work_subscribe" ? 7 : undefined,
      )

      function DualSubProbe() {
        useLocalWorkBridgeSubscription(true, "u_owner")
        useLocalWorkBridgeSubscription(true, "u_owner")
        return null
      }

      const setQueryDataSpy = vi.spyOn(h.queryClient, "setQueryData")
      const view = h.render(<DualSubProbe />)

      await waitFor(() => {
        expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_local_bridge_work_subscribe", {
          channel: createdChannels[0],
        })
      })
      expect(createdChannels).toHaveLength(1)

      let storeUpdates = 0
      const unsubStore = workStreamStore.subscribe(() => {
        storeUpdates += 1
      })
      const sendDoneFrame = (text: string) => {
        act(() => {
          createdChannels[0]?.onmessage({
            type: "frame",
            frame: {
              type: "work:turn_done",
              channelId: "ch_wt_1",
              turnId: "wt_dedupe_1",
              status: "completed",
              blocks: [{ kind: "text", text }],
              finalText: text,
            },
          })
        })
      }

      sendDoneFrame("Delivered once")
      expect(storeUpdates).toBe(1)
      expect(setQueryDataSpy).toHaveBeenCalledTimes(1)

      // Duplicate work:turn_done is ignored
      sendDoneFrame("Duplicate")
      expect(storeUpdates).toBe(1)
      expect(setQueryDataSpy).toHaveBeenCalledTimes(1)

      // P2-2: transient bridge unavailable flip must NOT unsubscribe active Channel loop
      act(() => {
        markLocalBridgeUnavailable()
      })
      expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_local_bridge_work_unsubscribe", expect.anything())

      unsubStore.unsubscribe()
      view.unmount()
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_local_bridge_work_unsubscribe", { registrationId: 7 })
    } finally {
      ;(window as unknown as { __TAURI__?: unknown }).__TAURI__ = prevTauri
    }
  })

  it("ignores stale snap.live for wt_old when wt_new is active and honors unmount cancellation after localWorkSnapshot", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const activeNewThread = makeThread({ status: "running", activeTurnId: "wt_new_1234" })
    const h = createWorkThreadsHarness([activeNewThread])

    // 1. snap.live for wt_old must NOT overwrite active wt_new
    mockLocalSnapshotOnce("ch_wt_1", makeLiveSnapshot({ turnId: "wt_old_1234", streamSeq: 3, text: "Stale old turn" }))
    mocks.apiFetch.mockResolvedValue({ thread: activeNewThread, live: null })

    const view = h.renderLiveProbe({ channelId: "ch_wt_1", thread: activeNewThread, machineOnline: true, currentUserId: "u_owner" })
    await flushMicrotasks()
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
    expect(h.getThread()?.activeTurnId).toBe("wt_new_1234")
    view.unmount()

    // 2. Unmounting while localWorkSnapshot is in flight cancels hydration
    const idleThread = makeThread({ channelId: "ch_wt_2", status: "idle", activeTurnId: null })
    h.seedThreads([idleThread])
    let resolveSnap!: (v: unknown) => void
    mocks.tauriInvoke.mockImplementationOnce(() => new Promise((resolve) => { resolveSnap = resolve }))
    const view2 = h.renderLiveProbe({ channelId: "ch_wt_2", thread: idleThread, machineOnline: true, currentUserId: "u_owner" })
    view2.unmount()
    await act(async () => {
      resolveSnap({
        ok: true,
        status: 200,
        body: {
          ok: true,
          channelId: "ch_wt_2",
          live: makeLiveSnapshot({ channelId: "ch_wt_2", turnId: "wt_after_unmount", text: "Should be ignored" }),
          terminal: null,
        },
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(workStreamStore.state.get("ch_wt_2")).toBeUndefined()
  })

  it("cancels unsynced local turn in onUnauthorized before redirect and preserves partial output when cloud stop returns stopped:false", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const idleThread = makeThread({ status: "idle", activeTurnId: null, externalSessionId: "ext_sess_resume_1" })
    const h = createWorkThreadsHarness([idleThread])
    const local = mockLocalBridgeCommands(202)

    let capturedOnUnauthorized: (() => Promise<boolean>) | undefined
    mocks.apiFetch.mockImplementationOnce(async (_path: string, init?: { onUnauthorized?: () => Promise<boolean> }) => {
      capturedOnUnauthorized = init?.onUnauthorized
      throw new ApiError("Bad gateway", 502)
    })

    const { api } = h.mountMutations()
    const sent = await act(async () => api.send({ channelId: "ch_wt_1", content: "Stoppable local turn" }))
    await flushMicrotasks(1)
    expect(capturedOnUnauthorized).toBeTypeOf("function")

    // P2-4: Stop while localPendingSync -> cloud returns stopped:false + idle -> must NOT finalize live turn
    mocks.apiFetch.mockResolvedValueOnce({ stopped: false, thread: idleThread })
    await act(async () => {
      await api.stop("ch_wt_1")
    })
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe(sent.turnId)

    // Daemon's work:turn_done(interrupted) partial output still renders
    act(() => {
      emitLocalTurnDone(h.queryClient, { turnId: sent.turnId!, status: "interrupted", text: "Partial interrupted output" })
    })
    expect(workStreamStore.state.get("ch_wt_1")?.terminal).toMatchObject({
      status: "interrupted",
      finalText: "Partial interrupted output",
    })

    // P2-3: Invoking onUnauthorized awaits localWorkCancelUnsynced and returns true
    const shouldRedirect = await capturedOnUnauthorized?.()
    expect(shouldRedirect).toBe(true)
    expect(local.calls).toContainEqual({
      path: "/v1/work/cancel-unsynced",
      method: "POST",
      body: { machineId: "m_1", channelId: "ch_wt_1", turnId: sent.turnId },
    })
  })

  it("keeps unpersisted wt_1 in workPendingTerminalStore across stop without active turnId or stopping wt_2", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const idleThread = makeThread({ status: "idle", activeTurnId: null })
    const h = createWorkThreadsHarness([makeThread({ status: "running", activeTurnId: "wt_1" })])
    emitLocalTurnDone(h.queryClient, { turnId: "wt_1", text: "Turn 1 pending persistence" })
    startOptimisticWorkLiveTurn("ch_wt_1", "wt_2", { sessionPhase: "running", localPendingSync: false })
    expect(getWorkPendingTerminalTurns("ch_wt_1").map((t) => t.turnId)).toEqual(["wt_1"])

    mocks.tauriInvoke.mockResolvedValue({ ok: true, status: 200, body: { ok: true } })
    mocks.apiFetch.mockResolvedValue({ stopped: true, thread: idleThread })

    const { api } = h.mountMutations()

    // Stopping wt_2 clears only wt_2, preserving unpersisted wt_1 in workPendingTerminalStore
    await act(async () => {
      await api.stop("ch_wt_1")
    })
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
    expect(getWorkPendingTerminalTurns("ch_wt_1").map((t) => t.turnId)).toEqual(["wt_1"])
    expect(isWorkTurnFinalized("wt_1")).toBe(false)

    // Subsequent stop when live turn is null (no turnId) also preserves wt_1
    await act(async () => {
      await api.stop("ch_wt_1")
    })
    expect(getWorkPendingTerminalTurns("ch_wt_1").map((t) => t.turnId)).toEqual(["wt_1"])

    markWorkThreadTurnPersisted(h.queryClient, "ch_wt_1", "wt_1")
    expect(getWorkPendingTerminalTurns("ch_wt_1")).toEqual([])
  })

  it("does NOT fire a zombie retry POST /send after waitForWorkTurnFinalized on delayed 409 when thread is deleted or Turn 2 is finalized", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const setupDelayed409 = async (channelId: string, priorTurnId: string, prompt: string) => {
      const h = createWorkThreadsHarness([makeThread({ channelId, status: "running", activeTurnId: priorTurnId })])
      emitLocalTurnDone(h.queryClient, { channelId, turnId: priorTurnId, text: "Prior answer" })
      mocks.tauriInvoke.mockResolvedValue({ ok: true, status: 202, body: { ok: true } })
      mocks.apiFetch.mockRejectedValueOnce(new ApiError("Prior turn committing", 409))
      const { api, view } = h.mountMutations()
      const sent = await act(async () => api.send({ channelId, content: prompt }))
      await flushMicrotasks()
      expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
      return { h, view, sent }
    }

    // Case 1: thread deleted while awaiting waitForWorkTurnFinalized
    const c1 = await setupDelayed409("ch_del_409", "wt_prior_1", "Turn 2 before delete")
    act(() => {
      pruneWorkThreadFromCache(c1.h.queryClient, "ch_del_409")
    })
    await flushMicrotasks(3)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    expect(mocks.toastApiError).not.toHaveBeenCalled()
    c1.view.unmount()

    // Case 2: Turn 2 itself is finalized before Turn 1 finishes committing
    mocks.apiFetch.mockReset()
    const c2 = await setupDelayed409("ch_fin_409", "wt_prior_2", "Turn 2 cancelled")
    act(() => {
      clearWorkLiveTurn("ch_fin_409", c2.sent.turnId!)
      markWorkThreadTurnPersisted(c2.h.queryClient, "ch_fin_409", "wt_prior_2")
    })
    await flushMicrotasks(3)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    expect(mocks.toastApiError).not.toHaveBeenCalled()
  })

  it("ignores snap.terminal when an active non-terminal live turn exists on the same channel, and clears externalSessionId on runtime change", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const idleThread = makeThread({ runtime: "codex", externalSessionId: "ext_codex_9", status: "idle", activeTurnId: null })
    const h = createWorkThreadsHarness([idleThread])

    // Active non-terminal live turn wt_active_2 must NOT be clobbered by snap.terminal for wt_old_1
    startOptimisticWorkLiveTurn("ch_wt_1", "wt_active_2", { sessionPhase: "running", localPendingSync: true })
    mockLocalSnapshotOnce("ch_wt_1", null, {
      type: "work:turn_done",
      channelId: "ch_wt_1",
      turnId: "wt_old_1",
      status: "completed",
      blocks: [{ kind: "text", text: "Old terminal" }],
      finalText: "Old terminal",
    })

    h.renderLiveProbe({ channelId: "ch_wt_1", thread: idleThread, machineOnline: true, currentUserId: "u_owner" })
    await flushMicrotasks()
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe("wt_active_2")
    expect(workStreamStore.state.get("ch_wt_1")?.terminal).toBeUndefined()

    // Finalize wt_active_2 so thread is idle, then verify useUpdateWorkThread externalSessionId handling
    act(() => {
      clearWorkLiveTurn("ch_wt_1", "wt_active_2")
    })

    // useUpdateWorkThread preserves externalSessionId on title update, clears it to null on runtime change
    const { result: updateResult } = renderHook(() => useUpdateWorkThread().mutateAsync, {
      wrapper: ({ children }) => withQueryClient(h.queryClient, children),
    })

    mocks.apiFetch.mockResolvedValueOnce({
      thread: makeThread({ runtime: "codex", title: "Renamed", status: "idle", activeTurnId: null }),
    })
    await act(async () => {
      await updateResult.current({ channelId: "ch_wt_1", title: "Renamed" })
    })
    expect(h.getThread()?.externalSessionId).toBe("ext_codex_9")

    mocks.apiFetch.mockResolvedValueOnce({
      thread: makeThread({ runtime: "claude", title: "Renamed", status: "idle", activeTurnId: null }),
    })
    await act(async () => {
      await updateResult.current({ channelId: "ch_wt_1", runtime: "claude" })
    })
    expect(h.getThread()).toMatchObject({ runtime: "claude", externalSessionId: null })

    // Stale ended codex WS event carrying old externalSessionId must NOT leak onto the switched claude thread
    act(() => {
      handleWorkThreadUpdated(
        {
          type: "community:work_thread.updated",
          channelId: "ch_wt_1",
          thread: makeThread({
            runtime: "codex",
            externalSessionId: "ext_codex_9",
            status: "running",
            activeTurnId: "wt_active_2",
          }),
        },
        { queryClient: h.queryClient },
      )
    })
    expect(h.getThread()).toMatchObject({ runtime: "claude", externalSessionId: null })
  })

  it("gates cloud /live fetch on !isLocal and falls back to cloud /live only when local snapshot fails", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const localRunningThread = makeThread({
      channelId: "ch_local_ok",
      machineId: "m_1",
      status: "running",
      activeTurnId: "wt_local_ok",
    })
    const h = createWorkThreadsHarness([localRunningThread])

    // 1. Healthy local snapshot succeeds -> ZERO cloud /live requests
    mockLocalSnapshotOnce(
      "ch_local_ok",
      makeLiveSnapshot({ channelId: "ch_local_ok", turnId: "wt_local_ok", streamSeq: 2, text: "Hydrated from local daemon" }),
    )

    const view = h.renderLiveProbe({ channelId: "ch_local_ok", thread: localRunningThread, machineOnline: true, currentUserId: "u_owner" })

    await waitFor(() => {
      expect(workStreamStore.state.get("ch_local_ok")?.blocks).toEqual([
        { kind: "text", text: "Hydrated from local daemon" },
      ])
    })
    expect(mocks.apiFetch.mock.calls.some(([path]) => String(path).endsWith("/live"))).toBe(false)

    // 2. Switching to a thread whose local snapshot fails -> automatically falls back to cloud /live
    const localFailingThread = makeThread({
      channelId: "ch_local_fail",
      machineId: "m_1",
      status: "running",
      activeTurnId: "wt_local_fail",
    })
    h.seedThreads([localRunningThread, localFailingThread])
    mocks.tauriInvoke.mockImplementationOnce(async () => ({ ok: false, status: 500, body: null }))
    mocks.apiFetch.mockResolvedValueOnce({
      thread: localFailingThread,
      live: makeLiveSnapshot({ channelId: "ch_local_fail", turnId: "wt_local_fail", streamSeq: 1, text: "Fallback from cloud /live" }),
    })

    view.rerenderProbe({ channelId: "ch_local_fail", thread: localFailingThread, machineOnline: true, currentUserId: "u_owner" })

    await waitFor(() => {
      expect(workStreamStore.state.get("ch_local_fail")?.blocks).toEqual([
        { kind: "text", text: "Fallback from cloud /live" },
      ])
    })
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/work/threads/ch_local_fail/live",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
  })

  it("retries cloud /live on Client B when an active turn initially returns live: null and then applies subsequent live WORK_STREAM deltas", async () => {
    vi.useFakeTimers()
    try {
      const runningThread = makeThread({
        channelId: "ch_xclient",
        machineId: "m_remote",
        status: "running",
        activeTurnId: "turn_x_1",
      })
      const h = createWorkThreadsHarness([runningThread])

      mocks.apiFetch
        .mockResolvedValueOnce({ thread: runningThread, live: null })
        .mockResolvedValueOnce({
          thread: runningThread,
          live: makeLiveSnapshot({
            channelId: "ch_xclient",
            turnId: "turn_x_1",
            runtime: "claude",
            streamSeq: 2,
            text: "Started on Client A. ",
            sessionPhase: "running",
          }),
        })

      h.renderLiveProbe({ channelId: "ch_xclient", thread: runningThread, machineOnline: true })
      await flushMicrotasks(1)
      expect(mocks.apiFetch).toHaveBeenCalledTimes(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(650)
      })
      expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
      expect(workStreamStore.state.get("ch_xclient")?.blocks).toEqual([
        { kind: "text", text: "Started on Client A. " },
      ])

      act(() => {
        emitTextDelta("Continuing live on Client B.", { channelId: "ch_xclient", turnId: "turn_x_1", streamSeq: 3 })
      })
      expect(workStreamStore.state.get("ch_xclient")?.blocks).toEqual([
        { kind: "text", text: "Started on Client A. Continuing live on Client B." },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it("re-hydrates local Desktop Client B when another client starts a turn on an already-open idle thread", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const idleThread = makeThread({ channelId: "ch_local_x", machineId: "m_1", status: "idle", activeTurnId: null })
    const h = createWorkThreadsHarness([idleThread])

    // Initial mount while idle -> local snapshot is empty
    mockLocalSnapshotOnce("ch_local_x", null)
    const view = h.renderLiveProbe({ channelId: "ch_local_x", thread: idleThread, machineOnline: true, currentUserId: "u_owner" })

    await waitFor(() => {
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_local_bridge_work_command", {
        path: "/v1/work/snapshot?channelId=ch_local_x&machineId=m_1",
        method: "GET",
      })
    })
    expect(mocks.apiFetch.mock.calls.some(([path]) => String(path).endsWith("/live"))).toBe(false)

    // Client A starts turn_remote_2 -> WORK_THREAD_UPDATED flips thread running on Client B
    const activeThread = makeThread({ channelId: "ch_local_x", machineId: "m_1", status: "running", activeTurnId: "turn_remote_2" })
    h.seedThreads([activeThread])
    mockLocalSnapshotOnce(
      "ch_local_x",
      makeLiveSnapshot({
        channelId: "ch_local_x",
        turnId: "turn_remote_2",
        streamSeq: 4,
        text: "Started on mobile, live on desktop",
        startedAt: "2026-12-12T08:05:00.000Z",
      }),
    )

    view.rerenderProbe({ channelId: "ch_local_x", thread: activeThread, machineOnline: true, currentUserId: "u_owner" })

    await waitFor(() => {
      expect(workStreamStore.state.get("ch_local_x")?.blocks).toEqual([
        { kind: "text", text: "Started on mobile, live on desktop" },
      ])
    })
    expect(mocks.apiFetch.mock.calls.some(([path]) => String(path).endsWith("/live"))).toBe(false)
  })

  it("forwards retryMessageId on local-bridge localDispatched mirror without bogus clientNonce and invokes onLocalHardReject on cloud 409", async () => {
    await primeHealthyBridge("m_1", "u_owner")
    const failedThread = makeThread({ status: "failed", activeTurnId: null, lastError: "Timed out" })
    const h = createWorkThreadsHarness([failedThread])
    const local = mockLocalBridgeCommands(202)

    mocks.apiFetch.mockResolvedValueOnce({
      thread: makeThread({ status: "running", activeTurnId: "wt_local_retry" }),
      turnId: "wt_local_retry",
      localDispatched: true,
      clearedMessageIds: ["m_err_1"],
    })

    const { api } = h.mountMutations()
    const res = await act(async () =>
      api.send({
        channelId: "ch_wt_1",
        content: "Retry me",
        retryMessageId: "m_user_retry",
        retryClientNonce: "cn_orig_1",
        attachmentRefs: [{ id: "att_1", filename: "a.png", contentType: "image/png", size: 64 }],
      }),
    )
    expect(res.localDispatched).toBe(true)
    expect(local.calls[0]?.path).toBe("/v1/work/send")
    expect(local.calls[0]?.body).toMatchObject({
      channelId: "ch_wt_1",
      prompt: "Retry me",
      clientNonce: "cn_orig_1",
      attachments: [{ id: "att_1", filename: "a.png", contentType: "image/png", size: 64 }],
    })

    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1))
    const mirrorBody = JSON.parse((mocks.apiFetch.mock.calls[0]?.[1] as { body: string }).body) as Record<string, unknown>
    expect(mirrorBody).toMatchObject({
      content: "Retry me",
      retryMessageId: "m_user_retry",
      turnId: res.turnId,
      localDispatched: true,
    })
    expect(mirrorBody.clientNonce).toBeUndefined()
    expect(mirrorBody.retryClientNonce).toBeUndefined()

    // Hard 409 cloud rejection on retry invokes onLocalHardReject callback
    mocks.apiFetch.mockRejectedValueOnce(new ApiError("Only failed work turns can be retried", 409))
    const onLocalHardReject = vi.fn()
    h.seedThreads([failedThread])
    await act(async () =>
      api.send({
        channelId: "ch_wt_1",
        content: "Retry conflict",
        retryMessageId: "m_user_retry",
        onLocalHardReject,
      }),
    )
    await waitFor(() => expect(onLocalHardReject).toHaveBeenCalledTimes(1))
  })
})

describe("work prefs cache lifecycle invalidation (P1-1)", () => {
  beforeEach(() => {
    window.localStorage.clear()
    clearAccountLocalStorage()
  })

  it("immediately clears mounted collapse, order, and unread caches on same-tab retireCommunityAccount and bindAccountLocalStorageOwner", () => {
    bindAccountLocalStorageOwner("user-a")
    window.localStorage.setItem(
      "alook:work-threads:unread:user-a",
      JSON.stringify({ seenAt: { ch_u1: "2026-12-12T08:00:00.000Z" }, unread: { ch_u1: true } }),
    )

    let latestState!: {
      collapseOverrides: Record<string, boolean>
      setProjectCollapsed: (projectId: string, collapsed: boolean) => void
      projectOrder: string[]
      threadOrderByGroup: Record<string, string[]>
      setProjectOrder: (projectIds: readonly string[]) => void
      setThreadGroupOrder: (groupKey: string, channelIds: readonly string[]) => void
      unreadChannelIds: ReadonlySet<string>
    }

    const emptyThreads: readonly WorkThreadSummary[] = []

    function PrefsProbe({ onSnapshot }: { onSnapshot: (snapshot: typeof latestState) => void }) {
      const { collapseOverrides, setProjectCollapsed } = useWorkProjectCollapseOverrides()
      const { projectOrder, threadOrderByGroup, setProjectOrder, setThreadGroupOrder } = useWorkSidebarOrderPrefs()
      const { unreadChannelIds } = useWorkThreadUnread(emptyThreads, null)
      onSnapshot({
        collapseOverrides,
        setProjectCollapsed,
        projectOrder,
        threadOrderByGroup,
        setProjectOrder,
        setThreadGroupOrder,
        unreadChannelIds,
      })
      return null
    }

    const view = render(<PrefsProbe onSnapshot={(snapshot) => { latestState = snapshot }} />)

    act(() => {
      latestState.setProjectCollapsed("proj_a", true)
      latestState.setProjectOrder(["proj_a", "proj_b"])
      latestState.setThreadGroupOrder("project:proj_a", ["ch_u1", "ch_u2"])
    })

    expect(latestState.collapseOverrides).toEqual({ proj_a: true })
    expect(latestState.projectOrder).toEqual(["proj_a", "proj_b"])
    expect(latestState.threadOrderByGroup).toEqual({ "project:proj_a": ["ch_u1", "ch_u2"] })
    expect(latestState.unreadChannelIds.has("ch_u1")).toBe(true)

    const queryClient = new QueryClient()
    const registry = createCommunityDbRegistry(queryClient, "user-a")

    act(() => {
      retireCommunityAccount(registry)
    })

    expect(latestState.collapseOverrides).toEqual({})
    expect(latestState.projectOrder).toEqual([])
    expect(latestState.threadOrderByGroup).toEqual({})
    expect(latestState.unreadChannelIds.size).toBe(0)

    act(() => {
      window.localStorage.setItem(
        "alook:work-threads:unread:user-a",
        JSON.stringify({ seenAt: { ch_u1: "2026-12-12T08:00:00.000Z" }, unread: { ch_u1: true } }),
      )
      bindAccountLocalStorageOwner("user-a")
      latestState.setProjectCollapsed("proj_a", true)
      latestState.setProjectOrder(["proj_a"])
    })
    expect(latestState.collapseOverrides).toEqual({ proj_a: true })
    expect(latestState.projectOrder).toEqual(["proj_a"])
    expect(latestState.unreadChannelIds.has("ch_u1")).toBe(true)

    act(() => {
      bindAccountLocalStorageOwner("user-b")
    })

    expect(latestState.collapseOverrides).toEqual({})
    expect(latestState.projectOrder).toEqual([])
    expect(latestState.threadOrderByGroup).toEqual({})
    expect(latestState.unreadChannelIds.size).toBe(0)

    act(() => {
      latestState.setProjectCollapsed("proj_b", true)
    })
    expect(window.localStorage.getItem("alook:work-threads:collapsed:user-b")).toBe(JSON.stringify({ proj_b: true }))
    expect(window.localStorage.getItem("alook:work-threads:collapsed:user-a")).toBeNull()

    view.unmount()
  })

  it("updates cached project defaults via useUpdateWorkProject and handles useWorkLiveSnapshot activeTurnId rollovers and null optimistic selector", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const initialProject = {
      id: "proj_1",
      machineId: "m_1",
      name: "alook",
      cwd: "/repo/alook",
      gitBranch: "main",
      defaultRuntime: "claude",
      defaultModel: "claude-sonnet-4-6",
      defaultEffort: "medium",
      createdAt: "2026-12-12T08:00:00.000Z",
      updatedAt: "2026-12-12T08:00:00.000Z",
    }
    const updatedProject = {
      ...initialProject,
      defaultModel: "claude-opus-4-6",
      defaultEffort: "high",
      updatedAt: "2026-12-12T08:05:00.000Z",
    }
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [initialProject],
      threads: [],
    })
    mocks.apiFetch.mockImplementation(async (path: string) => {
      if (path === "/api/work/projects/proj_1") return { project: updatedProject }
      if (path.endsWith("/live")) {
        return {
          thread: makeThread({ status: "running", activeTurnId: "turn_roll_2" }),
          live: {
            channelId: "ch_wt_1",
            turnId: "turn_roll_2",
            runtime: "claude",
            streamSeq: 0,
            blocks: [{ kind: "text", text: "Rolled over" }],
            startedAt: "2026-12-12T08:06:00.000Z",
          },
        }
      }
      return { projects: [updatedProject], threads: [] }
    })

    let captured!: {
      mutateProject: ReturnType<typeof useUpdateWorkProject>["mutateAsync"]
      nullOptimistic: boolean
    }
    function ProjectAndRolloverProbe({
      thread,
      onCapture,
    }: {
      thread: WorkThreadSummary
      onCapture: (next: typeof captured) => void
    }) {
      const updateProject = useUpdateWorkProject()
      const nullOptimistic = useWorkLiveTurnOptimisticPending(null)
      onCapture({ mutateProject: updateProject.mutateAsync, nullOptimistic })
      useWorkLiveSnapshot("ch_wt_1", thread, true, "u_owner")
      return null
    }

    const onCapture = (next: typeof captured) => {
      captured = next
    }
    const thread1 = makeThread({ status: "running", activeTurnId: "turn_roll_1" })
    const view = render(
      withQueryClient(queryClient, <ProjectAndRolloverProbe thread={thread1} onCapture={onCapture} />),
    )
    expect(captured.nullOptimistic).toBe(false)

    await act(async () => {
      await captured.mutateProject({ projectId: "proj_1", defaultModel: "claude-opus-4-6", defaultEffort: "high" })
    })
    expect(queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.projects[0]).toEqual(updatedProject)

    await waitFor(() => {
      expect(mocks.apiFetch.mock.calls.some(([p]) => String(p).endsWith("/live"))).toBe(true)
    })
    const liveCallsBeforeRollover = mocks.apiFetch.mock.calls.filter(([p]) => String(p).endsWith("/live")).length

    // Rolling over to a turn already live & hydrated skips redundant /live refetch
    startOptimisticWorkLiveTurn("ch_wt_1", "turn_roll_already")
    view.rerender(
      withQueryClient(
        queryClient,
        <ProjectAndRolloverProbe
          thread={makeThread({ status: "running", activeTurnId: "turn_roll_already" })}
          onCapture={onCapture}
        />,
      ),
    )
    expect(mocks.apiFetch.mock.calls.filter(([p]) => String(p).endsWith("/live")).length).toBe(liveCallsBeforeRollover)

    // Rolling over to an unhydrated turn triggers /live refetch
    view.rerender(
      withQueryClient(
        queryClient,
        <ProjectAndRolloverProbe
          thread={makeThread({ status: "running", activeTurnId: "turn_roll_2" })}
          onCapture={onCapture}
        />,
      ),
    )
    await waitFor(() => {
      expect(mocks.apiFetch.mock.calls.filter(([p]) => String(p).endsWith("/live")).length).toBeGreaterThan(liveCallsBeforeRollover)
    })

    view.unmount()
  })

  it("captures first_human_message with conversationType=workbench on human send and input response", async () => {
    const analytics = await import("@/lib/product-analytics")
    const spy = vi.spyOn(analytics, "captureFirstHumanMessage").mockImplementation(() => {})
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    mocks.apiFetch
      .mockResolvedValueOnce({ thread: makeThread({ status: "running", activeTurnId: "wt_send_1" }), turnId: "wt_send_1" })
      .mockResolvedValueOnce({ ok: true })
    try {
      const { result, unmount } = renderHook(
        () => ({ send: useSendWorkTurn("u_owner").mutateAsync, respond: useRespondWorkInput("u_owner").mutateAsync }),
        { wrapper: ({ children }) => withQueryClient(queryClient, children) },
      )
      await act(async () => {
        await result.current.send({ channelId: "ch_wt_1", content: "Run tests" })
      })
      await act(async () => {
        await result.current.respond({ channelId: "ch_wt_1", requestId: "req_1", turnId: "wt_send_1", optionId: "yes" })
      })
      expect(spy.mock.calls).toEqual([
        ["u_owner", "workbench", undefined],
        ["u_owner", "workbench", undefined],
      ])
      unmount()
    } finally {
      spy.mockRestore()
    }
  })

  it("pickDefaultWorkRuntime falls back to codex when machine is missing or empty, and skips unhealthy majority bot runtimes", () => {
    expect(pickDefaultWorkRuntime(undefined)).toBe("codex")
    expect(pickDefaultWorkRuntime({ id: "m_empty", displayName: "Empty", status: "online", availableRuntimes: [] } as never)).toBe("codex")
    expect(
      pickDefaultWorkRuntime(
        {
          id: "m_mixed",
          displayName: "Mixed",
          status: "online",
          availableRuntimes: [
            { id: "codex-app", status: "unhealthy" },
            { id: "claude", status: "healthy" },
            { id: "agy", status: "healthy" },
          ],
        } as never,
        [
          { runtime: "codex-app", isActive: true },
          { runtime: "codex-app", isActive: true },
          { runtime: "agy", isActive: true },
        ],
      ),
    ).toBe("agy")
  })

  it("useCreateWorkThread backfills null project defaults optimistically without overwriting existing project defaults", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    const blankProject = {
      id: "proj_blank",
      machineId: "m_1",
      name: "Blank",
      cwd: "/repo/blank",
      gitBranch: "main",
      defaultRuntime: null,
      defaultModel: null,
      defaultEffort: null,
      createdAt: "2026-12-12T08:00:00.000Z",
      updatedAt: "2026-12-12T08:00:00.000Z",
    }
    const configuredProject = {
      ...blankProject,
      id: "proj_set",
      name: "Configured",
      cwd: "/repo/configured",
      defaultRuntime: "claude",
      defaultModel: "claude-sonnet-4-6",
      defaultEffort: "medium",
    }
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), {
      projects: [blankProject, configuredProject],
      threads: [],
    })

    const createdBlank = makeThread({
      channelId: "ch_new_blank",
      projectId: "proj_blank",
      runtime: "codex-app",
      model: "gpt-5.4",
      effort: "high",
    })
    const createdConfigured = makeThread({
      channelId: "ch_new_set",
      projectId: "proj_set",
      runtime: "agy",
      model: "gemini-3.1-pro",
      effort: "low",
    })
    mocks.apiFetch
      .mockResolvedValueOnce({ thread: createdBlank })
      .mockResolvedValueOnce({ thread: createdConfigured })

    const { result, unmount } = renderHook(
      () => useCreateWorkThread().mutateAsync,
      { wrapper: ({ children }) => withQueryClient(queryClient, children) },
    )

    await act(async () => {
      await result.current({ projectId: "proj_blank", runtime: "codex-app", model: "gpt-5.4", effort: "high" })
    })
    const afterBlank = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())
    expect(afterBlank?.projects.find((p) => p.id === "proj_blank")).toMatchObject({
      defaultRuntime: "codex-app",
      defaultModel: "gpt-5.4",
      defaultEffort: "high",
    })

    await act(async () => {
      await result.current({ projectId: "proj_set", runtime: "agy", model: "gemini-3.1-pro", effort: "low" })
    })
    const afterSet = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())
    expect(afterSet?.projects.find((p) => p.id === "proj_set")).toMatchObject({
      defaultRuntime: "claude",
      defaultModel: "claude-sonnet-4-6",
      defaultEffort: "medium",
    })
    unmount()
  })

  it("emits work.steer, work.stop, and work.turn TTFT/complete across cloud_ws and local_bridge", async () => {
    const { captureAnalyticsBeaconEvents } = await import("@/test/analytics-test-helpers")
    const workEvents = await import("@/lib/community/ws/work-events")
    const analytics = captureAnalyticsBeaconEvents()

    const thread = makeThread({ channelId: "ch_tel_wt", status: "idle", activeTurnId: null, machineId: null })
    const h = createWorkThreadsHarness([thread])
    const { result: sendHook, unmount: unmountSend } = renderHook(
      () => useSendWorkTurn("u_owner"),
      { wrapper: ({ children }) => withQueryClient(h.queryClient, children) },
    )
    const { result: stopHook, unmount: unmountStop } = renderHook(
      () => useStopWorkThread("u_owner"),
      { wrapper: ({ children }) => withQueryClient(h.queryClient, children) },
    )
    try {
      // 1. Send turn (cloud_ws) -> message.send ok + work.turn ttft + work.turn failed
      mocks.apiFetch.mockResolvedValueOnce({
        mode: "send",
        turnId: "turn_cloud_1",
        thread: makeThread({ channelId: "ch_tel_wt", status: "running", activeTurnId: "turn_cloud_1" }),
      })
      await act(async () => {
        await sendHook.current.mutateAsync({ channelId: "ch_tel_wt", content: "Run tests", mode: "send" })
      })
      act(() => {
        workEvents.handleWorkStream(
          {
            type: "community:work.stream",
            channelId: "ch_tel_wt",
            turnId: "turn_cloud_1",
            streamSeq: 0,
            patch: { op: "text_delta", blockIndex: 0, text: "hi" },
          },
          { queryClient: h.queryClient },
        )
        handleWorkThreadUpdated(
          {
            type: "community:work_thread.updated",
            channelId: "ch_tel_wt",
            thread: makeThread({
              channelId: "ch_tel_wt",
              status: "failed",
              activeTurnId: null,
              lastError: "runtime crashed",
              updatedAt: "2026-12-12T08:02:00.000Z",
            }),
          },
          { queryClient: h.queryClient },
        )
      })

      // 2. Steer turn -> work.steer ok + error
      mocks.apiFetch.mockResolvedValueOnce({ mode: "steer", turnId: "turn_cloud_1", steerId: "ws_1" })
      await act(async () => {
        await sendHook.current.mutateAsync({ channelId: "ch_tel_wt", content: "Pivot", mode: "steer" })
      })
      mocks.apiFetch.mockRejectedValueOnce(Object.assign(new Error("conflict"), { status: 409 }))
      await act(async () => {
        await expect(
          sendHook.current.mutateAsync({ channelId: "ch_tel_wt", content: "Late steer", mode: "steer" }),
        ).rejects.toThrow("conflict")
      })

      // 3. Stop turn -> work.stop ok + error
      mocks.apiFetch.mockResolvedValueOnce({ stopped: true, thread })
      await act(async () => {
        await stopHook.current.mutateAsync("ch_tel_wt")
      })
      mocks.apiFetch.mockRejectedValueOnce(new DOMException("aborted", "AbortError"))
      await act(async () => {
        await expect(stopHook.current.mutateAsync("ch_tel_wt")).rejects.toMatchObject({ name: "AbortError" })
      })

      // 4. Local bridge turn stream TTFT + done
      startOptimisticWorkLiveTurn("ch_tel_wt", "turn_loc_1", { sessionPhase: "starting", localPendingSync: true })
      act(() => {
        handleLocalWorkFrame(
          { type: "work:stream", channelId: "ch_tel_wt", turnId: "turn_loc_1", streamSeq: 0, patch: { op: "text_delta", blockIndex: 0, text: "ok" } },
          { queryClient: h.queryClient },
        )
        handleLocalWorkFrame(
          { type: "work:turn_done", channelId: "ch_tel_wt", turnId: "turn_loc_1", status: "completed", blocks: [{ kind: "text", text: "ok" }], finalText: "ok" },
          { queryClient: h.queryClient },
        )
      })

      const events = await analytics.flushAndRead()
      expect(events.map((e) => [e.name, e.surface, e.target, e.outcome, e.errorCode])).toEqual([
        ["message.send", "workbench", "", "ok", ""],
        ["work.turn", "cloud_ws", "ttft", "ok", ""],
        ["work.turn", "cloud_ws", "complete", "error", "turn_failed"],
        ["work.steer", "workbench", "", "ok", ""],
        ["work.steer", "workbench", "", "error", "http_409"],
        ["work.stop", "workbench", "", "ok", ""],
        ["work.stop", "workbench", "", "cancelled", "aborted"],
        ["work.turn", "local_bridge", "ttft", "ok", ""],
        ["work.turn", "local_bridge", "complete", "ok", ""],
      ])
    } finally {
      unmountSend()
      unmountStop()
      analytics.restore()
    }
  })

  it("preserves work.turn complete telemetry across stop, idle-before-persisted, and fast local_bridge pre-resolve stream delta", async () => {
    const { captureAnalyticsBeaconEvents } = await import("@/test/analytics-test-helpers")
    const workEvents = await import("@/lib/community/ws/work-events")
    const { runWorkMessagePersistedHooks } = await import("@/lib/community/work/work-lifecycle-hooks")
    const analytics = captureAnalyticsBeaconEvents()

    const thread = makeThread({ channelId: "ch_tel_r2", status: "idle", activeTurnId: null, machineId: null })
    const h = createWorkThreadsHarness([thread])
    const { result: sendHook, unmount: unmountSend } = renderHook(
      () => useSendWorkTurn("u_owner"),
      { wrapper: ({ children }) => withQueryClient(h.queryClient, children) },
    )
    const { result: stopHook, unmount: unmountStop } = renderHook(
      () => useStopWorkThread("u_owner"),
      { wrapper: ({ children }) => withQueryClient(h.queryClient, children) },
    )
    try {
      // (a) Active Cloud WS turn -> useStopWorkThread -> onMessagePersisted(interrupted) emits work.turn complete once
      mocks.apiFetch.mockResolvedValueOnce({
        mode: "send",
        turnId: "turn_stop_1",
        thread: makeThread({ channelId: "ch_tel_r2", status: "running", activeTurnId: "turn_stop_1", machineId: null }),
      })
      await act(async () => {
        await sendHook.current.mutateAsync({ channelId: "ch_tel_r2", content: "Long run", mode: "send" })
      })
      act(() => {
        workEvents.handleWorkStream(
          { type: "community:work.stream", channelId: "ch_tel_r2", turnId: "turn_stop_1", streamSeq: 0, patch: { op: "text_delta", blockIndex: 0, text: "partial" } },
          { queryClient: h.queryClient },
        )
      })
      mocks.apiFetch.mockResolvedValueOnce({
        stopped: true,
        thread: makeThread({ channelId: "ch_tel_r2", status: "idle", activeTurnId: null, machineId: null, updatedAt: "2026-12-12T08:03:00.000Z" }),
      })
      await act(async () => {
        await stopHook.current.mutateAsync("ch_tel_r2")
      })
      act(() => {
        runWorkMessagePersistedHooks(h.queryClient, {
          channelId: "ch_tel_r2",
          clientNonce: "work-turn:turn_stop_1",
          embeds: [{ kind: "work_turn", turnId: "turn_stop_1", status: "interrupted" }],
        })
      })

      // (a2) Active Cloud WS turn stopped before any stream (thread.activeTurnId fallback, no persisted message)
      mocks.apiFetch.mockResolvedValueOnce({
        mode: "send",
        turnId: "turn_stop_empty",
        thread: makeThread({ channelId: "ch_tel_r2", status: "running", activeTurnId: "turn_stop_empty", machineId: null, updatedAt: "2026-12-12T08:04:00.000Z" }),
      })
      await act(async () => {
        await sendHook.current.mutateAsync({ channelId: "ch_tel_r2", content: "Stop immediately", mode: "send" })
      })
      mocks.apiFetch.mockResolvedValueOnce({
        stopped: true,
        thread: makeThread({ channelId: "ch_tel_r2", status: "idle", activeTurnId: null, machineId: null, updatedAt: "2026-12-12T08:05:00.000Z" }),
      })
      await act(async () => {
        await stopHook.current.mutateAsync("ch_tel_r2")
      })

      // (b) handleWorkThreadUpdated(status: "idle") arrives BEFORE onMessagePersisted(completed) -> still emits work.turn complete ok
      mocks.apiFetch.mockResolvedValueOnce({
        mode: "send",
        turnId: "turn_idle_first",
        thread: makeThread({ channelId: "ch_tel_r2", status: "running", activeTurnId: "turn_idle_first", machineId: null, updatedAt: "2026-12-12T08:06:00.000Z" }),
      })
      await act(async () => {
        await sendHook.current.mutateAsync({ channelId: "ch_tel_r2", content: "Finish out of order", mode: "send" })
      })
      act(() => {
        workEvents.handleWorkStream(
          { type: "community:work.stream", channelId: "ch_tel_r2", turnId: "turn_idle_first", streamSeq: 0, patch: { op: "text_delta", blockIndex: 0, text: "done" } },
          { queryClient: h.queryClient },
        )
        handleWorkThreadUpdated(
          {
            type: "community:work_thread.updated",
            channelId: "ch_tel_r2",
            thread: makeThread({ channelId: "ch_tel_r2", status: "idle", activeTurnId: null, machineId: null, updatedAt: "2026-12-12T08:07:00.000Z" }),
          },
          { queryClient: h.queryClient },
        )
        clearWorkLiveTurn("ch_tel_r2", "turn_idle_first")
        runWorkMessagePersistedHooks(h.queryClient, {
          channelId: "ch_tel_r2",
          clientNonce: "work-turn:turn_idle_first",
          embeds: [{ kind: "work_turn", turnId: "turn_idle_first", status: "completed" }],
        })
      })

      // (c) Fast local_bridge stream delta arriving BEFORE localWorkSend resolves still records TTFT
      mocks.tauri = true
      mocks.desktop = true
      resetDesktopLocalBridgeForTest()
      mocks.tauriInvoke.mockResolvedValueOnce({
        available: true,
        protocolVersion: 1,
        machineId: "m_1",
        ownerUserId: "u_owner",
      })
      await refreshLocalBridgeStatus()
      const localThread = makeThread({ channelId: "ch_tel_loc_race", status: "idle", activeTurnId: null, machineId: "m_1" })
      const hLoc = createWorkThreadsHarness([localThread])
      let resolveLocalSend!: (value: { ok: boolean; status: number; body: unknown }) => void
      let capturedTurnId = ""
      mocks.tauriInvoke.mockImplementation((cmd: string, args?: { path?: string; body?: { turnId?: string } }) => {
        if (cmd === "daemon_local_bridge_work_command" && args?.path === "/v1/work/send") {
          capturedTurnId = String(args.body?.turnId ?? "")
          return new Promise((resolve) => { resolveLocalSend = resolve })
        }
        return Promise.resolve({ ok: true, status: 200, body: { ok: true } })
      })
      mocks.apiFetch.mockImplementation(() => new Promise(() => {}))
      const { result: locSendHook, unmount: unmountLocSend } = renderHook(
        () => useSendWorkTurn("u_owner"),
        { wrapper: ({ children }) => withQueryClient(hLoc.queryClient, children) },
      )
      try {
        let pendingSend!: Promise<unknown>
        act(() => {
          pendingSend = locSendHook.current.mutateAsync({ channelId: "ch_tel_loc_race", content: "Fast delta", mode: "send" })
        })
        await waitFor(() => expect(capturedTurnId).toMatch(WORK_TURN_ID_REGEX))
        act(() => {
          handleLocalWorkFrame(
            { type: "work:stream", channelId: "ch_tel_loc_race", turnId: capturedTurnId, streamSeq: 0, patch: { op: "text_delta", blockIndex: 0, text: "first!" } },
            { queryClient: hLoc.queryClient },
          )
        })
        await act(async () => {
          resolveLocalSend({ ok: true, status: 200, body: { ok: true } })
          await pendingSend
        })
        act(() => {
          handleLocalWorkFrame(
            { type: "work:turn_done", channelId: "ch_tel_loc_race", turnId: capturedTurnId, status: "completed", blocks: [{ kind: "text", text: "first!" }], finalText: "first!" },
            { queryClient: hLoc.queryClient },
          )
        })
      } finally {
        unmountLocSend()
        resetDesktopLocalBridgeForTest()
        mocks.tauri = false
        mocks.desktop = false
      }

      const workTurns = (await analytics.flushAndRead())
        .filter((e) => e.name === "work.turn")
        .map((e) => [e.surface, e.target, e.outcome, e.errorCode])
      expect(workTurns).toEqual([
        ["cloud_ws", "ttft", "ok", ""],
        ["cloud_ws", "complete", "cancelled", "interrupted"],
        ["cloud_ws", "complete", "cancelled", "interrupted"],
        ["cloud_ws", "ttft", "ok", ""],
        ["cloud_ws", "complete", "ok", ""],
        ["local_bridge", "ttft", "ok", ""],
        ["local_bridge", "complete", "ok", ""],
      ])
    } finally {
      unmountSend()
      unmountStop()
      analytics.restore()
    }
  })
})
