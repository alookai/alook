import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import {
  LOCAL_BOOT_STEP_TIMEOUT_MS,
  useDesktopLocalReconnect,
  useDesktopRuntimeBoot,
  useLocalDaemonState,
  type LocalReconnectOutcome,
} from "@/hooks/community/use-desktop-local-daemon"
import {
  beginLocalMachineReconnect,
  cleanupDeletedLocalMachine,
  discoverLocalDaemonMachines,
  getAutoPairedMachineIdForAccount,
  getLocalDaemonStateSnapshot,
  isDesktopLocalDaemonSupported,
  isLocalMachineReconnecting,
  resetDesktopLocalDaemonForTest,
  type LocalDaemonMachine,
} from "@/lib/community/desktop-local-daemon"
import { resetDesktopRuntimeBootForTest } from "@/lib/community/desktop-runtime-boot"
import { isOutdatedNativeError } from "@/lib/community/native-error"
import { ApiError, CommunityApiError } from "@/lib/errors"
import type { MachineSummary } from "@/hooks/community/use-machines"

const mocks = vi.hoisted(() => ({
  isTauri: { current: true },
  isDesktop: { current: true },
  onlineAccount: { current: true },
  tauriInvoke: vi.fn(),
  apiFetch: vi.fn(),
  refreshLocalBridgeStatus: vi.fn(),
  syncDesktopActiveAccount: vi.fn(),
  accountSyncOutdated: { current: false },
  syncedAccount: {
    current: { userId: "u_alice", authGeneration: 7 } as { userId: string | null; authGeneration: number } | null,
  },
  recordClientErrorBreadcrumb: vi.fn(),
  reportClientError: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  machines: { current: [] as MachineSummary[] },
  complete: { current: true },
  observed: { current: true },
}))

vi.mock("@alook/shared/client-errors/collector", () => ({
  recordClientErrorBreadcrumb: (...args: unknown[]) => mocks.recordClientErrorBreadcrumb(...args),
  reportClientError: (...args: unknown[]) => mocks.reportClientError(...args),
}))

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  },
}))

vi.mock("@alook/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared")>()
  return {
    ...actual,
    isTauri: () => mocks.isTauri.current,
    isDesktop: () => mocks.isDesktop.current,
    tauriInvoke: (...args: unknown[]) => mocks.tauriInvoke(...args),
  }
})

vi.mock("@alook/shared/mode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/mode")>()
  return {
    ...actual,
    isTauri: () => mocks.isTauri.current,
    isDesktop: () => mocks.isDesktop.current,
    tauriInvoke: (...args: unknown[]) => mocks.tauriInvoke(...args),
  }
})

vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
}))

vi.mock("@/lib/community/notifications/desktop-local-bridge", () => ({
  getSyncedDesktopAccountSnapshot: () => mocks.syncedAccount.current,
  isDesktopAccountSyncOutdated: () => mocks.accountSyncOutdated.current,
  refreshLocalBridgeStatus: () => mocks.refreshLocalBridgeStatus(),
  syncDesktopActiveAccount: (...args: unknown[]) => mocks.syncDesktopActiveAccount(...args),
}))

vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({
    machines: mocks.machines.current,
    data: {
      machines: mocks.machines.current,
      complete: mocks.complete.current,
      observed: mocks.observed.current,
    },
    isSuccess: true,
    isPending: false,
    isError: false,
    isFetching: false,
    capacityPending: false,
    refetch: vi.fn(),
  }),
}))

function makeMachine(overrides: Partial<MachineSummary> = {}): MachineSummary {
  return {
    id: "cm_local00001",
    hostname: "MacBook-Pro.local",
    displayName: "MacBook-Pro.local",
    platform: "darwin",
    arch: "arm64",
    osRelease: "24.2.0",
    daemonVersion: "0.1.105",
    status: "offline",
    lastSeenAt: "2026-12-19T12:00:00.000Z",
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T12:00:00.000Z",
    availableRuntimes: [],
    ...overrides,
  }
}

function makeLocalRecord(overrides: Partial<LocalDaemonMachine> = {}): LocalDaemonMachine {
  return {
    machineId: "cm_local00001",
    ownerUserId: "u_alice",
    running: false,
    busy: false,
    hasLaunchRecord: true,
    ...overrides,
  }
}

class StubBootChannel<T = unknown> {
  onmessage: (payload: T) => void = () => {}
}

function UnifiedSchedulerHarness({
  accountId = "u_alice",
  onlineAccount = mocks.onlineAccount.current,
}: {
  accountId?: string
  onlineAccount?: boolean
}) {
  useDesktopRuntimeBoot({
    accountId,
    onlineAccount,
  })
  const state = useLocalDaemonState()
  return (
    <div
      data-testid="auto-restart-state"
      data-reconnecting={[...state.reconnectingMachineIds].join(",")}
      data-local-ids={state.localMachines.map((m) => m.machineId).join(",")}
    />
  )
}

function ReconnectHarness({
  accountId = "u_alice",
  machineId,
  onOutcome,
}: {
  accountId?: string
  machineId: string
  onOutcome: (outcome: LocalReconnectOutcome) => void
}) {
  const origin = useCommunityMutationOrigin()
  const source = useCommunityViewSource("test-local-reconnect", true)
  const { reconnectIfLocal } = useDesktopLocalReconnect({ accountId, origin, source })
  const state = useLocalDaemonState()
  return (
    <button
      type="button"
      data-testid="trigger-reconnect"
      data-reconnecting={state.reconnectingMachineIds.has(machineId) ? "true" : "false"}
      onClick={() => {
        void reconnectIfLocal(machineId).then(onOutcome)
      }}
    >
      Reconnect
    </button>
  )
}

function BootHarness({
  accountId = "u_alice",
  onlineAccount = true,
  localStepTimeoutMs,
}: {
  accountId?: string
  onlineAccount?: boolean
  localStepTimeoutMs?: number
}) {
  const state = useDesktopRuntimeBoot({
    accountId,
    onlineAccount,
    localStepTimeoutMs,
  })
  return (
    <div>
      <span data-testid="blocking">{String(state.blocking)}</span>
      <span data-testid="phase">{state.phase}</span>
      <span data-testid="connection-outcome">{state.connectionOutcome.kind}</span>
      <span data-testid="connection-outcome-detail">{JSON.stringify(state.connectionOutcome)}</span>
      <span data-testid="starting-stage">{state.startingStage ?? ""}</span>
      <span data-testid="starting-elapsed">{String(state.startingElapsedMs)}</span>
      <span data-testid="offline">{String(state.offline)}</span>
      <span data-testid="error-message">{state.errorMessage ?? ""}</span>
      <span data-testid="bytes">{`${state.downloadedBytes}/${state.totalBytes ?? "null"}`}</span>
      <span data-testid="has-continue-offline">
        {String("canContinueOffline" in state || "onContinueOffline" in state)}
      </span>
      <button type="button" onClick={state.onRetry}>Retry</button>
    </div>
  )
}

function renderBootHarness(props?: {
  accountId?: string
  onlineAccount?: boolean
  localStepTimeoutMs?: number
}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <BootHarness {...props} />
    </QueryClientProvider>,
  )
}

const UNAVAILABLE_BRIDGE = { available: false, machineId: null, ownerUserId: null } as const

function makeBootSnapshot(phase = "ready", overrides: Record<string, unknown> = {}) {
  return {
    phase,
    downloadedBytes: 0,
    totalBytes: null,
    currentAsset: null,
    errorMessage: null,
    retryable: false,
    ...overrides,
  }
}

const READY_LISTEN_RESULT = {
  registrationId: 1,
  snapshot: makeBootSnapshot("ready"),
}

function makeEligibility(overrides: Record<string, unknown> = {}) {
  return {
    eligible: true,
    pairGuardBlocked: false,
    pairInProgress: false,
    hasOwnedLocalMachine: false,
    manualStopSuppressed: false,
    discoveryUnknown: false,
    ...overrides,
  }
}

function makeBootTiming(overrides: Record<string, unknown> = {}) {
  return {
    pathRefreshMs: 10,
    pathSource: "cache",
    discoveryTotalMs: 120,
    healthyCount: 1,
    slowestProbeId: "claude",
    slowestProbeMs: 100,
    ...overrides,
  }
}

function mockBridgeUnavailable() {
  mocks.refreshLocalBridgeStatus.mockResolvedValue({ ...UNAVAILABLE_BRIDGE })
}

function mockBridgeAvailable(
  machineId = "cm_local00001",
  ownerUserId: string | null = "u_alice",
  extra?: Record<string, unknown>,
) {
  mocks.refreshLocalBridgeStatus.mockResolvedValue({
    available: true,
    machineId,
    ownerUserId,
    ...extra,
  })
}

function setOnline(value: boolean) {
  Object.defineProperty(navigator, "onLine", { value, configurable: true })
}

function resetBootCase(opts?: { resetApi?: boolean; resetTauri?: boolean; clearReports?: boolean }) {
  resetDesktopRuntimeBootForTest()
  resetDesktopLocalDaemonForTest()
  if (opts?.resetApi) mocks.apiFetch.mockReset()
  if (opts?.resetTauri) mocks.tauriInvoke.mockReset()
  if (opts?.clearReports) mocks.reportClientError.mockClear()
}

type TauriHandler = unknown | ((args?: unknown) => unknown)

function mockTauri(
  handlers: Record<string, TauriHandler>,
  opts?: { strict?: boolean | ((cmd: string) => string); includeDefaultListen?: boolean },
) {
  const useDefaultListen = opts?.includeDefaultListen !== false
  mocks.tauriInvoke.mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd in handlers) {
      const entry = handlers[cmd]
      return typeof entry === "function" ? await (entry as (a?: unknown) => unknown)(args) : entry
    }
    if (useDefaultListen) {
      if (cmd === "desktop_runtime_boot_listen") return READY_LISTEN_RESULT
      if (cmd === "desktop_runtime_boot_unlisten") return undefined
    }
    if (opts?.strict) {
      const msg = typeof opts.strict === "function" ? opts.strict(cmd) : `unexpected ${cmd}`
      throw new Error(msg)
    }
    return undefined
  })
}

function initDesktopBootTestEnv(
  channels: StubBootChannel[],
  opts: { machines: ReturnType<typeof makeMachine>[]; bridgeAvailable: boolean },
) {
  vi.clearAllMocks()
  resetDesktopLocalDaemonForTest()
  resetDesktopRuntimeBootForTest()
  mocks.onlineAccount.current = true
  mocks.isTauri.current = true
  mocks.isDesktop.current = true
  mocks.complete.current = true
  mocks.observed.current = true
  mocks.machines.current = opts.machines
  mocks.accountSyncOutdated.current = false
  mocks.syncedAccount.current = { userId: "u_alice", authGeneration: 7 }
  mocks.syncDesktopActiveAccount.mockImplementation(async (userId: string | null) => {
    mocks.syncedAccount.current = {
      userId,
      authGeneration: (mocks.syncedAccount.current?.authGeneration ?? 0) + 1,
    }
  })
  if (opts.bridgeAvailable) mockBridgeAvailable("cm_local00001", "u_alice")
  else mockBridgeUnavailable()
  channels.length = 0
  setOnline(true)
  ;(window as unknown as Record<string, unknown>).__TAURI__ = {
    core: {
      Channel: class extends StubBootChannel {
        constructor() {
          super()
          channels.push(this)
        }
      },
    },
  }
}

describe("Desktop unified local daemon scheduler, auto-restart & zero-terminal local reconnect", () => {
  const channels: StubBootChannel[] = []

  beforeEach(() => {
    initDesktopBootTestEnv(channels, { machines: [makeMachine()], bridgeAvailable: true })
  })

  afterEach(() => {
    vi.useRealTimers()
    resetBootCase()
    mocks.onlineAccount.current = true
  })

  it("cold-boot auto-starts an offline local machine with no running daemon and clears reconnecting once online", async () => {
    mockBridgeUnavailable()
    mockTauri(
      {
        daemon_local_machines: [makeLocalRecord()],
        daemon_start_local: { success: true, alreadyRunning: false, message: "Daemon started" },
      },
      { strict: (cmd) => `unexpected command ${cmd}` },
    )

    const finishReconnect = beginLocalMachineReconnect("cm_local00001")
    finishReconnect({ keepUntilOnlineMs: 15_000 })
    const view = renderCommunity(<UnifiedSchedulerHarness />)
    await waitFor(() => {
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_start_local", {
        machineId: "cm_local00001",
        expectedOwnerUserId: "u_alice",
        authGeneration: expect.any(Number),
      })
    })
    expect(isLocalMachineReconnecting("cm_local00001")).toBe(true)

    mocks.machines.current = [makeMachine({ status: "online" })]
    view.rerender(<UnifiedSchedulerHarness />)
    await waitFor(() => {
      expect(isLocalMachineReconnecting("cm_local00001")).toBe(false)
    })
  })

  it("skips cold-boot start when daemon is running, busy, remote, or another owner", async () => {
    mockBridgeUnavailable()
    mocks.machines.current = [
      makeMachine({ id: "cm_running01" }),
      makeMachine({ id: "cm_busy00002" }),
      makeMachine({ id: "cm_remote003" }),
      makeMachine({ id: "cm_otheru004" }),
    ]
    mockTauri(
      {
        daemon_local_machines: [
          makeLocalRecord({ machineId: "cm_running01", running: true }),
          makeLocalRecord({ machineId: "cm_busy00002", busy: true }),
          makeLocalRecord({ machineId: "cm_otheru004", ownerUserId: "u_bob" }),
        ],
      },
      { strict: (cmd) => `should not spawn daemon: ${cmd}` },
    )

    const view = renderCommunity(<UnifiedSchedulerHarness accountId="u_alice" />)
    await waitFor(() => {
      expect(view.getByTestId("auto-restart-state")).toHaveAttribute(
        "data-local-ids",
        "cm_running01,cm_busy00002,cm_otheru004",
      )
    })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_start_local", expect.anything())
  })

  it("stays stopped mid-session without background auto-restart fighting manual Stop or window focus", async () => {
    mocks.machines.current = [makeMachine({ status: "online" })]
    let localRunning = true
    mockTauri(
      { daemon_local_machines: () => [makeLocalRecord({ running: localRunning })] },
      { strict: (cmd) => `should not auto-restart mid-session: ${cmd}` },
    )

    const view = renderCommunity(<UnifiedSchedulerHarness />)
    await waitFor(() => {
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_local_machines")
    })

    // User stops the daemon mid-session -> machine goes offline and window regains focus.
    // Desktop stays open and NEVER background auto-restarts!
    localRunning = false
    mocks.machines.current = [makeMachine({ status: "offline" })]
    view.rerender(<UnifiedSchedulerHarness />)
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_start_local", expect.anything())
    view.unmount()
  })

  it("auto-connects this local computer on Reconnect without opening manual setup, and falls back for remote/outdated/failure", async () => {
    mocks.apiFetch.mockResolvedValue({
      tokenId: "cmt_0123456789abcdef0123456789abcdef",
      expiresAt: "2026-12-19T12:15:00.000Z",
    })
    mockTauri(
      {
        daemon_local_machines: [makeLocalRecord()],
        daemon_runtime_capability: { available: true, reason: null, nodeVersion: "v22.14.0" },
        daemon_pair: {
          success: true,
          message: "Daemon paired and started",
          machineId: "cm_local00001",
          bootTiming: makeBootTiming(),
        },
      },
      { strict: true, includeDefaultListen: false },
    )

    const outcomes: LocalReconnectOutcome[] = []
    const view = renderCommunity(
      <ReconnectHarness
        machineId="cm_local00001"
        onOutcome={(outcome) => outcomes.push(outcome)}
      />,
    )

    fireEvent.click(view.getByTestId("trigger-reconnect"))
    await waitFor(() => {
      expect(outcomes).toEqual([{ status: "started" }])
    })
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/community/machines/cm_local00001/reconnect",
      expect.objectContaining({ method: "POST" }),
    )
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_pair", {
      machineKey: "cmt_0123456789abcdef0123456789abcdef",
      machineId: "cm_local00001",
      expectedOwnerUserId: "u_alice",
      authGeneration: expect.any(Number),
    })
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Reconnecting machine…")
    // Reconnect cmt_ must NEVER emit boot_timing with first_pair.
    expect(mocks.reportClientError).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: "boot_timing" }),
    )

    outcomes.length = 0
    view.rerender(
      <ReconnectHarness
        machineId="cm_remote9999"
        onOutcome={(outcome) => outcomes.push(outcome)}
      />,
    )
    fireEvent.click(view.getByTestId("trigger-reconnect"))
    await waitFor(() => {
      expect(outcomes).toEqual([{ status: "not_local" }])
    })

    resetDesktopLocalDaemonForTest()
    mocks.onlineAccount.current = true
    mocks.apiFetch.mockRejectedValueOnce(new Error("MACHINE_LIMIT_REACHED"))
    outcomes.length = 0
    view.rerender(
      <ReconnectHarness
        machineId="cm_local00001"
        onOutcome={(outcome) => outcomes.push(outcome)}
      />,
    )
    fireEvent.click(view.getByTestId("trigger-reconnect"))
    await waitFor(() => {
      expect(outcomes).toEqual([{ status: "limit_reached" }])
    })

    resetDesktopLocalDaemonForTest()
    mocks.onlineAccount.current = true
    const tauri212Error = "daemon_local_machines not allowed. Command not found"
    expect(isOutdatedNativeError(tauri212Error)).toBe(true)
    mocks.tauriInvoke.mockRejectedValueOnce(new Error(tauri212Error))
    outcomes.length = 0
    fireEvent.click(view.getByTestId("trigger-reconnect"))
    await waitFor(() => {
      expect(outcomes).toEqual([{ status: "not_local" }])
    })
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it("always auto-starts a previously stopped owned local daemon when Desktop opens (no Stop suppression)", async () => {
    mockBridgeUnavailable()
    mocks.machines.current = [makeMachine({ status: "offline" })]
    mockTauri(
      {
        daemon_local_machines: [makeLocalRecord({ running: false, hasLaunchRecord: true })],
        daemon_start_local: { success: true, alreadyRunning: false, busy: false, message: "Daemon started" },
      },
      { strict: true },
    )

    renderCommunity(<UnifiedSchedulerHarness />)
    await waitFor(() => {
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_start_local", {
        machineId: "cm_local00001",
        expectedOwnerUserId: "u_alice",
        authGeneration: expect.any(Number),
      })
    })
  })

  it("R9 #1 & #3: confirms deletion ONLY via primary-D1 GET /api/community/machines/:id 404 (bound to accountId), continues to auto-pair on cleaned, and fail-stops on partial_fail/abort/timeout", async () => {
    mockBridgeUnavailable()
    const notFoundEnvelope = new CommunityApiError(
      { code: "not_found", message: "machine not found", retryable: false },
      404,
      "machine not found",
      "/api/community/machines/cm_local00001",
    )
    const stoppedLocal = { status: "known", machines: [makeLocalRecord({ running: false, hasLaunchRecord: true })] }

    // 1) Primary-D1 404 machine-not-found -> passes authenticationAccount on BOTH GET /:id and POST /pair,
    //    cleans dead local creds, NEVER calls daemon_start_local, and continues cleanly into auto first-pair.
    mocks.apiFetch
      .mockRejectedValueOnce(notFoundEnvelope)
      .mockResolvedValueOnce({ tokenId: `cmt_${"c".repeat(32)}`, expiresAt: "2026-12-24T01:00:00Z" })
    mockTauri(
      {
        daemon_local_machines: stoppedLocal,
        daemon_cleanup_deleted_local_machine: { outcome: "cleaned" },
        daemon_auto_pair_eligibility: makeEligibility(),
        daemon_pair: { success: true, message: "paired", machineId: "cm_new_after_clean" },
      },
      { strict: true },
    )

    const cleanedView = renderBootHarness()
    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledWith(
        "/api/community/machines/cm_local00001",
        expect.objectContaining({ method: "GET", authenticationAccount: "u_alice", signal: expect.any(AbortSignal) }),
      )
      expect(mocks.apiFetch).toHaveBeenCalledWith(
        "/api/community/machines/pair",
        expect.objectContaining({ method: "POST", authenticationAccount: "u_alice" }),
      )
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_cleanup_deleted_local_machine", {
        machineId: "cm_local00001", expectedOwnerUserId: "u_alice", authGeneration: expect.any(Number),
      })
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("connected")
      expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent("cm_new_after_clean")
    })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_start_local", expect.anything())
    cleanedView.unmount()

    // 2) R9 #3 Fail-Stop: partial_fail / skipped_running / IPC error NEVER fall through to daemon_start_local.
    const rawNotFound = Object.assign(new ApiError("machine not found", 404), { code: "MACHINE_NOT_FOUND" })
    for (const scenario of [
      { label: "partial_fail", invoke: async () => ({ outcome: "partial_fail" }), detail: "cleanup_partial_fail" },
      { label: "skipped_running", invoke: async () => ({ outcome: "skipped_running" }), detail: "cleanup_skipped_running" },
      { label: "ipc_throw", invoke: async () => { throw new Error("ipc boom") }, detail: "cleanup_error" },
    ]) {
      resetBootCase({ resetApi: true, resetTauri: true })
      mocks.apiFetch.mockRejectedValueOnce(scenario.label === "partial_fail" ? rawNotFound : notFoundEnvelope)
      mockTauri(
        { daemon_local_machines: stoppedLocal, daemon_cleanup_deleted_local_machine: scenario.invoke },
        { strict: (cmd) => `must not call ${cmd} on ${scenario.label}` },
      )
      const failStopView = renderBootHarness()
      await waitFor(() => {
        expect(screen.getByTestId("connection-outcome")).toHaveTextContent("discovery_unknown")
        expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent(scenario.detail)
        expect(screen.getByTestId("blocking")).toHaveTextContent("true")
      })
      expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_start_local", expect.anything())
      failStopView.unmount()
    }

    // 3) Cookie-switch AbortError on GET /:id and hung GET /:id boot timeout keep credentials intact (zero cleanup/start).
    resetBootCase({ resetApi: true, resetTauri: true })
    mocks.apiFetch.mockRejectedValueOnce(new DOMException("Request account no longer matches session", "AbortError"))
    mockTauri(
      { daemon_local_machines: stoppedLocal },
      { strict: (cmd) => `must not call ${cmd} on account mismatch` },
    )
    const mismatchView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("discovery_unknown")
      expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent("primary_verify_aborted")
    })
    mismatchView.unmount()

    resetBootCase({ resetApi: true, resetTauri: true })
    let verifySignal: AbortSignal | undefined
    mocks.apiFetch.mockImplementationOnce((_path: string, init?: { signal?: AbortSignal }) => {
      verifySignal = init?.signal
      return new Promise(() => {})
    })
    mockTauri(
      { daemon_local_machines: stoppedLocal },
      { strict: (cmd) => `must not call ${cmd} on timeout` },
    )
    const timeoutView = renderBootHarness({ localStepTimeoutMs: 25 })
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("discovery_unknown")
      expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent("primary_verify_timeout")
    })
    expect(verifySignal?.aborted).toBe(true)
    timeoutView.unmount()
  })

  it("R9 #1: keeps credentials on 200, 409 MACHINE_OFFLINE, non-machine 404, and 503/network errors (never deletes)", async () => {
    mockBridgeUnavailable()
    const nonDeleteResponses: Array<{ label: string; setup: () => void }> = [
      { label: "200_online", setup: () => { mocks.apiFetch.mockResolvedValueOnce({ machineId: "cm_local00001", status: "online" }) } },
      { label: "409_offline", setup: () => { mocks.apiFetch.mockRejectedValueOnce(new CommunityApiError({ code: "idempotency_conflict", message: "Target machine is offline", retryable: false }, 409)) } },
      { label: "404_generic", setup: () => { mocks.apiFetch.mockRejectedValueOnce(new ApiError("Not Found", 404)) } },
      { label: "404_other_resource", setup: () => { mocks.apiFetch.mockRejectedValueOnce(new CommunityApiError({ code: "not_found", message: "channel not found", retryable: false }, 404)) } },
      { label: "503_transient", setup: () => { mocks.apiFetch.mockRejectedValueOnce(new ApiError("Service Unavailable", 503)) } },
    ]
    for (const c of nonDeleteResponses) {
      resetBootCase({ resetApi: true, resetTauri: true })
      c.setup()
      mockTauri(
        {
          daemon_local_machines: { status: "known", machines: [makeLocalRecord({ running: false, hasLaunchRecord: true })] },
          daemon_start_local: { success: true, alreadyRunning: false, busy: false, message: "started" },
        },
        { strict: (cmd) => `unexpected ${cmd} in ${c.label}` },
      )
      const view = renderBootHarness()
      await waitFor(() => {
        expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_start_local", expect.objectContaining({ machineId: "cm_local00001" }))
        expect(screen.getByTestId("connection-outcome")).toHaveTextContent("connected")
      })
      expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_cleanup_deleted_local_machine", expect.anything())
      view.unmount()
    }
    for (const outcome of ["rotated", "unknown_liveness", "partial_fail", "skipped_running", "cleaned"] as const) {
      mocks.tauriInvoke.mockResolvedValueOnce({ outcome })
      expect(await cleanupDeletedLocalMachine("cm_local00001")).toEqual({ outcome })
    }
    mocks.tauriInvoke.mockRejectedValueOnce(new Error("shell failure"))
    expect(await cleanupDeletedLocalMachine("cm_local00001")).toEqual({ outcome: "error" })
  })

  it("normalizes legacy { success: false, alreadyRunning: true } without busy field as busy error on cold boot", async () => {
    mockBridgeUnavailable()
    mockTauri({
      daemon_local_machines: [makeLocalRecord({ running: false, hasLaunchRecord: true })],
      daemon_start_local: { success: false, alreadyRunning: true, message: "already in progress" },
    })

    const view = renderCommunity(<BootHarness />)
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
    })
    view.unmount()
  })

  it("treats started.busy=true on Logo boot as retryable error instead of false-ready and recovers cleanly on Retry", async () => {
    mockBridgeUnavailable()
    let startCall = 0
    mockTauri({
      daemon_local_machines: [makeLocalRecord({ running: false, hasLaunchRecord: true })],
      daemon_start_local: () => {
        startCall += 1
        return startCall === 1
          ? { success: false, alreadyRunning: false, busy: true, message: "A connection request is already in progress." }
          : { success: true, alreadyRunning: false, busy: false, message: "connected" }
      },
    })

    const bootView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
    })
    fireEvent.click(screen.getByText("Retry"))
    await waitFor(() => {
      expect(startCall).toBe(2)
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("connected")
    })
    bootView.unmount()
  })

  it("prevents auto-restart from racing manual Reconnect and maps in-progress errors cleanly without blocking remote machines", async () => {
    let releaseLocalList: ((value: LocalDaemonMachine[]) => void) | null = null
    let listCalls = 0
    mocks.apiFetch.mockResolvedValue({
      tokenId: "cmt_0123456789abcdef0123456789abcdef",
      expiresAt: "2026-12-19T12:15:00.000Z",
    })
    mockTauri(
      {
        daemon_local_machines: () => {
          listCalls += 1
          if (listCalls === 1) {
            return new Promise<LocalDaemonMachine[]>((resolve) => {
              releaseLocalList = resolve
            })
          }
          return [makeLocalRecord()]
        },
        daemon_runtime_capability: { available: true, reason: null, nodeVersion: "v22.14.0" },
        daemon_pair: {
          success: true,
          message: "Daemon paired and started",
          machineId: "cm_local00001",
          bootTiming: makeBootTiming(),
        },
      },
      { strict: true },
    )

    const outcomes: LocalReconnectOutcome[] = []
    mocks.machines.current = [makeMachine({ status: "online" })]
    const view = renderCommunity(
      <>
        <UnifiedSchedulerHarness />
        <ReconnectHarness
          machineId="cm_local00001"
          onOutcome={(outcome) => outcomes.push(outcome)}
        />
      </>,
    )

    mocks.machines.current = [makeMachine({ status: "offline" })]
    fireEvent.click(view.getByTestId("trigger-reconnect"))
    view.rerender(
      <>
        <UnifiedSchedulerHarness />
        <ReconnectHarness
          machineId="cm_local00001"
          onOutcome={(outcome) => outcomes.push(outcome)}
        />
      </>,
    )
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
      releaseLocalList?.([makeLocalRecord()])
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(outcomes).toEqual([{ status: "started" }])
    })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_start_local", expect.anything())

    outcomes.length = 0
    view.rerender(
      <>
        <UnifiedSchedulerHarness />
        <ReconnectHarness
          machineId="cm_remote9999"
          onOutcome={(outcome) => outcomes.push(outcome)}
        />
      </>,
    )
    fireEvent.click(view.getByTestId("trigger-reconnect"))
    await waitFor(() => {
      expect(outcomes).toEqual([{ status: "not_local" }])
    })

    resetDesktopLocalDaemonForTest()
    mocks.onlineAccount.current = true
    mockTauri(
      {
        daemon_local_machines: [makeLocalRecord()],
        daemon_runtime_capability: { available: true, reason: null, nodeVersion: "v22.14.0" },
        daemon_pair: {
          status: "busy",
          success: false,
          busy: true,
          message: "A connection request is already in progress.",
        },
      },
      { strict: true },
    )
    outcomes.length = 0
    view.rerender(
      <ReconnectHarness
        machineId="cm_local00001"
        onOutcome={(outcome) => outcomes.push(outcome)}
      />,
    )
    fireEvent.click(view.getByTestId("trigger-reconnect"))
    await waitFor(() => {
      expect(outcomes).toEqual([{ status: "already_in_progress" }])
    })
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it("syncs active account to Rust and executes silent headless cmt_ auto-pair only when online and cleanly eligible", async () => {
    mocks.machines.current = []
    mockBridgeUnavailable()
    const pairToken = `cmt_${"c".repeat(32)}`

    mockTauri(
      {
        daemon_local_machines: [],
        daemon_auto_pair_eligibility: makeEligibility(),
        daemon_pair: { success: true, message: "This computer is connected.", machineId: "cm_pair_ok01" },
      },
      { strict: true },
    )
    mocks.apiFetch.mockResolvedValueOnce({
      tokenId: pairToken,
      expiresAt: "2026-12-23T01:00:00Z",
    })

    const view = renderCommunity(<UnifiedSchedulerHarness accountId="u_alice" onlineAccount />)
    await waitFor(() => {
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_pair", {
        machineKey: pairToken,
        machineId: null,
        expectedOwnerUserId: "u_alice",
        authGeneration: expect.any(Number),
      })
    })
    expect(mocks.syncDesktopActiveAccount).toHaveBeenCalledWith("u_alice")
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/community/machines/pair",
      expect.objectContaining({ method: "POST" }),
    )
    expect(getAutoPairedMachineIdForAccount("u_alice")).toBe("cm_pair_ok01")
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()

    view.unmount()
    expect(mocks.syncDesktopActiveAccount).toHaveBeenCalledWith(null)

    // When offline / unauthenticated (onlineAccount: false), auto-pair must NEVER fire.
    vi.clearAllMocks()
    resetBootCase()
    mockBridgeUnavailable()
    mockTauri({ daemon_local_machines: [] }, { strict: true })
    const offlineView = renderCommunity(<UnifiedSchedulerHarness accountId="u_bob" onlineAccount={false} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_pair", expect.anything())
    offlineView.unmount()
  })

  it("awaits slow syncDesktopActiveAccount before requesting eligibility and does not poison autoPairAttemptedRef on transient null eligibility", async () => {
    mocks.machines.current = []
    mockBridgeUnavailable()
    const pairToken = `cmt_${"f".repeat(32)}`

    let resolveSync: (() => void) | null = null
    const events: string[] = []
    mocks.syncDesktopActiveAccount.mockImplementation((userId: string | null) => {
      events.push(`sync:start:${String(userId)}`)
      if (userId === "u_slow") {
        return new Promise<void>((resolve) => {
          resolveSync = () => {
            mocks.syncedAccount.current = { userId: "u_slow", authGeneration: 19 }
            events.push("sync:done:u_slow")
            resolve()
          }
        })
      }
      mocks.syncedAccount.current = { userId, authGeneration: 20 }
      return Promise.resolve()
    })

    let eligibilityCalls = 0
    mockTauri(
      {
        daemon_local_machines: [],
        daemon_auto_pair_eligibility: () => {
          eligibilityCalls += 1
          events.push(`eligibility:${eligibilityCalls}`)
          if (eligibilityCalls === 1) throw new Error("temporary bridge startup failure")
          return makeEligibility()
        },
        daemon_pair: () => {
          events.push("pair")
          return { success: true, message: "This computer is connected.", machineId: "cm_slow01" }
        },
      },
      { strict: true },
    )
    mocks.apiFetch.mockResolvedValueOnce({
      tokenId: pairToken,
      expiresAt: "2026-12-23T01:00:00Z",
    })

    const view = renderBootHarness({ accountId: "u_slow", onlineAccount: true })

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_auto_pair_eligibility")
    expect(events).toEqual(["sync:start:u_slow"])

    await act(async () => {
      resolveSync?.()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(eligibilityCalls).toBe(1)
    })
    expect(events.indexOf("sync:done:u_slow")).toBeLessThan(events.indexOf("eligibility:1"))
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText("Retry"))
    await waitFor(() => {
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_pair", {
        machineKey: pairToken,
        machineId: null,
        expectedOwnerUserId: "u_slow",
        authGeneration: 19,
      })
    })
    expect(eligibilityCalls).toBe(2)
    expect(events).toEqual([
      "sync:start:u_slow",
      "sync:done:u_slow",
      "eligibility:1",
      "eligibility:2",
      "pair",
    ])
    view.unmount()
  })

  it("defers auto-pair without minting a token or poisoning autoPairAttemptedRef while pairInProgress is true", async () => {
    mocks.machines.current = []
    mocks.onlineAccount.current = true
    mockBridgeUnavailable()
    const pairToken = `cmt_${"d".repeat(32)}`

    let eligibilityCalls = 0
    mockTauri(
      {
        daemon_local_machines: [],
        daemon_auto_pair_eligibility: () => {
          eligibilityCalls += 1
          return eligibilityCalls === 1
            ? makeEligibility({ eligible: false, pairInProgress: true })
            : makeEligibility()
        },
        daemon_pair: { success: true, message: "This computer is connected.", machineId: "cm_busy01" },
      },
      { strict: true },
    )
    mocks.apiFetch.mockResolvedValueOnce({
      tokenId: pairToken,
      expiresAt: "2026-12-23T01:00:00Z",
    })

    const view = renderBootHarness({ accountId: "u_busy", onlineAccount: true })
    await waitFor(() => {
      expect(eligibilityCalls).toBe(1)
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
    })
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_pair", expect.anything())

    // Once the in-flight pair finishes, Retry auto-pairs cleanly.
    fireEvent.click(screen.getByText("Retry"))
    await waitFor(() => {
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_pair", {
        machineKey: pairToken,
        machineId: null,
        expectedOwnerUserId: "u_busy",
        authGeneration: expect.any(Number),
      })
    })
    expect(eligibilityCalls).toBe(2)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    view.unmount()
  })
})

describe("useDesktopRuntimeBoot (unified Logo runtime boot & anti-hang guarantees)", () => {
  const channels: StubBootChannel[] = []

  beforeEach(() => {
    initDesktopBootTestEnv(channels, { machines: [], bridgeAvailable: false })
  })

  afterEach(() => {
    resetBootCase()
  })

  it("unblocks immediately when Bridge v1 is already running for the active account", async () => {
    mockTauri({
      daemon_local_machines: {
        status: "known",
        machines: [makeLocalRecord({ machineId: "cm_running01", running: true })],
      },
    })
    mockBridgeAvailable("cm_running01")

    renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    })
    expect(mocks.syncDesktopActiveAccount).toHaveBeenCalledWith("u_alice")
  })

  it("streams download bytes, executes silent first-login cmt_ auto-pair once ready, and records receipt machineId", async () => {
    const pairToken = `cmt_${"c".repeat(32)}`
    let paired = false
    mockTauri({
      desktop_runtime_boot_listen: {
        registrationId: 2,
        snapshot: makeBootSnapshot("downloading", {
          downloadedBytes: 12_000_000,
          totalBytes: 52_800_000,
          currentAsset: "runtime",
        }),
      },
      daemon_local_machines: () =>
        paired ? [makeLocalRecord({ machineId: "cm_logo_ap01", running: true })] : [],
      daemon_auto_pair_eligibility: makeEligibility(),
      daemon_pair: () => {
        paired = true
        return { success: true, message: "This computer is connected.", machineId: "cm_logo_ap01" }
      },
    })
    mocks.refreshLocalBridgeStatus.mockImplementation(async () =>
      paired
        ? { available: true, machineId: "cm_logo_ap01", ownerUserId: "u_alice" }
        : { ...UNAVAILABLE_BRIDGE },
    )
    mocks.apiFetch.mockResolvedValue({
      tokenId: pairToken,
      expiresAt: "2026-12-23T01:00:00Z",
    })

    renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("downloading")
      expect(screen.getByTestId("bytes")).toHaveTextContent("12000000/52800000")
    })

    act(() => {
      channels[0]!.onmessage(
        makeBootSnapshot("ready", { downloadedBytes: 52_800_000, totalBytes: 52_800_000 }),
      )
    })

    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    })
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/community/machines/pair",
      expect.objectContaining({ method: "POST" }),
    )
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_pair", {
      machineKey: pairToken,
      machineId: null,
      expectedOwnerUserId: "u_alice",
      authGeneration: expect.any(Number),
    })
    expect(getAutoPairedMachineIdForAccount("u_alice")).toBe("cm_logo_ap01")
  })

  it("exposes no offline bypass action on error and emits 0-PII ui_retry without global breadcrumbs", async () => {
    mockTauri({
      desktop_runtime_boot_listen: {
        registrationId: 3,
        snapshot: makeBootSnapshot("error", {
          errorMessage: "Check your connection and try again.",
          retryable: true,
        }),
      },
      desktop_runtime_boot_retry: makeBootSnapshot("checking"),
    })

    renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    })
    expect(screen.getByTestId("has-continue-offline")).toHaveTextContent("false")
    fireEvent.click(screen.getByText("Retry"))
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("desktop_runtime_boot_retry")
    expect(mocks.recordClientErrorBreadcrumb).toHaveBeenCalledWith("boot:retry")
    expect(mocks.reportClientError).toHaveBeenCalledWith(
      "Desktop runtime boot retry",
      expect.objectContaining({
        kind: "ui_retry",
        boundary: "desktop_runtime_boot",
        code: "ui_retry",
        noStack: true,
        breadcrumbs: [],
        force: true,
      }),
    )
  })

  it("emits 0-PII native_boot_failed telemetry without global breadcrumbs on cmt_ auto-pair errors", async () => {
    mockTauri({
      daemon_local_machines: [],
      daemon_auto_pair_eligibility: makeEligibility(),
    })
    mocks.apiFetch.mockRejectedValueOnce(
      new Error("HTTP 500 with cmt_secret_leak_999999 at /Users/alice/private"),
    )

    renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
    })
    expect(mocks.recordClientErrorBreadcrumb).toHaveBeenCalledWith("boot:starting")
    expect(mocks.recordClientErrorBreadcrumb).toHaveBeenCalledWith("boot:error")
    expect(mocks.reportClientError).toHaveBeenCalledWith(
      "Desktop auto-pair failed (pair_request_failed)",
      expect.objectContaining({
        kind: "native_boot_failed",
        boundary: "desktop_runtime_boot",
        code: "native_boot_failed",
        noStack: true,
        breadcrumbs: [],
        state: { endpoint: "/api/community/machines/pair" },
      }),
    )
    const serialized = JSON.stringify(mocks.reportClientError.mock.calls)
    expect(serialized).not.toContain("cmt_")
    expect(serialized).not.toContain("/Users/alice")
  })

  it("never hangs on Starting… when stray native Starting arrives during invoke and launch fails, times out, or succeeds", async () => {
    const startWithStrayStarting = (result: () => unknown) => {
      mockTauri({
        daemon_local_machines: [makeLocalRecord({ running: false })],
        daemon_start_local: () => {
          channels[0]?.onmessage(makeBootSnapshot("starting"))
          return result()
        },
      })
    }

    // 1) Stray native "starting" during daemon_start_local invoke that fails -> settles cleanly to error (Retry).
    startWithStrayStarting(() => ({ success: false, alreadyRunning: false, message: "launch crashed" }))
    const failView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    })
    failView.unmount()

    // 2) Stray native "starting" during hanging invoke -> bounded timeout settles cleanly to error (Retry).
    resetBootCase()
    startWithStrayStarting(() => new Promise(() => {}))
    const timeoutView = renderBootHarness({ localStepTimeoutMs: 25 })
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    })
    timeoutView.unmount()

    // 3) Stray native "starting" during invoke that succeeds -> settles cleanly to ready (unblocked).
    resetBootCase()
    startWithStrayStarting(() => ({ success: true, alreadyRunning: false, message: "connected" }))
    const okView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("ready")
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    })
    okView.unmount()
  })

  it("re-runs local launch cleanly on Try again without Web deciding force-reprovision (single Rust retry authority)", async () => {
    let startCalls = 0
    mockTauri({
      daemon_local_machines: [makeLocalRecord({ running: false })],
      daemon_start_local: () => {
        startCalls += 1
        return startCalls === 1
          ? { status: "failed", success: false, alreadyRunning: false, busy: false, message: "broken cached slot" }
          : { status: "started", success: true, alreadyRunning: false, busy: false, message: "connected" }
      },
    })

    renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    })
    expect(startCalls).toBe(1)

    fireEvent.click(screen.getByText("Retry"))
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("phase")).toHaveTextContent("ready")
    })
    expect(startCalls).toBe(2)
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("desktop_runtime_boot_retry", expect.anything())
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("desktop_runtime_boot_retry")
  })

  it("cancels in-flight auto-pair on timeout so a late eligibility reply never overwrites error back to starting", async () => {
    let resolveEligibility: ((value: unknown) => void) | null = null
    mockTauri({
      daemon_local_machines: [],
      daemon_auto_pair_eligibility: () =>
        new Promise((resolve) => {
          resolveEligibility = resolve
        }),
    })

    renderBootHarness({ localStepTimeoutMs: 25 })
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    })

    // Late eligibility response arriving AFTER timeout must be ignored cleanly (no starting transition, no pair API call).
    await act(async () => {
      resolveEligibility?.(makeEligibility())
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId("phase")).toHaveTextContent("error")
    expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it("skips forced runtime re-provisioning on Try again after network pair or account-sync errors", async () => {
    // 1) Network pair request error -> Try again must NOT call desktop_runtime_boot_retry.
    const pairToken = `cmt_${"d".repeat(32)}`
    let apiAttempt = 0
    mockTauri({
      daemon_local_machines: [],
      daemon_auto_pair_eligibility: makeEligibility(),
      daemon_pair: { success: true, message: "This computer is connected.", machineId: "cm_retry_ok" },
    })
    mocks.apiFetch.mockImplementation(async () => {
      apiAttempt += 1
      if (apiAttempt === 1) throw new Error("network timeout")
      return { tokenId: pairToken, expiresAt: "2026-12-23T01:00:00Z" }
    })

    const pairView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
    })
    fireEvent.click(screen.getByText("Retry"))
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("desktop_runtime_boot_retry", expect.anything())
    pairView.unmount()

    // 2) Account-sync error -> Try again must NOT call desktop_runtime_boot_retry.
    resetBootCase()
    let syncAttempt = 0
    mocks.syncDesktopActiveAccount.mockImplementation(async (userId: string | null) => {
      syncAttempt += 1
      if (syncAttempt === 1 && userId === "u_alice") {
        throw new Error("temporary sync error")
      }
      mocks.syncedAccount.current = { userId, authGeneration: syncAttempt + 10 }
    })
    mockBridgeAvailable("cm_sync_ok")
    mockTauri({
      daemon_local_machines: { status: "known", machines: [makeLocalRecord({ machineId: "cm_sync_ok", running: true })] },
    })

    renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
    })
    fireEvent.click(screen.getByText("Retry"))
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("desktop_runtime_boot_retry", expect.anything())
  })

  it("never calls desktop_runtime_boot_retry on pair_failed Retry and lets Rust launcher own retry authority", async () => {
    const pairToken = `cmt_${"e".repeat(32)}`

    let attempt = 0
    mockTauri({
      daemon_local_machines: [],
      daemon_auto_pair_eligibility: makeEligibility(),
      daemon_pair: () => {
        attempt += 1
        return attempt === 1
          ? { status: "busy", success: false, busy: true, message: "A connection request is already in progress." }
          : { status: "started", success: true, busy: false, message: "This computer is connected.", machineId: "cm_busy_ok" }
      },
    })
    mocks.apiFetch.mockResolvedValue({
      tokenId: pairToken,
      expiresAt: "2026-12-23T01:00:00Z",
    })

    const view = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
    })
    fireEvent.click(screen.getByText("Retry"))
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("desktop_runtime_boot_retry")
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("desktop_runtime_boot_retry", expect.anything())
    view.unmount()
  })

  it("bypasses Logo boot download immediately on explicit running external bridge (account-first) and emits external_bridge_reused", async () => {
    mockTauri({
      desktop_runtime_boot_listen: {
        registrationId: 44,
        snapshot: makeBootSnapshot("downloading", {
          downloadedBytes: 1_024,
          totalBytes: 50_000_000,
          currentAsset: "runtime",
        }),
      },
    })
    mockBridgeAvailable("cm_ext000001", "u_alice", { installSource: "npm" })

    const view = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("phase")).toHaveTextContent("ready")
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("connected")
    })
    expect(mocks.syncDesktopActiveAccount).toHaveBeenCalledWith("u_alice")
    expect(mocks.reportClientError).toHaveBeenCalledWith(
      "Desktop reused running external daemon bridge",
      expect.objectContaining({
        kind: "external_bridge_reused",
        boundary: "desktop_runtime_boot",
        code: "external_bridge_reused",
        noStack: true,
        breadcrumbs: [],
        state: expect.objectContaining({
          installSource: "external",
          durationMs: expect.any(Number),
        }),
      }),
    )
    const callText = JSON.stringify(mocks.reportClientError.mock.calls)
    expect(callText).not.toContain("cm_ext000001")
    expect(callText).not.toContain("u_alice")
    view.unmount()

    // Verified-owner early bridge with omitted/null installSource passes through under both downloading and error phases.
    const downloadingSnap = makeBootSnapshot("downloading", { downloadedBytes: 2048, totalBytes: 10000, currentAsset: "runtime" })
    const errorSnap = makeBootSnapshot("error", { errorMessage: "Setup failed", retryable: true })
    for (const nativePhase of ["downloading", "error"] as const) {
      for (const installSource of [undefined, null] as const) {
        resetBootCase({ clearReports: true })
        mockTauri({
          desktop_runtime_boot_listen: {
            registrationId: 1,
            snapshot: nativePhase === "error" ? errorSnap : downloadingSnap,
          },
          daemon_local_machines: [],
        })
        mockBridgeAvailable("cm_legacyext01", "u_alice", installSource === null ? { installSource: null } : undefined)
        const passView = renderBootHarness()
        await waitFor(() => {
          expect(screen.getByTestId("blocking")).toHaveTextContent("false")
          expect(screen.getByTestId("phase")).toHaveTextContent("ready")
          expect(screen.getByTestId("connection-outcome")).toHaveTextContent("connected")
        })
        passView.unmount()
      }
    }

    // Managed, managed-slot, unknown/empty installSource, and foreign owner NEVER pass through early.
    const blockedCases = [
      { ownerUserId: "u_alice", installSource: "managed" },
      { ownerUserId: "u_alice", installSource: "managed-slot" },
      { ownerUserId: "u_alice", installSource: "unknown" },
      { ownerUserId: "u_alice", installSource: "" },
      { ownerUserId: "u_bob", installSource: undefined },
    ] as const
    for (const blocked of blockedCases) {
      resetBootCase({ clearReports: true })
      mockTauri({
        desktop_runtime_boot_listen: { registrationId: 1, snapshot: downloadingSnap },
        daemon_local_machines: [],
      })
      mockBridgeAvailable(
        "cm_blocked01",
        blocked.ownerUserId,
        blocked.installSource !== undefined ? { installSource: blocked.installSource } : undefined,
      )
      const blockedView = renderBootHarness()
      await waitFor(() => {
        expect(screen.getByTestId("blocking")).toHaveTextContent("true")
        expect(screen.getByTestId("phase")).toHaveTextContent("downloading")
      })
      expect(mocks.reportClientError).not.toHaveBeenCalled()
      blockedView.unmount()
    }
  })

  it("treats Tauri v2 release ACL rejections as outdated shell and enters non-blocking incompatible_shell", async () => {
    for (const aclError of [
      "Command desktop_runtime_boot_listen not allowed by ACL",
      "Command desktop_runtime_boot_status not allowed by ACL",
      "Command desktop_set_active_account not allowed by ACL",
      "Command not allowed on any window",
    ]) {
      expect(isOutdatedNativeError(new Error(aclError))).toBe(true)
      expect(isOutdatedNativeError(aclError)).toBe(true)
    }

    resetBootCase()
    mocks.accountSyncOutdated.current = false
    mocks.syncedAccount.current = null
    mocks.syncDesktopActiveAccount.mockImplementation(async () => {
      mocks.accountSyncOutdated.current = isOutdatedNativeError(
        new Error("Command desktop_set_active_account not allowed by ACL"),
      )
      mocks.syncedAccount.current = null
    })
    mocks.refreshLocalBridgeStatus.mockResolvedValue({ available: false })
    mockTauri(
      { daemon_local_machines: [] },
      { includeDefaultListen: false, strict: (cmd) => `Command ${cmd} not allowed by ACL` },
    )

    const aclView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("incompatible_shell")
    })
    expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    expect(screen.getByTestId("phase")).toHaveTextContent("ready")
    aclView.unmount()
  })

  it("aligns LOCAL_BOOT_STEP_TIMEOUT_MS strictly above Rust DAEMON_PAIR_TIMEOUT (75s > 60s)", () => {
    expect(LOCAL_BOOT_STEP_TIMEOUT_MS).toBe(75_000)
    expect(LOCAL_BOOT_STEP_TIMEOUT_MS).toBeGreaterThan(60_000)
  })

  it("never mints a duplicate pairing token when Try again sees pairInProgress from Rust", async () => {
    let eligibilityCalls = 0
    mockTauri({
      daemon_local_machines: [],
      daemon_auto_pair_eligibility: () => {
        eligibilityCalls += 1
        return makeEligibility({ eligible: false, pairInProgress: true })
      },
    })

    renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
    })
    expect(eligibilityCalls).toBe(1)
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_pair", expect.anything())

    // Clicking Try again while Rust still reports pairInProgress MUST NOT mint a token or force slot replacement.
    fireEvent.click(screen.getByText("Retry"))
    await waitFor(() => {
      expect(eligibilityCalls).toBe(2)
    })
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
    })
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_pair", expect.anything())
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("desktop_runtime_boot_retry", expect.anything())
  })

  it("preserves Pick an agent onboarding by recording the newly paired local machine discovered on retry", async () => {
    const pairToken = `cmt_${"9".repeat(32)}`
    let attempt = 0
    mocks.apiFetch.mockResolvedValueOnce({
      tokenId: pairToken,
      expiresAt: "2026-12-23T01:00:00Z",
    })
    mockTauri({
      daemon_local_machines: () =>
        attempt === 0
          ? []
          : [makeLocalRecord({ machineId: "cm_retry_paired01", ownerUserId: "u_alice", running: true })],
      daemon_auto_pair_eligibility: makeEligibility(),
      // Simulate first attempt timing out while daemon finishes writing credentials right after.
      daemon_pair: () => new Promise(() => {}),
    })

    renderBootHarness({ localStepTimeoutMs: 40 })
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
    })
    expect(getAutoPairedMachineIdForAccount("u_alice")).toBeNull()

    // Daemon completes pairing before user clicks Try again; retry discovers the local machine and verifies its Bridge.
    attempt = 1
    mockBridgeAvailable("cm_retry_paired01")
    fireEvent.click(screen.getByText("Retry"))
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    })
    expect(getAutoPairedMachineIdForAccount("u_alice")).toBe("cm_retry_paired01")
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
  })

  it("never records a foreign account's bridge or local machine ID as pairedMachineId", async () => {
    const pairToken = `cmt_${"7".repeat(32)}`
    let pairCompleted = false
    mocks.apiFetch.mockResolvedValueOnce({
      tokenId: pairToken,
      expiresAt: "2026-12-23T01:00:00Z",
    })
    mocks.refreshLocalBridgeStatus.mockImplementation(async () =>
      pairCompleted
        // Bridge is owned by a different account — MUST NOT be attributed to u_alice.
        ? { available: true, machineId: "cm_foreign_bridge", ownerUserId: "u_bob" }
        : { ...UNAVAILABLE_BRIDGE },
    )
    mockTauri({
      daemon_local_machines: () =>
        pairCompleted
          // Only foreign local machines exist — MUST NOT fall back to refreshedMachines[0].
          ? [makeLocalRecord({ machineId: "cm_foreign_local0", ownerUserId: "u_bob", running: true })]
          : [],
      daemon_auto_pair_eligibility: makeEligibility(),
      daemon_pair: () => {
        pairCompleted = true
        return { success: true, message: "This computer is connected.", machineId: null }
      },
    })

    renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("discovery_unknown")
    })
    expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    expect(getAutoPairedMachineIdForAccount("u_alice")).toBeNull()
  })

  it("records the newly paired local machine on Retry after a mid-pair remount saw pairInProgress=true", async () => {
    let phase: "busy" | "completed" = "busy"
    mockTauri({
      daemon_local_machines: () =>
        phase === "busy"
          ? []
          : [makeLocalRecord({ machineId: "cm_remount_paired01", ownerUserId: "u_alice", running: true })],
      daemon_auto_pair_eligibility: makeEligibility({ eligible: false, pairInProgress: true }),
    })

    // Fresh mount while Rust already has a daemon_pair in flight (simulates mid-pair remount).
    renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
    })
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(getAutoPairedMachineIdForAccount("u_alice")).toBeNull()

    // In-flight pair finishes before Retry; Retry discovers the owned local machine and verifies its Bridge.
    phase = "completed"
    mockBridgeAvailable("cm_remount_paired01")
    fireEvent.click(screen.getByText("Retry"))
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    })
    expect(getAutoPairedMachineIdForAccount("u_alice")).toBe("cm_remount_paired01")
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it("treats HTTP 409 MACHINE_LIMIT_REACHED from POST /api/community/machines/pair as ineligible and enters the shell cleanly", async () => {
    mocks.apiFetch.mockRejectedValueOnce(new ApiError("MACHINE_LIMIT_REACHED", 409))
    mockTauri({
      daemon_local_machines: [],
      daemon_auto_pair_eligibility: makeEligibility(),
    })

    renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    })
    expect(screen.getByTestId("phase")).toHaveTextContent("ready")
    expect(mocks.reportClientError).not.toHaveBeenCalled()
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_pair", expect.anything())
  })

  it("blocks unready offline boot with offline error (zero silent bypass) and recovers on Try again and window online", async () => {
    const pairToken = `cmt_${"a".repeat(32)}`
    mocks.apiFetch.mockResolvedValue({ tokenId: pairToken, expiresAt: "2026-12-23T01:00:00Z" })
    mockTauri({
      daemon_local_machines: [],
      daemon_auto_pair_eligibility: makeEligibility(),
      daemon_pair: { success: true, message: "This computer is connected.", machineId: "cm_offline_rec01" },
    })

    // 1) Offline with zero owned machines + onlineAccount=true -> stays blocked and recovers via Try again.
    setOnline(false)
    const retryView = renderBootHarness({ onlineAccount: true })
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
      expect(screen.getByTestId("offline")).toHaveTextContent("true")
      expect(screen.getByTestId("error-message")).toHaveTextContent("You’re offline. Reconnect and try again.")
    })
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    setOnline(true)
    fireEvent.click(screen.getByText("Retry"))
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("phase")).toHaveTextContent("ready")
    })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("desktop_runtime_boot_retry", expect.anything())
    retryView.unmount()

    // 2) Offline with zero owned machines + onlineAccount=false -> stays blocked and recovers automatically on window "online".
    resetBootCase()
    mocks.apiFetch.mockClear()
    setOnline(false)
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onlineView = render(
      <QueryClientProvider client={qc}>
        <BootHarness onlineAccount={false} />
      </QueryClientProvider>,
    )
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
      expect(screen.getByTestId("offline")).toHaveTextContent("true")
      expect(screen.getByTestId("error-message")).toHaveTextContent("You’re offline. Reconnect and try again.")
    })
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    setOnline(true)
    onlineView.rerender(
      <QueryClientProvider client={qc}>
        <BootHarness onlineAccount />
      </QueryClientProvider>,
    )
    act(() => { window.dispatchEvent(new Event("online")) })
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("phase")).toHaveTextContent("ready")
    })
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    onlineView.unmount()
  })

  it("blocks when account sync, local start, or auto-pair request fails while offline and recovers on window online", async () => {
    // 1) Account sync fails while offline -> stays blocked with offline error and recovers on window "online".
    setOnline(false)
    let syncAttempt = 0
    mocks.syncDesktopActiveAccount.mockImplementation(async (userId: string | null) => {
      syncAttempt += 1
      if (syncAttempt === 1 && userId === "u_alice") throw new Error("offline sync failure")
      mocks.syncedAccount.current = { userId, authGeneration: syncAttempt + 10 }
    })
    mockBridgeAvailable("cm_sync_online")
    mockTauri({
      daemon_local_machines: { status: "known", machines: [makeLocalRecord({ machineId: "cm_sync_online", running: true })] },
    })

    const syncView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
      expect(screen.getByTestId("offline")).toHaveTextContent("true")
    })
    setOnline(true)
    act(() => { window.dispatchEvent(new Event("online")) })
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("phase")).toHaveTextContent("ready")
    })
    syncView.unmount()

    // 2) Stopped local machine start fails while offline -> stays blocked with offline error and recovers on window "online".
    resetBootCase()
    mocks.syncDesktopActiveAccount.mockImplementation(async (userId: string | null) => {
      mocks.syncedAccount.current = { userId, authGeneration: 30 }
    })
    mockBridgeUnavailable()
    let startAttempt = 0
    mockTauri({
      daemon_local_machines: [makeLocalRecord({ running: false })],
      daemon_start_local: () => {
        startAttempt += 1
        return startAttempt === 1
          ? { success: false, alreadyRunning: false, message: "offline" }
          : { success: true, alreadyRunning: false, message: "started" }
      },
    })
    setOnline(false)

    const startView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
      expect(screen.getByTestId("offline")).toHaveTextContent("true")
    })
    setOnline(true)
    act(() => { window.dispatchEvent(new Event("online")) })
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("phase")).toHaveTextContent("ready")
    })
    expect(startAttempt).toBe(2)
    startView.unmount()

    // 3) Auto-pair request drops offline mid-flight -> stays blocked with offline error and recovers on window "online".
    resetBootCase()
    const pairToken = `cmt_${"b".repeat(32)}`
    let apiCalls = 0
    mocks.apiFetch.mockImplementation(async () => {
      apiCalls += 1
      if (apiCalls === 1) {
        setOnline(false)
        throw new Error("Failed to fetch")
      }
      return { tokenId: pairToken, expiresAt: "2026-12-23T01:00:00Z" }
    })
    mockTauri({
      daemon_local_machines: [],
      daemon_auto_pair_eligibility: makeEligibility(),
      daemon_pair: { success: true, message: "This computer is connected.", machineId: "cm_drop_rec01" },
    })
    setOnline(true)

    const pairView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
      expect(screen.getByTestId("offline")).toHaveTextContent("true")
    })
    setOnline(true)
    act(() => { window.dispatchEvent(new Event("online")) })
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("phase")).toHaveTextContent("ready")
    })
    expect(apiCalls).toBe(2)
    pairView.unmount()
  })

  it("preserves instant-ready paths while offline when Bridge v1 or an owned local machine is already ready/suppressed/unlaunched", async () => {
    setOnline(false)

    // 1) Bridge v1 already available for accountId.
    mockTauri({
      daemon_local_machines: { status: "known", machines: [makeLocalRecord({ machineId: "cm_bridge_off01", running: true })] },
    })
    mockBridgeAvailable("cm_bridge_off01")
    const bridgeView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("phase")).toHaveTextContent("ready")
    })
    bridgeView.unmount()

    // 2) Owned local machine reporting running WITHOUT verified Bridge -> discovery_unknown (never fake-ready).
    resetBootCase()
    mockBridgeUnavailable()
    mockTauri({ daemon_local_machines: [makeLocalRecord({ running: true })] })
    const runningView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("discovery_unknown")
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    })
    runningView.unmount()

    // 3) Owned local machine without launch record.
    resetBootCase()
    mockTauri({ daemon_local_machines: [makeLocalRecord({ running: false, hasLaunchRecord: false })] })
    const noLaunchView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("phase")).toHaveTextContent("ready")
    })
    noLaunchView.unmount()
  })

  it("auto-recovers native boot error on window online without forcing cached slot replacement", async () => {
    setOnline(false)
    mockBridgeAvailable("cm_local00001", "u_alice", { installSource: "managed-slot" })
    mockTauri({
      desktop_runtime_boot_listen: {
        registrationId: 9,
        snapshot: makeBootSnapshot("error", {
          errorMessage: "Check your connection and try again.",
          retryable: true,
        }),
      },
      desktop_runtime_boot_retry: makeBootSnapshot("ready"),
      daemon_local_machines: [makeLocalRecord({ running: true })],
    })

    renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
      expect(screen.getByTestId("offline")).toHaveTextContent("true")
    })

    setOnline(true)
    act(() => { window.dispatchEvent(new Event("online")) })
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("phase")).toHaveTextContent("ready")
    })
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("desktop_runtime_boot_retry")
  })

  it("tracks truthful startingStage (start_local vs auto_pair) and advances startingElapsedMs without silently skipping", async () => {
    vi.useFakeTimers()
    try {
      // 1) start_local sub-stage advances elapsed time from 0 -> >= 2500ms while staying blocked until start finishes.
      let resolveStart!: (value: { success: boolean; alreadyRunning: boolean; message: string }) => void
      mockTauri({
        daemon_local_machines: [makeLocalRecord({ running: false })],
        daemon_start_local: () => new Promise((resolve) => { resolveStart = resolve }),
      })

      const localView = renderBootHarness()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(screen.getByTestId("phase")).toHaveTextContent("starting")
      expect(screen.getByTestId("starting-stage")).toHaveTextContent("start_local")
      expect(Number(screen.getByTestId("starting-elapsed").textContent)).toBe(0)

      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
      expect(Number(screen.getByTestId("starting-elapsed").textContent)).toBeGreaterThanOrEqual(2_500)

      await act(async () => {
        resolveStart({ success: true, alreadyRunning: false, message: "started" })
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("phase")).toHaveTextContent("ready")
      localView.unmount()

      // 2) auto_pair sub-stage advances elapsed time through 3s and 10s thresholds while staying blocked until pair finishes.
      resetBootCase()
      let resolvePair!: (value: { success: boolean; message: string; machineId: string }) => void
      mocks.apiFetch.mockResolvedValueOnce({ tokenId: `cmt_${"d".repeat(32)}`, expiresAt: "2026-12-23T01:00:00Z" })
      mockTauri({
        daemon_local_machines: [],
        daemon_auto_pair_eligibility: makeEligibility(),
        daemon_pair: () => new Promise((resolve) => { resolvePair = resolve }),
      })

      const pairView = renderBootHarness()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(screen.getByTestId("phase")).toHaveTextContent("starting")
      expect(screen.getByTestId("starting-stage")).toHaveTextContent("auto_pair")

      await act(async () => { await vi.advanceTimersByTimeAsync(3_500) })
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
      expect(Number(screen.getByTestId("starting-elapsed").textContent)).toBeGreaterThanOrEqual(3_000)

      await act(async () => { await vi.advanceTimersByTimeAsync(7_000) })
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
      expect(Number(screen.getByTestId("starting-elapsed").textContent)).toBeGreaterThanOrEqual(10_000)

      await act(async () => {
        resolvePair({ success: true, message: "connected", machineId: "cm_stage_ap01" })
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("phase")).toHaveTextContent("ready")
      pairView.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not emit boot_timing restart telemetry when daemon_start_local returns busy (success: false, alreadyRunning: true) or failed", async () => {
    // 1) Busy startLocalDaemon -> settles without emitting boot_timing restart telemetry.
    mocks.reportClientError.mockClear()
    mockTauri({
      daemon_local_machines: [makeLocalRecord({ running: false })],
      daemon_start_local: { success: false, alreadyRunning: true, message: "A connection request is already in progress." },
    })
    const busyView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
    })
    expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    expect(mocks.reportClientError).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: "boot_timing" }),
    )
    busyView.unmount()

    // 1b) Already-running fast-exit ({ success: true, alreadyRunning: true }) with verified Bridge -> settles without emitting fake restart boot_timing telemetry.
    resetBootCase({ clearReports: true })
    mocks.refreshLocalBridgeStatus
      .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
      .mockResolvedValueOnce({ available: true, machineId: "cm_local00001", ownerUserId: "u_alice" })
    mockTauri({
      daemon_local_machines: [makeLocalRecord({ running: false })],
      daemon_start_local: { success: true, alreadyRunning: true, message: "This computer is already connected." },
    })
    const alreadyRunningView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("connected")
    })
    expect(mocks.reportClientError).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: "boot_timing" }),
    )
    alreadyRunningView.unmount()

    // 2) Genuine successful restart -> emits ONE unified boot_timing event with boundary desktop_runtime_boot, bootKind restart, and daemon receipt fields.
    resetBootCase({ clearReports: true })
    mockTauri({
      daemon_local_machines: [makeLocalRecord({ running: false })],
      daemon_start_local: {
        success: true,
        alreadyRunning: false,
        message: "This computer is connected.",
        bootTiming: makeBootTiming({ pathRefreshMs: 12, discoveryTotalMs: 240, slowestProbeMs: 210 }),
      },
    })
    const okView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    })
    expect(mocks.reportClientError).toHaveBeenCalledTimes(1)
    expect(mocks.reportClientError).toHaveBeenCalledWith(
      "Desktop boot completed",
      expect.objectContaining({
        kind: "boot_timing",
        boundary: "desktop_runtime_boot",
        code: "restart",
        breadcrumbs: [],
        state: expect.objectContaining({
          bootKind: "restart",
          pathRefreshMs: 12,
          pathSource: "cache",
          discoveryTotalMs: 240,
          healthyCount: 1,
          slowestProbeId: "claude",
          slowestProbeMs: 210,
        }),
      }),
    )
    okView.unmount()

    // 3) Brand-new auto-pair -> emits ONE unified boot_timing event with bootKind first_pair + all 6 daemon receipt fields (zero PII).
    resetBootCase({ clearReports: true })
    mocks.apiFetch.mockResolvedValueOnce({ tokenId: `cmt_${"e".repeat(32)}`, expiresAt: "2026-12-23T01:00:00Z" })
    mockTauri({
      daemon_local_machines: [],
      daemon_auto_pair_eligibility: makeEligibility(),
      daemon_pair: {
        success: true,
        message: "This computer is connected.",
        machineId: "cm_unified_01",
        bootTiming: makeBootTiming({
          pathRefreshMs: 38,
          pathSource: "reg",
          discoveryTotalMs: 520,
          healthyCount: 2,
          slowestProbeId: "codex-cli",
          slowestProbeMs: 490,
        }),
      },
    })
    const pairView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    })
    expect(mocks.reportClientError).toHaveBeenCalledTimes(1)
    expect(mocks.reportClientError).toHaveBeenCalledWith(
      "Desktop boot completed",
      expect.objectContaining({
        kind: "boot_timing",
        boundary: "desktop_runtime_boot",
        code: "first_pair",
        breadcrumbs: [],
        state: expect.objectContaining({
          bootKind: "first_pair",
          pathRefreshMs: 38,
          pathSource: "reg",
          discoveryTotalMs: 520,
          healthyCount: 2,
          slowestProbeId: "codex-cli",
          slowestProbeMs: 490,
        }),
      }),
    )
    pairView.unmount()
  })

  it("never produces fake Connected on missing launch record, auth_rejected, unknown discovery, or unready eligibility (Convergence #1 & #2)", async () => {
    mockBridgeUnavailable()
    const resetCase = () => resetBootCase({ resetApi: true })

    // 1) Missing launch record -> explicit reconnect_required (non-blocking, NEVER connected, NEVER auto-pairs).
    mockTauri({
      daemon_local_machines: { status: "known", machines: [makeLocalRecord({ running: false, hasLaunchRecord: false })] },
    })
    const missingLaunchView = renderBootHarness()
    await waitFor(() => { expect(screen.getByTestId("connection-outcome")).toHaveTextContent("reconnect_required") })
    expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent("missing_launch_record")
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    missingLaunchView.unmount()

    // 2) Cold-boot deleted-machine cleanup returning `rotated` -> 1-shot re-discover; persistent owned machine fails closed to discovery_unknown (cleanup_rotated), NEVER connected or auth_rejected.
    resetCase()
    mocks.apiFetch.mockRejectedValueOnce(new CommunityApiError({ code: "not_found", message: "machine not found", retryable: false }, 404))
    mockTauri({
      daemon_local_machines: { status: "known", machines: [makeLocalRecord({ running: false, hasLaunchRecord: true })] },
      daemon_cleanup_deleted_local_machine: { outcome: "rotated" },
    })
    const rotatedPersistentView = renderBootHarness()
    await waitFor(() => { expect(screen.getByTestId("connection-outcome")).toHaveTextContent("discovery_unknown") })
    expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent("cleanup_rotated")
    rotatedPersistentView.unmount()

    // 3) Native discovery returning { status: "unknown" } -> explicit discovery_unknown (blocking error) & NEVER calls POST /pair!
    resetCase()
    mockTauri({ daemon_local_machines: { status: "unknown", reason: "daemons_dir_unreadable" } })
    const unknownDirView = renderBootHarness()
    await waitFor(() => { expect(screen.getByTestId("connection-outcome")).toHaveTextContent("discovery_unknown") })
    expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    expect(screen.getByTestId("phase")).toHaveTextContent("error")
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    unknownDirView.unmount()

    // 4) daemon_local_machines IPC failure -> explicit discovery_unknown (NEVER collapses to [] / auto-pair!).
    resetCase()
    mockTauri({ daemon_local_machines: () => { throw new Error("permission denied reading daemons dir") } })
    const ipcErrView = renderBootHarness()
    await waitFor(() => { expect(screen.getByTestId("connection-outcome")).toHaveTextContent("discovery_unknown") })
    expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    ipcErrView.unmount()

    // 5) daemon_auto_pair_eligibility returning discoveryUnknown -> discovery_unknown (NEVER connected!).
    resetCase()
    mockTauri({
      daemon_local_machines: { status: "known", machines: [] },
      daemon_auto_pair_eligibility: makeEligibility({ eligible: false, discoveryUnknown: true }),
    })
    const unreadyEligView = renderBootHarness()
    await waitFor(() => { expect(screen.getByTestId("connection-outcome")).toHaveTextContent("discovery_unknown") })
    expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    unreadyEligView.unmount()

    // 6) Cookie-switch AbortError on POST /pair -> discovery_unknown (account_mismatch, NEVER pairs under wrong account!).
    resetCase()
    mocks.apiFetch.mockRejectedValueOnce(new DOMException("Request account no longer matches session", "AbortError"))
    mockTauri(
      {
        daemon_local_machines: { status: "known", machines: [] },
        daemon_auto_pair_eligibility: makeEligibility(),
      },
      { strict: (cmd) => `must not call ${cmd} on pair account mismatch` },
    )
    const pairMismatchView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("discovery_unknown")
      expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent("account_mismatch")
    })
    pairMismatchView.unmount()

    // 7) Outdated shell lacking daemon_local_machines -> explicit incompatible_shell (non-blocking, NOT connected).
    resetCase()
    mockTauri({ daemon_local_machines: () => { throw new Error("Command daemon_local_machines not found") } })
    const outdatedView = renderBootHarness()
    await waitFor(() => { expect(screen.getByTestId("connection-outcome")).toHaveTextContent("incompatible_shell") })
    expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    expect(screen.getByTestId("phase")).toHaveTextContent("ready")
    outdatedView.unmount()
  })

  it("R4 P1 #7: seals remaining fake-ready/non-local leaks (bridge-unavailable running, unverified alreadyRunning, malformed pair token, exit-before-running)", async () => {
    mockBridgeUnavailable()

    // 1) Running owned local machine with unavailable Bridge -> discovery_unknown (NEVER no_local_needed or connected!).
    mockTauri({
      daemon_local_machines: { status: "known", machines: [makeLocalRecord({ running: true, hasLaunchRecord: true })] },
    })
    const noBridgeView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("discovery_unknown")
    })
    expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent("bridge_unavailable")
    noBridgeView.unmount()

    // 2) startLocalDaemon returning { success: true, alreadyRunning: true } without verified Bridge -> discovery_unknown (NEVER fake connected!).
    resetBootCase()
    mockTauri({
      daemon_local_machines: { status: "known", machines: [makeLocalRecord({ running: false, hasLaunchRecord: true })] },
      daemon_start_local: { success: true, alreadyRunning: true, busy: false, message: "already running" },
    })
    const unverifiedAlreadyView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("discovery_unknown")
    })
    expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    unverifiedAlreadyView.unmount()

    // 3) Malformed /api/community/machines/pair response (missing cmt_ prefix) -> retryable error (NEVER no_local_needed!).
    resetBootCase({ resetApi: true })
    mocks.apiFetch.mockResolvedValueOnce({ tokenId: "not_a_valid_token" })
    mockTauri({
      daemon_local_machines: { status: "known", machines: [] },
      daemon_auto_pair_eligibility: makeEligibility(),
    })
    const badTokenView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("error")
    })
    expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    badTokenView.unmount()

    // 4) Re-verifying alreadyRunning rejects a Bridge returning a DIFFERENT machineId for same owner!
    resetBootCase()
    mocks.refreshLocalBridgeStatus
      .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
      .mockResolvedValueOnce({ available: true, machineId: "cm_other_same_owner", ownerUserId: "u_alice" })
    mockTauri({
      daemon_local_machines: { status: "known", machines: [makeLocalRecord({ machineId: "cm_local00001", running: false })] },
      daemon_start_local: { success: true, alreadyRunning: true, busy: false, message: "already running" },
    })
    const wrongMachineView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("discovery_unknown")
      expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent("bridge_unavailable")
    })
    wrongMachineView.unmount()
  })

  it("Account B signs in while Account A runs an external bridge: never reuses Account A bridge and never aborts in-flight daemon_pair on boot-phase updates", async () => {
    resetBootCase()
    mocks.onlineAccount.current = true
    mockBridgeAvailable("cm_alice_ext01", "u_alice", { installSource: "external" })

    let resolvePair: ((value: unknown) => void) | null = null
    let pairCalls = 0
    mocks.apiFetch.mockResolvedValue({
      tokenId: "cmt_0123456789abcdef0123456789abcdef",
      expiresAt: "2026-12-24T12:15:00.000Z",
    })
    mockTauri({
      desktop_runtime_boot_listen: {
        registrationId: 77,
        snapshot: makeBootSnapshot("downloading", { downloadedBytes: 100, totalBytes: 1000, currentAsset: "runtime" }),
      },
      desktop_set_active_account: 1,
      daemon_local_machines: { status: "known", machines: [] },
      daemon_auto_pair_eligibility: makeEligibility(),
      daemon_pair: () => {
        pairCalls += 1
        return new Promise((resolve) => { resolvePair = resolve })
      },
    })

    const view = renderBootHarness({ accountId: "u_bob" })
    // While downloading, Account B MUST NOT reuse Account A's external bridge.
    await waitFor(() => {
      expect(screen.getByTestId("phase")).toHaveTextContent("downloading")
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    })
    expect(screen.getByTestId("connection-outcome")).not.toHaveTextContent("connected")

    // Transition native boot to ready so Account B begins daemon_pair.
    await act(async () => {
      channels.at(-1)?.onmessage?.(makeBootSnapshot("ready", { downloadedBytes: 1000, totalBytes: 1000 }))
    })
    await waitFor(() => expect(pairCalls).toBe(1))

    // Unrelated native boot-phase flicker mid-pair MUST NOT abort the in-flight daemon_pair or trigger a second pair.
    await act(async () => {
      channels.at(-1)?.onmessage?.(makeBootSnapshot("checking"))
      channels.at(-1)?.onmessage?.(makeBootSnapshot("ready", { downloadedBytes: 1000, totalBytes: 1000 }))
    })
    expect(pairCalls).toBe(1)

    await act(async () => {
      resolvePair?.({ status: "started", success: true, busy: false, message: "Connected", machineId: "cm_bob_local01" })
    })
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("connected")
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    })
    expect(pairCalls).toBe(1)
    view.unmount()
  })

  it("does not wedge in Starting when boot phase flickers mid-startLocalDaemon and launch then fails", async () => {
    resetBootCase()
    mocks.onlineAccount.current = true
    mockBridgeUnavailable()
    mocks.apiFetch.mockResolvedValue({ status: "offline" })

    let rejectStart: ((err: Error) => void) | null = null
    mockTauri({
      desktop_set_active_account: 1,
      daemon_local_machines: { status: "known", machines: [makeLocalRecord({ machineId: "cm_owned01", running: false, hasLaunchRecord: true })] },
      daemon_start_local: () => new Promise((_resolve, reject) => { rejectStart = reject }),
    })

    const view = renderBootHarness()
    await waitFor(() => expect(rejectStart).not.toBeNull())
    expect(screen.getByTestId("phase")).toHaveTextContent("starting")

    // Unrelated boot-phase flicker runs effect cleanup (effectDisposed = true) while startLocalDaemon stays in-flight.
    await act(async () => {
      channels.at(-1)?.onmessage?.(makeBootSnapshot("checking"))
      channels.at(-1)?.onmessage?.(makeBootSnapshot("ready"))
    })

    // Failure after flicker MUST transition cleanly to error (NEVER wedge in Starting).
    await act(async () => { rejectStart?.(new Error("local start failed")) })
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("error")
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
    })
    view.unmount()
  })

  it("P0 v0.1.114 compatibility: unblocks into incompatible_shell for both running (legacy bridge without ownerUserId) and stopped local machines without poisoning global daemon support", async () => {
    const setupV114Sync = () => {
      resetBootCase()
      mocks.accountSyncOutdated.current = false
      mocks.syncedAccount.current = null
      mocks.syncDesktopActiveAccount.mockImplementation(async () => {
        mocks.accountSyncOutdated.current = true
        mocks.syncedAccount.current = null
      })
    }

    // 1) Running local machine on v0.1.114 (older daemon with ownerUserId: null AND newer daemon with ownerUserId: u_alice)
    for (const bridgeOwner of [null, "u_alice"] as const) {
      setupV114Sync()
      mockBridgeAvailable("cm_v114_run", bridgeOwner, { protocolVersion: 1 })
      mockTauri(
        {
          desktop_runtime_boot_listen: () => { throw new Error("Command desktop_runtime_boot_listen not found") },
          daemon_local_machines: [makeLocalRecord({ machineId: "cm_v114_run", running: true, hasLaunchRecord: true })],
          daemon_auto_pair_eligibility: () => { throw new Error("Command daemon_auto_pair_eligibility not found") },
          daemon_cleanup_deleted_local_machine: () => { throw new Error("Command daemon_cleanup_deleted_local_machine not found") },
        },
        { includeDefaultListen: false, strict: (cmd) => `unexpected v0.1.114 command: ${cmd}` },
      )
      const runningView = renderBootHarness()
      await waitFor(() => {
        expect(screen.getByTestId("connection-outcome")).toHaveTextContent("incompatible_shell")
      })
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("phase")).toHaveTextContent("ready")
      expect(isDesktopLocalDaemonSupported()).toBe(true)
      runningView.unmount()
    }

    // 2) Stopped local machine on v0.1.114 even while desktop_runtime_boot_listen is still pending (checking race!)
    setupV114Sync()
    mocks.refreshLocalBridgeStatus.mockResolvedValue({ available: false, machineId: null })
    mockTauri(
      {
        desktop_runtime_boot_listen: () => new Promise(() => {}),
        daemon_local_machines: [makeLocalRecord({ machineId: "cm_v114_stop", running: false, hasLaunchRecord: true })],
        daemon_cleanup_deleted_local_machine: () => { throw new Error("Command daemon_cleanup_deleted_local_machine not found") },
      },
      { includeDefaultListen: false, strict: (cmd) => `unexpected v0.1.114 command: ${cmd}` },
    )
    const stoppedView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("incompatible_shell")
      expect(getLocalDaemonStateSnapshot().localMachines.map((m) => m.machineId)).toEqual(["cm_v114_stop"])
    })
    expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    expect(screen.getByTestId("phase")).toHaveTextContent("ready")
    stoppedView.unmount()

    // 3) Missing daemon_cleanup_deleted_local_machine sets only cleanupOutdated, NEVER global outdatedBinary
    expect(await cleanupDeletedLocalMachine("cm_v114_stop")).toEqual({ outcome: "unsupported" })
    expect(isDesktopLocalDaemonSupported()).toBe(true)
    const discovery = await discoverLocalDaemonMachines()
    expect(discovery.status).toBe("known")
  })

  it("P0 v0.1.114 reconnect: allows useDesktopLocalReconnect when accountSyncOutdated is true without wedging on null synced snapshot", async () => {
    mocks.accountSyncOutdated.current = true
    mocks.syncedAccount.current = null
    mocks.syncDesktopActiveAccount.mockResolvedValue(undefined)
    mockTauri(
      {
        daemon_local_machines: [makeLocalRecord({ machineId: "cm_v114_rec", running: false, hasLaunchRecord: true })],
        daemon_runtime_capability: { available: true, reason: null, nodeVersion: "22.12.0" },
        daemon_pair: { status: "started", success: true, busy: false, message: "Started", machineId: "cm_v114_rec" },
      },
      { strict: true, includeDefaultListen: false },
    )
    mocks.apiFetch.mockResolvedValue({ tokenId: "cmt_v114_reconnect_token" })

    const outcomes: LocalReconnectOutcome[] = []
    const view = renderCommunity(
      <ReconnectHarness machineId="cm_v114_rec" onOutcome={(res) => outcomes.push(res)} />,
    )
    fireEvent.click(screen.getByTestId("trigger-reconnect"))
    await waitFor(() => expect(outcomes).toHaveLength(1))
    expect(outcomes[0]).toEqual({ status: "started" })
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_pair", {
      machineKey: "cmt_v114_reconnect_token",
      machineId: "cm_v114_rec",
    })
    view.unmount()
  })

  it("P1-1: latches terminal pass-through per (accountId, retryNonce) so background nativeReady never auto-starts a manually stopped machine, and clears latch on sign-out/re-login", async () => {
    let startCalls = 0
    mockBridgeAvailable("cm_ext01", "u_alice", { installSource: "external" })
    mockTauri({
      desktop_runtime_boot_listen: {
        registrationId: 5,
        snapshot: makeBootSnapshot("downloading", { downloadedBytes: 100, totalBytes: 1000 }),
      },
      daemon_local_machines: { status: "known", machines: [makeLocalRecord({ machineId: "cm_ext01", running: false, hasLaunchRecord: true })] },
      daemon_start_local: () => {
        startCalls += 1
        return { status: "started", success: true, alreadyRunning: false, busy: false, message: "Started" }
      },
    })

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(<QueryClientProvider client={qc}><BootHarness accountId="u_alice" /></QueryClientProvider>)
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("connected")
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      // Read-only pass-through populates localMachines cache for Reconnect without auto-starting.
      expect(getLocalDaemonStateSnapshot().localMachines.map((m) => m.machineId)).toEqual(["cm_ext01"])
    })

    // User manually stops the external daemon -> bridge becomes unavailable; then native prewarm errors & browser fires "online" -> MUST NOT clear latch or auto-start!
    mockBridgeUnavailable()
    await act(async () => {
      channels.at(-1)?.onmessage?.(makeBootSnapshot("error", { downloadedBytes: 100, totalBytes: 1000, errorMessage: "Network dropped", retryable: true }))
    })
    await act(async () => { window.dispatchEvent(new Event("online")) })
    await act(async () => {
      channels.at(-1)?.onmessage?.(makeBootSnapshot("ready", { downloadedBytes: 1000, totalBytes: 1000 }))
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(startCalls).toBe(0)

    // Sign-out ("" / null) then re-login as same account u_alice with retryNonce = 0 -> latch MUST clear so boot runs cleanly!
    mocks.apiFetch.mockResolvedValue({ status: "offline" })
    view.rerender(<QueryClientProvider client={qc}><BootHarness accountId="" /></QueryClientProvider>)
    view.rerender(<QueryClientProvider client={qc}><BootHarness accountId="u_alice" /></QueryClientProvider>)
    await waitFor(() => expect(startCalls).toBe(1))
    view.unmount()
  })

  it("P1-2 & P1-4: records pair_guard_blocked in local daemon state, and re-evaluates auto-pair when hydration onlineAccount flips false -> true", async () => {
    mocks.onlineAccount.current = false
    let pairCalls = 0
    mockTauri({
      daemon_local_machines: { status: "known", machines: [] },
      daemon_auto_pair_eligibility: () => {
        pairCalls += 1
        return makeEligibility({ eligible: false, pairGuardBlocked: true })
      },
    })

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(<QueryClientProvider client={qc}><BootHarness accountId="u_alice" onlineAccount={false} /></QueryClientProvider>)
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent("signed_out_or_non_desktop")
    })
    expect(pairCalls).toBe(0)

    // Hydration settles onlineAccount = true -> re-runs and records pair_guard_blocked!
    view.rerender(<QueryClientProvider client={qc}><BootHarness accountId="u_alice" onlineAccount={true} /></QueryClientProvider>)
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent("pair_guard_blocked")
    })
    expect(pairCalls).toBe(1)
    expect(getLocalDaemonStateSnapshot().autoPairGuardBlockedAccountId).toBe("u_alice")

    // Mid-session onlineAccount flip true -> false -> true stays latched (no duplicate eligibility call).
    view.rerender(<QueryClientProvider client={qc}><BootHarness accountId="u_alice" onlineAccount={false} /></QueryClientProvider>)
    view.rerender(<QueryClientProvider client={qc}><BootHarness accountId="u_alice" onlineAccount={true} /></QueryClientProvider>)
    await new Promise((r) => setTimeout(r, 30))
    expect(pairCalls).toBe(1)
    view.unmount()
  })

  it("P1-6: preserves creds on 401, prefers healthy sibling over busy machine, and re-discovers cleanly on cleanup rotated / sibling handoff", async () => {
    // 1) HTTP 401 from primary check MUST NOT invoke cleanupDeletedLocalMachine -> starts local machine instead.
    let cleanupCalls = 0
    mocks.apiFetch.mockRejectedValueOnce(new ApiError("Unauthorized", 401))
    mockTauri({
      daemon_local_machines: {
        status: "known",
        machines: [
          makeLocalRecord({ machineId: "cm_busy_first", running: false, busy: true, hasLaunchRecord: true }),
          makeLocalRecord({ machineId: "cm_healthy_sibling", running: false, busy: false, hasLaunchRecord: true }),
        ],
      },
      daemon_cleanup_deleted_local_machine: () => { cleanupCalls += 1; return { outcome: "cleaned" } },
      daemon_start_local: { status: "started", success: true, alreadyRunning: false, busy: false, message: "Started" },
    })

    const siblingView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("connected")
      expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent("cm_healthy_sibling")
    })
    expect(cleanupCalls).toBe(0)
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_start_local", expect.objectContaining({ machineId: "cm_healthy_sibling" }))
    siblingView.unmount()

    // 2) Deleted machine returning `rotated` whose cred is gone on re-discovery falls through cleanly to auto-pair (NOT auth_rejected).
    resetBootCase({ resetApi: true })
    let discoverCount = 0
    mocks.apiFetch
      .mockRejectedValueOnce(new CommunityApiError({ code: "not_found", message: "machine not found", retryable: false }, 404))
      .mockResolvedValueOnce({ tokenId: "cmt_after_rotated_01" })
    mockTauri({
      daemon_local_machines: () => {
        discoverCount += 1
        return discoverCount === 1
          ? { status: "known", machines: [makeLocalRecord({ machineId: "cm_deleted_rot", running: false, hasLaunchRecord: true })] }
          : { status: "known", machines: [] }
      },
      daemon_cleanup_deleted_local_machine: { outcome: "rotated" },
      daemon_auto_pair_eligibility: makeEligibility(),
      daemon_pair: { status: "started", success: true, busy: false, message: "Paired", machineId: "cm_new_paired01" },
    })

    const rotatedAutoPairView = renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("connected")
      expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent("cm_new_paired01")
    })
    rotatedAutoPairView.unmount()
  })

  it("attaches shellVersion and ipcFailureReason to ui_retry telemetry and triggers bounded Web reload probe on Retry", async () => {
    resetBootCase({ clearReports: true })
    const origPath = `${window.location.pathname}${window.location.search}${window.location.hash}`
    window.history.replaceState(null, "", "/c")
    const origRuntime = (window as Window & { __ALOOK_NATIVE_RUNTIME__?: unknown }).__ALOOK_NATIVE_RUNTIME__
    Object.defineProperty(window, "__ALOOK_NATIVE_RUNTIME__", {
      configurable: true,
      writable: true,
      value: { platform: "macos", appVersion: "0.1.116" },
    })
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ schemaVersion: 1, buildId: "same-build" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    )

    try {
      mockTauri({
        desktop_runtime_boot_listen: () => { throw new Error("IPC timed out while subscribing") },
        desktop_runtime_boot_status: () => { throw new Error("IPC timed out while polling") },
        desktop_runtime_boot_retry: makeBootSnapshot("ready"),
        daemon_local_machines: [],
      })

      const view = renderBootHarness()
      await waitFor(() => {
        expect(screen.getByTestId("phase")).toHaveTextContent("error")
      })

      mocks.reportClientError.mockClear()
      fireEvent.click(screen.getByText("Retry"))

      await waitFor(() => {
        expect(mocks.reportClientError).toHaveBeenCalledWith(
          "Desktop runtime boot retry",
          expect.objectContaining({
            kind: "ui_retry",
            code: "ui_retry",
            boundary: "desktop_runtime_boot",
            noStack: true,
            breadcrumbs: [],
            state: expect.objectContaining({
              shellVersion: "0.1.116",
              ipcFailureReason: "ipc_timeout",
            }),
          }),
        )
      })
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("desktop_runtime_boot_retry")
      await waitFor(() => {
        expect(fetchSpy).toHaveBeenCalledWith(
          expect.stringContaining("/version.json"),
          expect.objectContaining({ cache: "no-store" }),
        )
      })
      view.unmount()
    } finally {
      fetchSpy.mockRestore()
      window.history.replaceState(null, "", origPath)
      Object.defineProperty(window, "__ALOOK_NATIVE_RUNTIME__", {
        configurable: true,
        writable: true,
        value: origRuntime,
      })
    }
  })
})
