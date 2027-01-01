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
  subscribeLocalDaemonState,
  type LocalDaemonBusyReason,
  type LocalDaemonMachine,
} from "@/lib/community/desktop-local-daemon"
import { parseApiClientErrorBatch } from "../../../../api/src/services/client-errors"
import {
  normalizeClientErrorEvent,
  resetClientErrorTelemetryForTests,
  toClientErrorWaeDataPoint,
} from "@alook/shared/client-errors"
import {
  buildDesktopBootRetryTelemetryState,
  classifyBridgeVerifyFailure,
  DESKTOP_BOOT_PROBE_REASON_FALLBACK,
  DESKTOP_BOOT_PROBE_REASON_MAP,
  DESKTOP_BOOT_STALL_STAGES,
  formatDesktopBootRetryMessage,
  LOCAL_BRIDGE_VERIFY_RETRY_DELAYS_MS,
  makeInitialLocalBootStage,
  normalizeDesktopBootProbeReason,
} from "@/lib/community/desktop-local-daemon-lifecycle"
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
  bridgeRefreshError: { current: null as "ipc_error" | null },
  bridgeOutdated: { current: false },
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

const mockSharedMode = vi.hoisted(
  () => async <T extends Record<string, unknown>>(importOriginal: () => Promise<T>) => ({
    ...(await importOriginal()),
    isTauri: () => mocks.isTauri.current,
    isDesktop: () => mocks.isDesktop.current,
    tauriInvoke: (...args: unknown[]) => mocks.tauriInvoke(...args),
  }),
)

vi.mock("@alook/shared", (importOriginal) => mockSharedMode(importOriginal))
vi.mock("@alook/shared/mode", (importOriginal) => mockSharedMode(importOriginal))

vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
}))

vi.mock("@/lib/community/notifications/desktop-local-bridge", () => ({
  getLastLocalBridgeRefreshError: () => mocks.bridgeRefreshError.current,
  getSyncedDesktopAccountSnapshot: () => mocks.syncedAccount.current,
  isDesktopAccountSyncOutdated: () => mocks.accountSyncOutdated.current,
  isLocalBridgeOutdated: () => mocks.bridgeOutdated.current,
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
  busyRecheckDelayMs,
  bridgeVerifyRecheckDelaysMs,
}: {
  accountId?: string
  onlineAccount?: boolean
  localStepTimeoutMs?: number
  busyRecheckDelayMs?: number
  bridgeVerifyRecheckDelaysMs?: readonly number[]
}) {
  const state = useDesktopRuntimeBoot({
    accountId,
    onlineAccount,
    localStepTimeoutMs,
    busyRecheckDelayMs,
    bridgeVerifyRecheckDelaysMs,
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

type BootProps = Parameters<typeof BootHarness>[0]

const mountedViews: Array<() => void> = []

function unmountBootViews() {
  while (mountedViews.length > 0) mountedViews.pop()!()
}

function renderBootHarness(props?: BootProps) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrap = (nextProps?: BootProps) => (
    <QueryClientProvider client={qc}>
      <BootHarness {...nextProps} />
    </QueryClientProvider>
  )
  const view = render(wrap(props))
  mountedViews.push(() => view.unmount())
  return { ...view, rerenderBoot: (nextProps?: BootProps) => view.rerender(wrap(nextProps)) }
}

async function expectBoot(expected: Parameters<typeof waitForBootState>[0], props?: BootProps) {
  const view = renderBootHarness(props)
  await waitForBootState(expected)
  return view
}

async function waitForBootState(expected: {
  blocking?: boolean
  phase?: string
  outcome?: string
  detail?: string
  offline?: boolean
  error?: string
  bytes?: string
}) {
  await waitFor(() => {
    if (expected.blocking !== undefined) expect(screen.getByTestId("blocking")).toHaveTextContent(String(expected.blocking))
    if (expected.phase !== undefined) expect(screen.getByTestId("phase")).toHaveTextContent(expected.phase)
    if (expected.outcome !== undefined) expect(screen.getByTestId("connection-outcome")).toHaveTextContent(expected.outcome)
    if (expected.detail !== undefined) expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent(expected.detail)
    if (expected.offline !== undefined) expect(screen.getByTestId("offline")).toHaveTextContent(String(expected.offline))
    if (expected.error !== undefined) expect(screen.getByTestId("error-message")).toHaveTextContent(expected.error)
    if (expected.bytes !== undefined) expect(screen.getByTestId("bytes")).toHaveTextContent(expected.bytes)
  })
}

function pairTokenResponse(fillChar = "c", expiresAt = "2026-12-23T01:00:00Z") {
  return { tokenId: `cmt_${fillChar.repeat(32)}`, expiresAt }
}

function goOnline() {
  setOnline(true)
  act(() => { window.dispatchEvent(new Event("online")) })
}

function clickRetry() {
  fireEvent.click(screen.getByText("Retry"))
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
  mocks.refreshLocalBridgeStatus.mockClear()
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

function resetBootCase(opts?: {
  resetApi?: boolean
  resetTauri?: boolean
  clearReports?: boolean
  bridgeUnavailable?: boolean
}) {
  unmountBootViews()
  resetDesktopRuntimeBootForTest()
  resetDesktopLocalDaemonForTest()
  mocks.bridgeRefreshError.current = null
  mocks.bridgeOutdated.current = false
  if (opts?.resetApi) mocks.apiFetch.mockReset()
  if (opts?.resetTauri) mocks.tauriInvoke.mockReset()
  if (opts?.clearReports) mocks.reportClientError.mockClear()
  if (opts?.bridgeUnavailable) mockBridgeUnavailable()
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

const RUNTIME_CAPABLE = { available: true, reason: null, nodeVersion: "v22.14.0" } as const
const BUSY_MSG = "A connection request is already in progress."
const BOOT_TIMING_MATCHER = expect.objectContaining({ kind: "boot_timing" })
const MACHINE_BUSY_MATCHER = expect.objectContaining({ code: "machine_busy" })
const localMachineIds = () => getLocalDaemonStateSnapshot().localMachines.map((m) => m.machineId)

function knownMachines(...machines: LocalDaemonMachine[]) {
  return { status: "known" as const, machines }
}

function makeStartResult(overrides: Record<string, unknown> = {}) {
  const includeStartedStatus = overrides.success !== false && overrides.alreadyRunning !== true
  return {
    ...(includeStartedStatus ? { status: "started" } : {}),
    success: true,
    alreadyRunning: false,
    busy: false,
    message: "This computer is connected.",
    ...overrides,
  }
}

function makePairResult<M extends string | null = string>(
  machineId: M = "cm_local00001" as M,
  overrides: Record<string, unknown> = {},
) {
  return {
    status: "started",
    success: true,
    busy: false,
    message: "This computer is connected.",
    machineId,
    ...overrides,
  }
}

function makeListenResult(phase: string, overrides: Record<string, unknown> = {}, registrationId = 1) {
  return { registrationId, snapshot: makeBootSnapshot(phase, overrides) }
}

const makeMachineNotFoundError = () =>
  new CommunityApiError({ code: "not_found", message: "Machine not found", retryable: false }, 404)

function expectDiscoveryUnknownReport(
  probeReason: string,
  stallStage: string,
  recoveryAttempt?: number,
) {
  expect(mocks.reportClientError).toHaveBeenCalledWith(
    `Desktop local discovery unknown (${probeReason})`,
    expect.objectContaining({
      kind: "native_boot_failed",
      code: "discovery_unknown",
      state: expect.objectContaining({
        probeReason,
        stallStage,
        ...(recoveryAttempt !== undefined ? { recoveryAttempt } : {}),
      }),
    }),
  )
}

async function withRealCollectorBeacon(
  fn: (ctx: {
    capturedBatches: Array<{ events: Array<Record<string, unknown>> }>
    sendBeaconSpy: ReturnType<typeof vi.fn>
    resetCollectorCase: (opts?: Parameters<typeof resetBootCase>[0]) => void
    waitForBatchCount: (expected: number) => Promise<Array<Record<string, unknown>>>
    assertAllBatchesValid: () => void
  }) => Promise<void>,
) {
  const realCollector = await vi.importActual<typeof import("@alook/shared/client-errors/collector")>(
    "@alook/shared/client-errors/collector",
  )
  const origPath = `${window.location.pathname}${window.location.search}${window.location.hash}`
  const origSendBeacon = navigator.sendBeacon
  const origRuntime = (window as Window & { __ALOOK_NATIVE_RUNTIME__?: unknown }).__ALOOK_NATIVE_RUNTIME__
  const capturedBatches: Array<{ events: Array<Record<string, unknown>> }> = []
  const sendBeaconSpy = vi.fn((_url: string, data?: BodyInit | null) => {
    if (data instanceof Blob) {
      void data.text().then((txt) => {
        capturedBatches.push(JSON.parse(txt) as { events: Array<Record<string, unknown>> })
      })
    }
    return true
  })

  window.history.replaceState(null, "", "/c")
  Object.defineProperty(window, "__ALOOK_NATIVE_RUNTIME__", {
    configurable: true,
    writable: true,
    value: { platform: "macos", appVersion: "0.1.120" },
  })
  Object.defineProperty(navigator, "sendBeacon", {
    configurable: true,
    writable: true,
    value: sendBeaconSpy,
  })
  mocks.reportClientError.mockImplementation(
    (error: unknown, options?: Parameters<typeof realCollector.reportClientError>[1]) =>
      realCollector.reportClientError(error, options),
  )

  const resetCollectorCase = (opts?: Parameters<typeof resetBootCase>[0]) => {
    resetBootCase({ resetTauri: true, bridgeUnavailable: true, ...opts })
    resetClientErrorTelemetryForTests()
    capturedBatches.length = 0
    sendBeaconSpy.mockClear()
  }
  const waitForBatchCount = async (expected: number) => {
    await waitFor(() => expect(capturedBatches.length).toBeGreaterThanOrEqual(expected))
    return capturedBatches.flatMap((batch) => batch.events)
  }
  const assertAllBatchesValid = () => {
    for (const batch of capturedBatches) {
      expect(parseApiClientErrorBatch(batch).ok, JSON.stringify(batch)).toBe(true)
    }
  }

  try {
    await fn({ capturedBatches, sendBeaconSpy, resetCollectorCase, waitForBatchCount, assertAllBatchesValid })
  } finally {
    setOnline(true)
    mocks.reportClientError.mockReset()
    resetClientErrorTelemetryForTests()
    window.history.replaceState(null, "", origPath)
    Object.defineProperty(window, "__ALOOK_NATIVE_RUNTIME__", {
      configurable: true,
      writable: true,
      value: origRuntime,
    })
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      writable: true,
      value: origSendBeacon,
    })
  }
}

function makeNotFoundError(message = "machine not found", path?: string) {
  return new CommunityApiError(
    { code: "not_found", message, retryable: false },
    404,
    path ? message : undefined,
    path,
  )
}

function makePairPayload(machineKey: string, overrides: Record<string, unknown> = {}) {
  return {
    machineKey,
    machineId: null,
    expectedOwnerUserId: "u_alice",
    authGeneration: expect.any(Number),
    ...overrides,
  }
}

function bootTelemetryMatcher(overrides: Record<string, unknown>) {
  return expect.objectContaining({
    boundary: "desktop_runtime_boot",
    noStack: true,
    breadcrumbs: [],
    ...overrides,
  })
}

function bootTimingMatcher(code: string, state: Record<string, unknown>) {
  return expect.objectContaining({
    kind: "boot_timing",
    boundary: "desktop_runtime_boot",
    code,
    breadcrumbs: [],
    state: expect.objectContaining({ bootKind: code, ...state }),
  })
}

function mockAutoPair(opts: {
  machines?: TauriHandler
  eligibility?: Record<string, unknown> | (() => unknown)
  pair?: TauriHandler
  known?: boolean
  extra?: Record<string, TauriHandler>
  tauriOpts?: Parameters<typeof mockTauri>[1]
} = {}) {
  const eligibility = typeof opts.eligibility === "function"
    ? opts.eligibility
    : makeEligibility(opts.eligibility)
  mockTauri(
    {
      daemon_local_machines: opts.machines ?? (opts.known ? knownMachines() : []),
      daemon_auto_pair_eligibility: eligibility,
      ...(opts.pair !== undefined ? { daemon_pair: opts.pair } : {}),
      ...opts.extra,
    },
    opts.tauriOpts,
  )
}

async function flushMicrotasks(ticks = 3) {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) await Promise.resolve()
  })
}

async function advanceTimers(ms: number, microtasks = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
    for (let i = 0; i < microtasks; i += 1) await Promise.resolve()
  })
}

async function withFakeTimers(run: () => Promise<void>) {
  vi.useFakeTimers()
  try {
    await run()
  } finally {
    vi.useRealTimers()
  }
}

async function emitBootSnapshot(
  channels: StubBootChannel[],
  phase: string,
  overrides?: Record<string, unknown>,
) {
  await act(async () => {
    channels.at(-1)?.onmessage?.(makeBootSnapshot(phase, overrides))
  })
}

function renderReconnect(machineId: string) {
  const outcomes: LocalReconnectOutcome[] = []
  const view = renderCommunity(
    <ReconnectHarness machineId={machineId} onOutcome={(outcome) => outcomes.push(outcome)} />,
  )
  mountedViews.push(() => view.unmount())
  return {
    view,
    outcomes,
    trigger: () => fireEvent.click(view.getByTestId("trigger-reconnect")),
    rerenderMachine: (nextId: string) => {
      outcomes.length = 0
      view.rerender(<ReconnectHarness machineId={nextId} onOutcome={(outcome) => outcomes.push(outcome)} />)
    },
  }
}

const BUSY_REASONS: LocalDaemonBusyReason[] = [
  "pair_in_flight",
  "coarse_lock",
  "launch_lock",
  "replace_lock",
  "pid_unknown",
  "pid_access_denied",
  "pid_file_corrupt",
  "pid_file_unreadable",
  "pid_probe_error",
]

function mockLocalStart(
  recordOverrides: Partial<LocalDaemonMachine> = {},
  startResult: TauriHandler = makeStartResult(),
  opts?: { known?: boolean; extra?: Record<string, TauriHandler>; tauriOpts?: Parameters<typeof mockTauri>[1] },
) {
  const rec = makeLocalRecord(recordOverrides)
  mockTauri(
    {
      daemon_local_machines: opts?.known ? knownMachines(rec) : [rec],
      daemon_start_local: startResult,
      ...opts?.extra,
    },
    opts?.tauriOpts,
  )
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
  mocks.bridgeRefreshError.current = null
  mocks.bridgeOutdated.current = false
  mocks.syncedAccount.current = { userId: "u_alice", authGeneration: 7 }
  mocks.syncDesktopActiveAccount.mockImplementation(async (userId: string | null) => {
    mocks.bridgeRefreshError.current = null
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
    mockLocalStart({}, { success: true, alreadyRunning: false, message: "Daemon started" }, {
      tauriOpts: { strict: (cmd) => `unexpected command ${cmd}` },
    })

    const finishReconnect = beginLocalMachineReconnect("cm_local00001")
    finishReconnect({ keepUntilOnlineMs: 15_000 })
    const view = renderCommunity(<UnifiedSchedulerHarness />)
    await waitFor(() =>
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_start_local", {
        machineId: "cm_local00001",
        expectedOwnerUserId: "u_alice",
        authGeneration: expect.any(Number),
      }),
    )
    expect(isLocalMachineReconnecting("cm_local00001")).toBe(true)

    mocks.machines.current = [makeMachine({ status: "online" })]
    view.rerender(<UnifiedSchedulerHarness />)
    await waitFor(() => expect(isLocalMachineReconnecting("cm_local00001")).toBe(false))
  })

  it("skips cold-boot start when daemon is running, busy, remote, or another owner", async () => {
    mockBridgeUnavailable()
    mocks.machines.current = ["cm_running01", "cm_busy00002", "cm_remote003", "cm_otheru004"].map((id) =>
      makeMachine({ id }),
    )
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
    await waitFor(() =>
      expect(view.getByTestId("auto-restart-state")).toHaveAttribute(
        "data-local-ids",
        "cm_running01,cm_busy00002,cm_otheru004",
      ),
    )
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
    await waitFor(() => expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_local_machines"))

    // User stops the daemon mid-session -> machine goes offline and window regains focus.
    // Desktop stays open and NEVER background auto-restarts!
    localRunning = false
    mocks.machines.current = [makeMachine({ status: "offline" })]
    view.rerender(<UnifiedSchedulerHarness />)
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
    })
    await flushMicrotasks(2)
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
        daemon_runtime_capability: RUNTIME_CAPABLE,
        daemon_pair: makePairResult("cm_local00001", {
          message: "Daemon paired and started",
          bootTiming: makeBootTiming(),
        }),
      },
      { strict: true, includeDefaultListen: false },
    )

    const reconnect = renderReconnect("cm_local00001")
    reconnect.trigger()
    await waitFor(() => expect(reconnect.outcomes).toEqual([{ status: "started" }]))
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/community/machines/cm_local00001/reconnect",
      expect.objectContaining({ method: "POST" }),
    )
    expect(mocks.tauriInvoke).toHaveBeenCalledWith(
      "daemon_pair",
      makePairPayload("cmt_0123456789abcdef0123456789abcdef", { machineId: "cm_local00001" }),
    )
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Reconnecting machine…")
    // Reconnect cmt_ must NEVER emit boot_timing with first_pair.
    expect(mocks.reportClientError).not.toHaveBeenCalledWith(expect.anything(), BOOT_TIMING_MATCHER)

    reconnect.rerenderMachine("cm_remote9999")
    reconnect.trigger()
    await waitFor(() => expect(reconnect.outcomes).toEqual([{ status: "not_local" }]))

    resetDesktopLocalDaemonForTest()
    mocks.onlineAccount.current = true
    mocks.apiFetch.mockRejectedValueOnce(new Error("MACHINE_LIMIT_REACHED"))
    reconnect.rerenderMachine("cm_local00001")
    reconnect.trigger()
    await waitFor(() => expect(reconnect.outcomes).toEqual([{ status: "limit_reached" }]))

    resetDesktopLocalDaemonForTest()
    mocks.onlineAccount.current = true
    const tauri212Error = "daemon_local_machines not allowed. Command not found"
    expect(isOutdatedNativeError(tauri212Error)).toBe(true)
    mocks.tauriInvoke.mockRejectedValueOnce(new Error(tauri212Error))
    reconnect.outcomes.length = 0
    reconnect.trigger()
    await waitFor(() => expect(reconnect.outcomes).toEqual([{ status: "not_local" }]))
    expect(mocks.toastError).not.toHaveBeenCalled()

    // Empty pairLocalDaemon error message falls back to localized connect-failed copy.
    resetDesktopLocalDaemonForTest()
    mocks.onlineAccount.current = true
    mockTauri(
      {
        daemon_local_machines: [makeLocalRecord()],
        daemon_runtime_capability: RUNTIME_CAPABLE,
        daemon_pair: makePairResult(null, { status: "failed", success: false, message: "" }),
      },
      { strict: true, includeDefaultListen: false },
    )
    reconnect.outcomes.length = 0
    reconnect.trigger()
    await waitFor(() =>
      expect(reconnect.outcomes).toEqual([
        { status: "fallback", reason: "Couldn't connect this computer." },
      ]),
    )
    expect(mocks.toastError).toHaveBeenCalledWith("Couldn't connect this computer.")

    // Non-Error throw falls back to localized connect-failed copy.
    resetDesktopLocalDaemonForTest()
    mocks.onlineAccount.current = true
    mocks.apiFetch.mockRejectedValueOnce(null)
    reconnect.outcomes.length = 0
    reconnect.trigger()
    await waitFor(() =>
      expect(reconnect.outcomes).toEqual([
        { status: "fallback", reason: "Couldn't connect this computer." },
      ]),
    )
  })

  it("always auto-starts a previously stopped owned local daemon when Desktop opens (no Stop suppression)", async () => {
    mockBridgeUnavailable()
    mocks.machines.current = [makeMachine({ status: "offline" })]
    mockLocalStart({}, makeStartResult({ message: "Daemon started" }), { tauriOpts: { strict: true } })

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
    const notFoundEnvelope = makeNotFoundError("machine not found", "/api/community/machines/cm_local00001")
    const stoppedLocal = knownMachines(makeLocalRecord({ running: false, hasLaunchRecord: true }))

    // 1) Primary-D1 404 machine-not-found -> passes authenticationAccount on BOTH GET /:id and POST /pair,
    //    cleans dead local creds, NEVER calls daemon_start_local, and continues cleanly into auto first-pair.
    mocks.apiFetch
      .mockRejectedValueOnce(notFoundEnvelope)
      .mockResolvedValueOnce(pairTokenResponse("c", "2026-12-24T01:00:00Z"))
    mockTauri(
      {
        daemon_local_machines: stoppedLocal,
        daemon_cleanup_deleted_local_machine: { outcome: "cleaned" },
        daemon_auto_pair_eligibility: makeEligibility(),
        daemon_pair: makePairResult("cm_new_after_clean", { message: "paired" }),
      },
      { strict: true },
    )

    renderBootHarness()
    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledWith(
        "/api/community/machines/cm_local00001",
        expect.objectContaining({
          method: "GET",
          authenticationAccount: "u_alice",
          signal: expect.any(AbortSignal),
        }),
      )
      expect(mocks.apiFetch).toHaveBeenCalledWith(
        "/api/community/machines/pair",
        expect.objectContaining({ method: "POST", authenticationAccount: "u_alice" }),
      )
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_cleanup_deleted_local_machine", {
        machineId: "cm_local00001",
        expectedOwnerUserId: "u_alice",
        authGeneration: expect.any(Number),
      })
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("connected")
      expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent("cm_new_after_clean")
    })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_start_local", expect.anything())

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
      await expectBoot({ outcome: "discovery_unknown", detail: scenario.detail, blocking: true })
      expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_start_local", expect.anything())
    }

    // 3) Cookie-switch AbortError on GET /:id and hung GET /:id boot timeout keep credentials intact (zero cleanup/start).
    resetBootCase({ resetApi: true, resetTauri: true })
    mocks.apiFetch.mockRejectedValueOnce(new DOMException("Request account no longer matches session", "AbortError"))
    mockTauri(
      { daemon_local_machines: stoppedLocal },
      { strict: (cmd) => `must not call ${cmd} on account mismatch` },
    )
    await expectBoot({ outcome: "discovery_unknown", detail: "primary_verify_aborted" })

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
    await expectBoot({ outcome: "discovery_unknown", detail: "primary_verify_timeout" }, { localStepTimeoutMs: 25 })
    expect(verifySignal?.aborted).toBe(true)
  })

  it("R9 #1: keeps credentials on 200, 409 MACHINE_OFFLINE, non-machine 404, and 503/network errors (never deletes)", async () => {
    mockBridgeUnavailable()
    const offlineConflict = new CommunityApiError(
      { code: "idempotency_conflict", message: "Target machine is offline", retryable: false },
      409,
    )
    const nonDeleteResponses: Array<{ label: string; setup: () => void }> = [
      { label: "200_online", setup: () => { mocks.apiFetch.mockResolvedValueOnce({ machineId: "cm_local00001", status: "online" }) } },
      { label: "409_offline", setup: () => { mocks.apiFetch.mockRejectedValueOnce(offlineConflict) } },
      { label: "404_generic", setup: () => { mocks.apiFetch.mockRejectedValueOnce(new ApiError("Not Found", 404)) } },
      {
        label: "404_other",
        setup: () => { mocks.apiFetch.mockRejectedValueOnce(makeNotFoundError("channel not found")) },
      },
      { label: "503", setup: () => { mocks.apiFetch.mockRejectedValueOnce(new ApiError("Service Unavailable", 503)) } },
    ]
    for (const c of nonDeleteResponses) {
      resetBootCase({ resetApi: true, resetTauri: true })
      c.setup()
      mockLocalStart({}, makeStartResult({ message: "started" }), {
        known: true,
        tauriOpts: { strict: (cmd) => `unexpected ${cmd} in ${c.label}` },
      })
      await expectBoot({ outcome: "connected" })
      expect(mocks.tauriInvoke).toHaveBeenCalledWith(
        "daemon_start_local",
        expect.objectContaining({ machineId: "cm_local00001" }),
      )
      expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_cleanup_deleted_local_machine", expect.anything())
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
    mockLocalStart({}, { success: false, alreadyRunning: true, message: "already in progress" })

    const view = renderCommunity(<BootHarness />)
    await waitForBootState({ blocking: true, phase: "error" })
    view.unmount()
  })

  it("treats started.busy=true on Logo boot as retryable error instead of false-ready and recovers cleanly on Retry", async () => {
    mockBridgeUnavailable()
    let startCall = 0
    mockLocalStart({}, () => {
      startCall += 1
      return startCall === 1
        ? makeStartResult({ success: false, busy: true, message: BUSY_MSG })
        : makeStartResult({ message: "connected" })
    })

    await expectBoot({ blocking: true, phase: "error" })
    clickRetry()
    await waitForBootState({ blocking: false, outcome: "connected" })
    expect(startCall).toBe(2)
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
        daemon_runtime_capability: RUNTIME_CAPABLE,
        daemon_pair: makePairResult("cm_local00001", {
          message: "Daemon paired and started",
          bootTiming: makeBootTiming(),
        }),
      },
      { strict: true },
    )

    const outcomes: LocalReconnectOutcome[] = []
    const renderBoth = (machineId: string) => (
      <>
        <UnifiedSchedulerHarness />
        <ReconnectHarness machineId={machineId} onOutcome={(outcome) => outcomes.push(outcome)} />
      </>
    )
    mocks.machines.current = [makeMachine({ status: "online" })]
    const view = renderCommunity(renderBoth("cm_local00001"))

    mocks.machines.current = [makeMachine({ status: "offline" })]
    fireEvent.click(view.getByTestId("trigger-reconnect"))
    view.rerender(renderBoth("cm_local00001"))
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
      releaseLocalList?.([makeLocalRecord()])
      await Promise.resolve()
    })

    await waitFor(() => expect(outcomes).toEqual([{ status: "started" }]))
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_start_local", expect.anything())

    outcomes.length = 0
    view.rerender(renderBoth("cm_remote9999"))
    fireEvent.click(view.getByTestId("trigger-reconnect"))
    await waitFor(() => expect(outcomes).toEqual([{ status: "not_local" }]))

    resetDesktopLocalDaemonForTest()
    mocks.onlineAccount.current = true
    mockTauri(
      {
        daemon_local_machines: [makeLocalRecord()],
        daemon_runtime_capability: RUNTIME_CAPABLE,
        daemon_pair: makePairResult(null, { status: "busy", success: false, busy: true, message: BUSY_MSG }),
      },
      { strict: true },
    )
    outcomes.length = 0
    view.rerender(
      <ReconnectHarness machineId="cm_local00001" onOutcome={(outcome) => outcomes.push(outcome)} />,
    )
    fireEvent.click(view.getByTestId("trigger-reconnect"))
    await waitFor(() => expect(outcomes).toEqual([{ status: "already_in_progress" }]))
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it("syncs active account to Rust and executes silent headless cmt_ auto-pair only when online and cleanly eligible", async () => {
    mocks.machines.current = []
    mockBridgeUnavailable()
    const pairToken = `cmt_${"c".repeat(32)}`

    mockAutoPair({ pair: makePairResult("cm_pair_ok01"), tauriOpts: { strict: true } })
    mocks.apiFetch.mockResolvedValueOnce(pairTokenResponse("c"))

    const view = renderCommunity(<UnifiedSchedulerHarness accountId="u_alice" onlineAccount />)
    await waitFor(() => expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_pair", makePairPayload(pairToken)))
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
    resetBootCase({ bridgeUnavailable: true })
    mockTauri({ daemon_local_machines: [] }, { strict: true })
    const offlineView = renderCommunity(<UnifiedSchedulerHarness accountId="u_bob" onlineAccount={false} />)
    await flushMicrotasks(2)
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
    mockAutoPair({
      eligibility: () => {
        eligibilityCalls += 1
        events.push(`eligibility:${eligibilityCalls}`)
        if (eligibilityCalls === 1) throw new Error("temporary bridge startup failure")
        return makeEligibility()
      },
      pair: () => {
        events.push("pair")
        return makePairResult("cm_slow01")
      },
      tauriOpts: { strict: true },
    })
    mocks.apiFetch.mockResolvedValueOnce(pairTokenResponse("f"))

    renderBootHarness({ accountId: "u_slow", onlineAccount: true })
    await flushMicrotasks()
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_auto_pair_eligibility")
    expect(events).toEqual(["sync:start:u_slow"])

    await act(async () => { resolveSync?.() })
    await flushMicrotasks()
    await waitFor(() => expect(eligibilityCalls).toBe(1))
    expect(events.indexOf("sync:done:u_slow")).toBeLessThan(events.indexOf("eligibility:1"))
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    clickRetry()
    await waitFor(() =>
      expect(mocks.tauriInvoke).toHaveBeenCalledWith(
        "daemon_pair",
        makePairPayload(pairToken, { expectedOwnerUserId: "u_slow", authGeneration: 19 }),
      ),
    )
    expect(eligibilityCalls).toBe(2)
    expect(events).toEqual(["sync:start:u_slow", "sync:done:u_slow", "eligibility:1", "eligibility:2", "pair"])
  })

  it("defers auto-pair without minting a token or poisoning autoPairAttemptedRef while pairInProgress is true", async () => {
    mocks.machines.current = []
    mocks.onlineAccount.current = true
    mockBridgeUnavailable()
    const pairToken = `cmt_${"d".repeat(32)}`

    let eligibilityCalls = 0
    mockAutoPair({
      eligibility: () => {
        eligibilityCalls += 1
        return eligibilityCalls === 1
          ? makeEligibility({ eligible: false, pairInProgress: true })
          : makeEligibility()
      },
      pair: makePairResult("cm_busy01"),
      tauriOpts: { strict: true },
    })
    mocks.apiFetch.mockResolvedValueOnce(pairTokenResponse("d"))

    await expectBoot({ phase: "error" }, { accountId: "u_busy", onlineAccount: true })
    expect(eligibilityCalls).toBe(1)
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_pair", expect.anything())

    // Once the in-flight pair finishes, Retry auto-pairs cleanly.
    clickRetry()
    await waitFor(() =>
      expect(mocks.tauriInvoke).toHaveBeenCalledWith(
        "daemon_pair",
        makePairPayload(pairToken, { expectedOwnerUserId: "u_busy" }),
      ),
    )
    expect(eligibilityCalls).toBe(2)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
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
      daemon_local_machines: knownMachines(makeLocalRecord({ machineId: "cm_running01", running: true })),
    })
    mockBridgeAvailable("cm_running01")

    renderBootHarness()
    await waitForBootState({ blocking: false })
    expect(mocks.syncDesktopActiveAccount).toHaveBeenCalledWith("u_alice")
  })

  it("streams download bytes, executes silent first-login cmt_ auto-pair once ready, and records receipt machineId", async () => {
    const pairToken = `cmt_${"c".repeat(32)}`
    let paired = false
    mockAutoPair({
      machines: () => (paired ? [makeLocalRecord({ machineId: "cm_logo_ap01", running: true })] : []),
      pair: () => {
        paired = true
        return makePairResult("cm_logo_ap01")
      },
      extra: {
        desktop_runtime_boot_listen: makeListenResult("downloading", {
          downloadedBytes: 12_000_000,
          totalBytes: 52_800_000,
          currentAsset: "runtime",
        }, 2),
      },
    })
    mocks.refreshLocalBridgeStatus.mockImplementation(async () =>
      paired
        ? { available: true, machineId: "cm_logo_ap01", ownerUserId: "u_alice" }
        : { ...UNAVAILABLE_BRIDGE },
    )
    mocks.apiFetch.mockResolvedValue(pairTokenResponse("c"))

    renderBootHarness()
    await waitForBootState({ phase: "downloading", bytes: "12000000/52800000" })
    await emitBootSnapshot(channels, "ready", { downloadedBytes: 52_800_000, totalBytes: 52_800_000 })

    await waitForBootState({ blocking: false })
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/community/machines/pair",
      expect.objectContaining({ method: "POST" }),
    )
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_pair", makePairPayload(pairToken))
    expect(getAutoPairedMachineIdForAccount("u_alice")).toBe("cm_logo_ap01")
  })

  it("exposes no offline bypass action on error and emits 0-PII ui_retry without global breadcrumbs", async () => {
    mockTauri({
      desktop_runtime_boot_listen: makeListenResult("error", {
        errorMessage: "Check your connection and try again.",
        retryable: true,
      }, 3),
      desktop_runtime_boot_retry: makeBootSnapshot("checking"),
    })

    renderBootHarness()
    await waitForBootState({ phase: "error", blocking: true })
    expect(screen.getByTestId("has-continue-offline")).toHaveTextContent("false")
    clickRetry()
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("desktop_runtime_boot_retry")
    expect(mocks.recordClientErrorBreadcrumb).toHaveBeenCalledWith("boot:retry")
    expect(mocks.reportClientError).toHaveBeenCalledWith(
      "Desktop runtime boot retry (native_error)",
      bootTelemetryMatcher({ kind: "ui_retry", code: "ui_retry", force: true }),
    )
  })

  it("emits 0-PII native_boot_failed telemetry without global breadcrumbs on cmt_ auto-pair errors", async () => {
    mockTauri({ daemon_local_machines: [], daemon_auto_pair_eligibility: makeEligibility() })
    mocks.apiFetch.mockRejectedValueOnce(
      new Error("HTTP 500 with cmt_secret_leak_999999 at /Users/alice/private"),
    )

    renderBootHarness()
    await waitForBootState({ phase: "error" })
    expect(mocks.recordClientErrorBreadcrumb).toHaveBeenCalledWith("boot:starting")
    expect(mocks.recordClientErrorBreadcrumb).toHaveBeenCalledWith("boot:error")
    expect(mocks.reportClientError).toHaveBeenCalledWith(
      "Desktop auto-pair failed (pair_request_failed)",
      bootTelemetryMatcher({
        kind: "native_boot_failed",
        code: "native_boot_failed",
        state: { endpoint: "/api/community/machines/pair" },
      }),
    )
    const serialized = JSON.stringify(mocks.reportClientError.mock.calls)
    expect(serialized).not.toContain("cmt_")
    expect(serialized).not.toContain("/Users/alice")
  })

  it("never hangs on Starting… when stray native Starting arrives during invoke and launch fails, times out, or succeeds", async () => {
    const startWithStrayStarting = (result: () => unknown) => {
      mockLocalStart({}, () => {
        channels[0]?.onmessage(makeBootSnapshot("starting"))
        return result()
      })
    }

    // 1) Stray native "starting" during daemon_start_local invoke that fails -> settles cleanly to error (Retry).
    startWithStrayStarting(() => makeStartResult({ success: false, message: "launch crashed" }))
    await expectBoot({ phase: "error", blocking: true })

    // 2) Stray native "starting" during hanging invoke -> bounded timeout settles cleanly to error (Retry).
    resetBootCase()
    startWithStrayStarting(() => new Promise(() => {}))
    await expectBoot({ phase: "error", blocking: true }, { localStepTimeoutMs: 25 })

    // 3) Stray native "starting" during invoke that succeeds -> settles cleanly to ready (unblocked).
    resetBootCase()
    startWithStrayStarting(() => makeStartResult({ message: "connected" }))
    await expectBoot({ phase: "ready", blocking: false })
  })

  it("re-runs local launch cleanly on Try again without Web deciding force-reprovision (single Rust retry authority)", async () => {
    let startCalls = 0
    mockLocalStart({}, () => {
      startCalls += 1
      return startCalls === 1
        ? makeStartResult({ status: "failed", success: false, message: "broken cached slot" })
        : makeStartResult({ message: "connected" })
    })

    await expectBoot({ phase: "error", blocking: true })
    expect(startCalls).toBe(1)

    clickRetry()
    await waitForBootState({ blocking: false, phase: "ready" })
    expect(startCalls).toBe(2)
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("desktop_runtime_boot_retry", expect.anything())
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("desktop_runtime_boot_retry")
  })

  it("cancels in-flight auto-pair on timeout so a late eligibility reply never overwrites error back to starting", async () => {
    let resolveEligibility: ((value: unknown) => void) | null = null
    mockAutoPair({ eligibility: () => new Promise((resolve) => { resolveEligibility = resolve }) })

    await expectBoot({ phase: "error", blocking: true }, { localStepTimeoutMs: 25 })

    // Late eligibility response arriving AFTER timeout must be ignored cleanly (no starting transition, no pair API call).
    await act(async () => { resolveEligibility?.(makeEligibility()) })
    await flushMicrotasks(2)
    expect(screen.getByTestId("phase")).toHaveTextContent("error")
    expect(screen.getByTestId("blocking")).toHaveTextContent("true")
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it("skips forced runtime re-provisioning on Try again after network pair or account-sync errors", async () => {
    // 1) Network pair request error -> Try again must NOT call desktop_runtime_boot_retry.
    let apiAttempt = 0
    mockAutoPair({ pair: makePairResult("cm_retry_ok") })
    mocks.apiFetch.mockImplementation(async () => {
      apiAttempt += 1
      if (apiAttempt === 1) throw new Error("network timeout")
      return pairTokenResponse("d")
    })

    await expectBoot({ phase: "error" })
    clickRetry()
    await waitForBootState({ blocking: false })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("desktop_runtime_boot_retry", expect.anything())

    // 2) Account-sync error -> Try again must NOT call desktop_runtime_boot_retry.
    resetBootCase()
    let syncAttempt = 0
    mocks.syncDesktopActiveAccount.mockImplementation(async (userId: string | null) => {
      syncAttempt += 1
      if (syncAttempt === 1 && userId === "u_alice") throw new Error("temporary sync error")
      mocks.syncedAccount.current = { userId, authGeneration: syncAttempt + 10 }
    })
    mockBridgeAvailable("cm_sync_ok")
    mockTauri({
      daemon_local_machines: knownMachines(makeLocalRecord({ machineId: "cm_sync_ok", running: true })),
    })

    await expectBoot({ phase: "error" })
    clickRetry()
    await waitForBootState({ blocking: false })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("desktop_runtime_boot_retry", expect.anything())
  })

  it("never calls desktop_runtime_boot_retry on pair_failed Retry and lets Rust launcher own retry authority", async () => {
    let attempt = 0
    mockAutoPair({
      pair: () => {
        attempt += 1
        return attempt === 1
          ? makePairResult(null, { status: "busy", success: false, busy: true, message: BUSY_MSG })
          : makePairResult("cm_busy_ok")
      },
    })
    mocks.apiFetch.mockResolvedValue(pairTokenResponse("e"))

    await expectBoot({ phase: "error" })
    clickRetry()
    await waitForBootState({ blocking: false })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("desktop_runtime_boot_retry")
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("desktop_runtime_boot_retry", expect.anything())
  })

  it("bypasses Logo boot download immediately on explicit running external bridge (account-first) and emits external_bridge_reused", async () => {
    mockTauri({
      desktop_runtime_boot_listen: makeListenResult("downloading", {
        downloadedBytes: 1_024,
        totalBytes: 50_000_000,
        currentAsset: "runtime",
      }, 44),
    })
    mockBridgeAvailable("cm_ext000001", "u_alice", { installSource: "npm" })

    await expectBoot({ blocking: false, phase: "ready", outcome: "connected" })
    expect(mocks.syncDesktopActiveAccount).toHaveBeenCalledWith("u_alice")
    expect(mocks.reportClientError).toHaveBeenCalledWith(
      "Desktop reused running external daemon bridge",
      bootTelemetryMatcher({
        kind: "external_bridge_reused",
        code: "external_bridge_reused",
        state: expect.objectContaining({
          installSource: "external",
          durationMs: expect.any(Number),
        }),
      }),
    )
    const callText = JSON.stringify(mocks.reportClientError.mock.calls)
    expect(callText).not.toContain("cm_ext000001")
    expect(callText).not.toContain("u_alice")

    // Verified-owner early bridge with omitted/null installSource passes through under both downloading and error phases.
    const downloadingListen = makeListenResult("downloading", {
      downloadedBytes: 2048,
      totalBytes: 10000,
      currentAsset: "runtime",
    })
    const errorListen = makeListenResult("error", { errorMessage: "Setup failed", retryable: true })
    for (const nativePhase of ["downloading", "error"] as const) {
      for (const installSource of [undefined, null] as const) {
        resetBootCase({ clearReports: true })
        mockTauri({
          desktop_runtime_boot_listen: nativePhase === "error" ? errorListen : downloadingListen,
          daemon_local_machines: [],
        })
        mockBridgeAvailable("cm_legacyext01", "u_alice", installSource === null ? { installSource: null } : undefined)
        await expectBoot({ blocking: false, phase: "ready", outcome: "connected" })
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
      mockTauri({ desktop_runtime_boot_listen: downloadingListen, daemon_local_machines: [] })
      mockBridgeAvailable(
        "cm_blocked01",
        blocked.ownerUserId,
        blocked.installSource !== undefined ? { installSource: blocked.installSource } : undefined,
      )
      await expectBoot({ blocking: true, phase: "downloading" })
      expect(mocks.reportClientError).not.toHaveBeenCalled()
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

    await expectBoot({ outcome: "incompatible_shell", blocking: false, phase: "ready" })
  })

  it("aligns LOCAL_BOOT_STEP_TIMEOUT_MS strictly above Rust DAEMON_PAIR_TIMEOUT (75s > 60s)", () => {
    expect(LOCAL_BOOT_STEP_TIMEOUT_MS).toBe(75_000)
    expect(LOCAL_BOOT_STEP_TIMEOUT_MS).toBeGreaterThan(60_000)
  })

  it("never mints a duplicate pairing token when Try again sees pairInProgress from Rust", async () => {
    let eligibilityCalls = 0
    mockAutoPair({
      eligibility: () => {
        eligibilityCalls += 1
        return makeEligibility({ eligible: false, pairInProgress: true })
      },
    })

    await expectBoot({ phase: "error" })
    expect(eligibilityCalls).toBe(1)
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_pair", expect.anything())

    // Clicking Try again while Rust still reports pairInProgress MUST NOT mint a token or force slot replacement.
    clickRetry()
    await waitFor(() => expect(eligibilityCalls).toBe(2))
    await waitForBootState({ phase: "error" })
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_pair", expect.anything())
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("desktop_runtime_boot_retry", expect.anything())
  })

  it("preserves Pick an agent onboarding by recording the newly paired local machine discovered on retry", async () => {
    let attempt = 0
    mocks.apiFetch.mockResolvedValueOnce(pairTokenResponse("9"))
    mockAutoPair({
      machines: () =>
        attempt === 0
          ? []
          : [makeLocalRecord({ machineId: "cm_retry_paired01", ownerUserId: "u_alice", running: true })],
      // Simulate first attempt timing out while daemon finishes writing credentials right after.
      pair: () => new Promise(() => {}),
    })

    await expectBoot({ phase: "error" }, { localStepTimeoutMs: 40 })
    expect(getAutoPairedMachineIdForAccount("u_alice")).toBeNull()

    // Daemon completes pairing before user clicks Try again; retry discovers the local machine and verifies its Bridge.
    attempt = 1
    mockBridgeAvailable("cm_retry_paired01")
    clickRetry()
    await waitForBootState({ blocking: false })
    expect(getAutoPairedMachineIdForAccount("u_alice")).toBe("cm_retry_paired01")
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
  })

  it("never records a foreign account's bridge or local machine ID as pairedMachineId", async () => {
    let pairCompleted = false
    mocks.apiFetch.mockResolvedValueOnce(pairTokenResponse("7"))
    mocks.refreshLocalBridgeStatus.mockImplementation(async () =>
      pairCompleted
        // Bridge is owned by a different account — MUST NOT be attributed to u_alice.
        ? { available: true, machineId: "cm_foreign_bridge", ownerUserId: "u_bob" }
        : { ...UNAVAILABLE_BRIDGE },
    )
    mockAutoPair({
      machines: () =>
        pairCompleted
          // Only foreign local machines exist — MUST NOT fall back to refreshedMachines[0].
          ? [makeLocalRecord({ machineId: "cm_foreign_local0", ownerUserId: "u_bob", running: true })]
          : [],
      pair: () => {
        pairCompleted = true
        return makePairResult(null)
      },
    })

    await expectBoot({ outcome: "discovery_unknown", blocking: true })
    expect(getAutoPairedMachineIdForAccount("u_alice")).toBeNull()
  })

  it("records the newly paired local machine on Retry after a mid-pair remount saw pairInProgress=true", async () => {
    let phase: "busy" | "completed" = "busy"
    mockAutoPair({
      machines: () =>
        phase === "busy"
          ? []
          : [makeLocalRecord({ machineId: "cm_remount_paired01", ownerUserId: "u_alice", running: true })],
      eligibility: { eligible: false, pairInProgress: true },
    })

    // Fresh mount while Rust already has a daemon_pair in flight (simulates mid-pair remount).
    await expectBoot({ phase: "error" })
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(getAutoPairedMachineIdForAccount("u_alice")).toBeNull()

    // In-flight pair finishes before Retry; Retry discovers the owned local machine and verifies its Bridge.
    phase = "completed"
    mockBridgeAvailable("cm_remount_paired01")
    clickRetry()
    await waitForBootState({ blocking: false })
    expect(getAutoPairedMachineIdForAccount("u_alice")).toBe("cm_remount_paired01")
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it("treats HTTP 409 MACHINE_LIMIT_REACHED from POST /api/community/machines/pair as ineligible and enters the shell cleanly", async () => {
    mocks.apiFetch.mockRejectedValueOnce(new ApiError("MACHINE_LIMIT_REACHED", 409))
    mockAutoPair()

    await expectBoot({ blocking: false, phase: "ready" })
    expect(mocks.reportClientError).not.toHaveBeenCalled()
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_pair", expect.anything())
  })

  it("blocks unready offline boot with offline error (zero silent bypass) and recovers on Try again and window online", async () => {
    mocks.apiFetch.mockResolvedValue(pairTokenResponse("a"))
    mockAutoPair({ pair: makePairResult("cm_offline_rec01") })
    const offlineState = {
      blocking: true,
      phase: "error",
      offline: true,
      error: "You’re offline. Reconnect and try again.",
    }

    // 1) Offline with zero owned machines + onlineAccount=true -> stays blocked and recovers via Try again.
    setOnline(false)
    await expectBoot(offlineState, { onlineAccount: true })
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    setOnline(true)
    clickRetry()
    await waitForBootState({ blocking: false, phase: "ready" })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("desktop_runtime_boot_retry", expect.anything())

    // 2) Offline with zero owned machines + onlineAccount=false -> stays blocked and recovers automatically on window "online".
    resetBootCase()
    mocks.apiFetch.mockClear()
    setOnline(false)
    const onlineView = await expectBoot(offlineState, { onlineAccount: false })
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    onlineView.rerenderBoot({ onlineAccount: true })
    goOnline()
    await waitForBootState({ blocking: false, phase: "ready" })
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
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
      daemon_local_machines: knownMachines(makeLocalRecord({ machineId: "cm_sync_online", running: true })),
    })

    await expectBoot({ blocking: true, phase: "error", offline: true })
    goOnline()
    await waitForBootState({ blocking: false, phase: "ready" })

    // 2) Stopped local machine start fails while offline -> stays blocked with offline error and recovers on window "online".
    resetBootCase({ bridgeUnavailable: true })
    mocks.syncDesktopActiveAccount.mockImplementation(async (userId: string | null) => {
      mocks.syncedAccount.current = { userId, authGeneration: 30 }
    })
    let startAttempt = 0
    mockLocalStart({}, () => {
      startAttempt += 1
      return startAttempt === 1
        ? makeStartResult({ success: false, message: "offline" })
        : makeStartResult({ message: "started" })
    })
    setOnline(false)

    await expectBoot({ blocking: true, phase: "error", offline: true })
    goOnline()
    await waitForBootState({ blocking: false, phase: "ready" })
    expect(startAttempt).toBe(2)

    // 3) Auto-pair request drops offline mid-flight -> stays blocked with offline error and recovers on window "online".
    resetBootCase()
    let apiCalls = 0
    mocks.apiFetch.mockImplementation(async () => {
      apiCalls += 1
      if (apiCalls === 1) {
        setOnline(false)
        throw new Error("Failed to fetch")
      }
      return pairTokenResponse("b")
    })
    mockAutoPair({ pair: makePairResult("cm_drop_rec01") })
    setOnline(true)

    await expectBoot({ blocking: true, phase: "error", offline: true })
    goOnline()
    await waitForBootState({ blocking: false, phase: "ready" })
    expect(apiCalls).toBe(2)
  })

  it("preserves instant-ready paths while offline when Bridge v1 or an owned local machine is already ready/suppressed/unlaunched", async () => {
    setOnline(false)

    // 1) Bridge v1 already available for accountId.
    mockTauri({
      daemon_local_machines: knownMachines(makeLocalRecord({ machineId: "cm_bridge_off01", running: true })),
    })
    mockBridgeAvailable("cm_bridge_off01")
    await expectBoot({ blocking: false, phase: "ready" })

    // 2) Owned local machine reporting running WITHOUT verified Bridge -> discovery_unknown (never fake-ready).
    resetBootCase({ bridgeUnavailable: true })
    mockTauri({ daemon_local_machines: [makeLocalRecord({ running: true })] })
    await expectBoot(
      { outcome: "discovery_unknown", blocking: true },
      { bridgeVerifyRecheckDelaysMs: [1, 1] },
    )

    // 3) Owned local machine without launch record.
    resetBootCase()
    mockTauri({ daemon_local_machines: [makeLocalRecord({ running: false, hasLaunchRecord: false })] })
    await expectBoot({ blocking: false, phase: "ready" })
  })

  it("auto-recovers native boot error on window online without forcing cached slot replacement", async () => {
    setOnline(false)
    mockBridgeAvailable("cm_local00001", "u_alice", { installSource: "managed-slot" })
    mockTauri({
      desktop_runtime_boot_listen: makeListenResult("error", {
        errorMessage: "Check your connection and try again.",
        retryable: true,
      }, 9),
      desktop_runtime_boot_retry: makeBootSnapshot("ready"),
      daemon_local_machines: [makeLocalRecord({ running: true })],
    })

    await expectBoot({ blocking: true, phase: "error", offline: true })
    goOnline()
    await waitForBootState({ blocking: false, phase: "ready" })
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("desktop_runtime_boot_retry")
  })

  it("tracks truthful startingStage (start_local vs auto_pair) and advances startingElapsedMs without silently skipping", async () => {
    await withFakeTimers(async () => {
      // 1) start_local sub-stage advances elapsed time from 0 -> >= 2500ms while staying blocked until start finishes.
      let resolveStart!: (value: { success: boolean; alreadyRunning: boolean; message: string }) => void
      mockLocalStart({}, () => new Promise((resolve) => { resolveStart = resolve }))

      renderBootHarness()
      await advanceTimers(0, 2)
      expect(screen.getByTestId("phase")).toHaveTextContent("starting")
      expect(screen.getByTestId("starting-stage")).toHaveTextContent("start_local")
      expect(Number(screen.getByTestId("starting-elapsed").textContent)).toBe(0)

      await advanceTimers(3_000)
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
      expect(Number(screen.getByTestId("starting-elapsed").textContent)).toBeGreaterThanOrEqual(2_500)

      await act(async () => { resolveStart(makeStartResult({ message: "started" })) })
      await flushMicrotasks(2)
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("phase")).toHaveTextContent("ready")

      // 2) auto_pair sub-stage advances elapsed time through 3s and 10s thresholds while staying blocked until pair finishes.
      resetBootCase()
      let resolvePair!: (value: { success: boolean; message: string; machineId: string }) => void
      mocks.apiFetch.mockResolvedValueOnce(pairTokenResponse("d"))
      mockAutoPair({ pair: () => new Promise((resolve) => { resolvePair = resolve }) })

      renderBootHarness()
      await advanceTimers(0, 3)
      expect(screen.getByTestId("phase")).toHaveTextContent("starting")
      expect(screen.getByTestId("starting-stage")).toHaveTextContent("auto_pair")

      await advanceTimers(3_500)
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
      expect(Number(screen.getByTestId("starting-elapsed").textContent)).toBeGreaterThanOrEqual(3_000)

      await advanceTimers(7_000)
      expect(screen.getByTestId("blocking")).toHaveTextContent("true")
      expect(Number(screen.getByTestId("starting-elapsed").textContent)).toBeGreaterThanOrEqual(10_000)

      await act(async () => { resolvePair(makePairResult("cm_stage_ap01", { message: "connected" })) })
      await flushMicrotasks(3)
      expect(screen.getByTestId("blocking")).toHaveTextContent("false")
      expect(screen.getByTestId("phase")).toHaveTextContent("ready")
    })
  })

  it("does not emit boot_timing restart telemetry when daemon_start_local returns busy (success: false, alreadyRunning: true) or failed", async () => {
    // 1) Busy startLocalDaemon -> settles without emitting boot_timing restart telemetry.
    mocks.reportClientError.mockClear()
    mockLocalStart({}, { success: false, alreadyRunning: true, message: BUSY_MSG })
    await expectBoot({ phase: "error", blocking: true })
    expect(mocks.reportClientError).not.toHaveBeenCalledWith(expect.anything(), BOOT_TIMING_MATCHER)

    // 1b) Already-running fast-exit with verified Bridge -> no fake restart boot_timing telemetry.
    resetBootCase({ clearReports: true })
    mocks.refreshLocalBridgeStatus
      .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
      .mockResolvedValueOnce({ available: true, machineId: "cm_local00001", ownerUserId: "u_alice" })
    mockLocalStart({}, makeStartResult({ alreadyRunning: true, message: "This computer is already connected." }))
    await expectBoot({ blocking: false, outcome: "connected" })
    expect(mocks.reportClientError).not.toHaveBeenCalledWith(expect.anything(), BOOT_TIMING_MATCHER)

    // 2) Genuine successful restart -> emits ONE unified boot_timing event with restart receipt fields.
    resetBootCase({ clearReports: true })
    const restartTiming = makeBootTiming({ pathRefreshMs: 12, discoveryTotalMs: 240, slowestProbeMs: 210 })
    mockLocalStart({}, makeStartResult({ bootTiming: restartTiming }))
    await expectBoot({ blocking: false })
    expect(mocks.reportClientError).toHaveBeenCalledTimes(1)
    expect(mocks.reportClientError).toHaveBeenCalledWith(
      "Desktop boot completed",
      bootTimingMatcher("restart", restartTiming),
    )

    // 3) Brand-new auto-pair -> emits ONE unified boot_timing event with first_pair + all 6 daemon receipt fields.
    resetBootCase({ clearReports: true })
    mocks.apiFetch.mockResolvedValueOnce(pairTokenResponse("e"))
    const firstPairTiming = makeBootTiming({
      pathRefreshMs: 38,
      pathSource: "reg",
      discoveryTotalMs: 520,
      healthyCount: 2,
      slowestProbeId: "codex-cli",
      slowestProbeMs: 490,
    })
    mockAutoPair({ pair: makePairResult("cm_unified_01", { bootTiming: firstPairTiming }) })
    await expectBoot({ blocking: false })
    expect(mocks.reportClientError).toHaveBeenCalledTimes(1)
    expect(mocks.reportClientError).toHaveBeenCalledWith(
      "Desktop boot completed",
      bootTimingMatcher("first_pair", firstPairTiming),
    )
  })

  it("never produces fake Connected on missing launch record, auth_rejected, unknown discovery, or unready eligibility (Convergence #1 & #2)", async () => {
    mockBridgeUnavailable()
    const resetCase = () => resetBootCase({ resetApi: true })

    // 1) Missing launch record -> explicit reconnect_required (non-blocking, NEVER connected, NEVER auto-pairs).
    mockTauri({
      daemon_local_machines: knownMachines(makeLocalRecord({ running: false, hasLaunchRecord: false })),
    })
    await expectBoot({ outcome: "reconnect_required", blocking: false, detail: "missing_launch_record" })
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    // 2) Cold-boot deleted-machine cleanup returning `rotated` -> fails closed to discovery_unknown (cleanup_rotated).
    resetCase()
    mocks.apiFetch.mockRejectedValueOnce(makeNotFoundError())
    mockTauri({
      daemon_local_machines: knownMachines(makeLocalRecord({ running: false, hasLaunchRecord: true })),
      daemon_cleanup_deleted_local_machine: { outcome: "rotated" },
    })
    await expectBoot({ outcome: "discovery_unknown", blocking: true, detail: "cleanup_rotated" })

    // 3) Native discovery returning { status: "unknown" } -> explicit discovery_unknown (blocking error) & NEVER calls POST /pair!
    resetCase()
    mockTauri({ daemon_local_machines: { status: "unknown", reason: "daemons_dir_unreadable" } })
    await expectBoot({ outcome: "discovery_unknown", blocking: true, phase: "error" })
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    // 4) daemon_local_machines IPC failure -> explicit discovery_unknown (NEVER collapses to [] / auto-pair!).
    resetCase()
    mockTauri({ daemon_local_machines: () => { throw new Error("permission denied reading daemons dir") } })
    await expectBoot({ outcome: "discovery_unknown", blocking: true })
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    // 5) daemon_auto_pair_eligibility returning discoveryUnknown -> discovery_unknown (NEVER connected!).
    resetCase()
    mockAutoPair({ known: true, eligibility: { eligible: false, discoveryUnknown: true } })
    await expectBoot({ outcome: "discovery_unknown", blocking: true })
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    // 6) Cookie-switch AbortError on POST /pair -> discovery_unknown (account_mismatch, NEVER pairs under wrong account!).
    resetCase()
    mocks.apiFetch.mockRejectedValueOnce(new DOMException("Request account no longer matches session", "AbortError"))
    mockAutoPair({ known: true, tauriOpts: { strict: (cmd) => `must not call ${cmd} on pair account mismatch` } })
    await expectBoot({ outcome: "discovery_unknown", detail: "account_mismatch" })

    // 7) Outdated shell lacking daemon_local_machines -> explicit incompatible_shell (non-blocking, NOT connected).
    resetCase()
    mockTauri({ daemon_local_machines: () => { throw new Error("Command daemon_local_machines not found") } })
    await expectBoot({ outcome: "incompatible_shell", blocking: false, phase: "ready" })
  })

  it("R4 P1 #7: seals remaining fake-ready/non-local leaks (bridge-unavailable running, unverified alreadyRunning, malformed pair token, exit-before-running)", async () => {
    mockBridgeUnavailable()

    // 1) Running owned local machine with unavailable Bridge -> discovery_unknown (NEVER no_local_needed or connected!).
    mockTauri({
      daemon_local_machines: knownMachines(makeLocalRecord({ running: true, hasLaunchRecord: true })),
    })
    await expectBoot(
      { outcome: "discovery_unknown", blocking: true, detail: "bridge_unavailable" },
      { bridgeVerifyRecheckDelaysMs: [1, 1] },
    )

    // 2) startLocalDaemon returning alreadyRunning without verified Bridge -> discovery_unknown.
    resetBootCase()
    mockLocalStart({}, makeStartResult({ alreadyRunning: true, message: "already running" }), { known: true })
    await expectBoot(
      { outcome: "discovery_unknown", blocking: true },
      { bridgeVerifyRecheckDelaysMs: [1, 1] },
    )

    // 3) Malformed /api/community/machines/pair response (missing cmt_ prefix) -> retryable error (NEVER no_local_needed!).
    resetBootCase({ resetApi: true })
    mocks.apiFetch.mockResolvedValueOnce({ tokenId: "not_a_valid_token" })
    mockAutoPair({ known: true })
    await expectBoot({ outcome: "error", blocking: true })

    // 4) Re-verifying alreadyRunning rejects a Bridge returning a DIFFERENT machineId for same owner!
    resetBootCase()
    mocks.refreshLocalBridgeStatus
      .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
      .mockResolvedValueOnce({ available: true, machineId: "cm_other_same_owner", ownerUserId: "u_alice" })
    mockLocalStart({}, makeStartResult({ alreadyRunning: true, message: "already running" }), { known: true })
    await expectBoot({ outcome: "discovery_unknown", detail: "bridge_machine_mismatch" })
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
      desktop_runtime_boot_listen: makeListenResult("downloading", {
        downloadedBytes: 100,
        totalBytes: 1000,
        currentAsset: "runtime",
      }, 77),
      desktop_set_active_account: 1,
      daemon_local_machines: knownMachines(),
      daemon_auto_pair_eligibility: makeEligibility(),
      daemon_pair: () => {
        pairCalls += 1
        return new Promise((resolve) => { resolvePair = resolve })
      },
    })

    // While downloading, Account B MUST NOT reuse Account A's external bridge.
    await expectBoot({ phase: "downloading", blocking: true }, { accountId: "u_bob" })
    expect(screen.getByTestId("connection-outcome")).not.toHaveTextContent("connected")

    // Transition native boot to ready so Account B begins daemon_pair.
    await emitBootSnapshot(channels, "ready", { downloadedBytes: 1000, totalBytes: 1000 })
    await waitFor(() => expect(pairCalls).toBe(1))

    // Unrelated native boot-phase flicker mid-pair MUST NOT abort the in-flight daemon_pair or trigger a second pair.
    await act(async () => {
      channels.at(-1)?.onmessage?.(makeBootSnapshot("checking"))
      channels.at(-1)?.onmessage?.(makeBootSnapshot("ready", { downloadedBytes: 1000, totalBytes: 1000 }))
    })
    expect(pairCalls).toBe(1)

    await act(async () => {
      resolvePair?.(makePairResult("cm_bob_local01", { message: "Connected" }))
    })
    await waitForBootState({ outcome: "connected", blocking: false })
    expect(pairCalls).toBe(1)
  })

  it("does not wedge in Starting when boot phase flickers mid-startLocalDaemon and launch then fails", async () => {
    resetBootCase({ bridgeUnavailable: true })
    mocks.onlineAccount.current = true
    mocks.apiFetch.mockResolvedValue({ status: "offline" })

    let rejectStart: ((err: Error) => void) | null = null
    mockLocalStart(
      { machineId: "cm_owned01" },
      () => new Promise((_resolve, reject) => { rejectStart = reject }),
      { known: true, extra: { desktop_set_active_account: 1 } },
    )

    renderBootHarness()
    await waitFor(() => expect(rejectStart).not.toBeNull())
    expect(screen.getByTestId("phase")).toHaveTextContent("starting")

    // Unrelated boot-phase flicker runs effect cleanup while startLocalDaemon stays in-flight.
    await act(async () => {
      channels.at(-1)?.onmessage?.(makeBootSnapshot("checking"))
      channels.at(-1)?.onmessage?.(makeBootSnapshot("ready"))
    })

    // Failure after flicker MUST transition cleanly to error (NEVER wedge in Starting).
    await act(async () => { rejectStart?.(new Error("local start failed")) })
    await waitForBootState({ outcome: "error", phase: "error" })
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
    const missingCmd = (cmd: string) => () => { throw new Error(`Command ${cmd} not found`) }

    // 1) Running local machine on v0.1.114 (older daemon with ownerUserId: null AND newer daemon with ownerUserId: u_alice)
    for (const bridgeOwner of [null, "u_alice"] as const) {
      setupV114Sync()
      mockBridgeAvailable("cm_v114_run", bridgeOwner, { protocolVersion: 1 })
      mockTauri(
        {
          desktop_runtime_boot_listen: missingCmd("desktop_runtime_boot_listen"),
          daemon_local_machines: [makeLocalRecord({ machineId: "cm_v114_run", running: true, hasLaunchRecord: true })],
          daemon_auto_pair_eligibility: missingCmd("daemon_auto_pair_eligibility"),
          daemon_cleanup_deleted_local_machine: missingCmd("daemon_cleanup_deleted_local_machine"),
        },
        { includeDefaultListen: false, strict: (cmd) => `unexpected v0.1.114 command: ${cmd}` },
      )
      await expectBoot({ outcome: "incompatible_shell", blocking: false, phase: "ready" })
      expect(isDesktopLocalDaemonSupported()).toBe(true)
    }

    // 2) Stopped local machine on v0.1.114 even while desktop_runtime_boot_listen is still pending (checking race!)
    setupV114Sync()
    mocks.refreshLocalBridgeStatus.mockResolvedValue({ available: false, machineId: null })
    mockTauri(
      {
        desktop_runtime_boot_listen: () => new Promise(() => {}),
        daemon_local_machines: [makeLocalRecord({ machineId: "cm_v114_stop", running: false, hasLaunchRecord: true })],
        daemon_cleanup_deleted_local_machine: missingCmd("daemon_cleanup_deleted_local_machine"),
      },
      { includeDefaultListen: false, strict: (cmd) => `unexpected v0.1.114 command: ${cmd}` },
    )
    renderBootHarness()
    await waitFor(() => {
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("incompatible_shell")
      expect(localMachineIds()).toEqual(["cm_v114_stop"])
    })
    expect(screen.getByTestId("blocking")).toHaveTextContent("false")
    expect(screen.getByTestId("phase")).toHaveTextContent("ready")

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
        daemon_pair: makePairResult("cm_v114_rec", { message: "Started" }),
      },
      { strict: true, includeDefaultListen: false },
    )
    mocks.apiFetch.mockResolvedValue({ tokenId: "cmt_v114_reconnect_token" })

    const reconnect = renderReconnect("cm_v114_rec")
    reconnect.trigger()
    await waitFor(() => expect(reconnect.outcomes).toHaveLength(1))
    expect(reconnect.outcomes[0]).toEqual({ status: "started" })
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_pair", {
      machineKey: "cmt_v114_reconnect_token",
      machineId: "cm_v114_rec",
    })
  })

  it("P1-1: latches terminal pass-through per (accountId, retryNonce) so background nativeReady never auto-starts a manually stopped machine, and clears latch on sign-out/re-login", async () => {
    let startCalls = 0
    mockBridgeAvailable("cm_ext01", "u_alice", { installSource: "external" })
    mockLocalStart(
      { machineId: "cm_ext01" },
      () => {
        startCalls += 1
        return makeStartResult({ message: "Started" })
      },
      {
        known: true,
        extra: {
          desktop_runtime_boot_listen: makeListenResult("downloading", { downloadedBytes: 100, totalBytes: 1000 }, 5),
        },
      },
    )

    const view = await expectBoot({ outcome: "connected", blocking: false }, { accountId: "u_alice" })
    // Read-only pass-through populates localMachines cache for Reconnect without auto-starting.
    expect(localMachineIds()).toEqual(["cm_ext01"])

    // User manually stops external daemon -> native prewarm errors & "online" -> MUST NOT clear latch or auto-start!
    mockBridgeUnavailable()
    await emitBootSnapshot(channels, "error", {
      downloadedBytes: 100,
      totalBytes: 1000,
      errorMessage: "Network dropped",
      retryable: true,
    })
    goOnline()
    await emitBootSnapshot(channels, "ready", { downloadedBytes: 1000, totalBytes: 1000 })
    await new Promise((r) => setTimeout(r, 30))
    expect(startCalls).toBe(0)

    // Sign-out ("" / null) then re-login as u_alice with retryNonce = 0 -> latch MUST clear so boot runs cleanly!
    mocks.apiFetch.mockResolvedValue({ status: "offline" })
    view.rerenderBoot({ accountId: "" })
    view.rerenderBoot({ accountId: "u_alice" })
    await waitFor(() => expect(startCalls).toBe(1))
  })

  it("P1-2 & P1-4: records pair_guard_blocked in local daemon state, and re-evaluates auto-pair when hydration onlineAccount flips false -> true", async () => {
    mocks.onlineAccount.current = false
    let pairCalls = 0
    mockAutoPair({
      known: true,
      eligibility: () => {
        pairCalls += 1
        return makeEligibility({ eligible: false, pairGuardBlocked: true })
      },
    })

    const view = await expectBoot(
      { detail: "signed_out_or_non_desktop" },
      { accountId: "u_alice", onlineAccount: false },
    )
    expect(pairCalls).toBe(0)

    // Hydration settles onlineAccount = true -> re-runs and records pair_guard_blocked!
    view.rerenderBoot({ accountId: "u_alice", onlineAccount: true })
    await waitForBootState({ detail: "pair_guard_blocked" })
    expect(pairCalls).toBe(1)
    expect(getLocalDaemonStateSnapshot().autoPairGuardBlockedAccountId).toBe("u_alice")

    // Mid-session onlineAccount flip true -> false -> true stays latched (no duplicate eligibility call).
    view.rerenderBoot({ accountId: "u_alice", onlineAccount: false })
    view.rerenderBoot({ accountId: "u_alice", onlineAccount: true })
    await new Promise((r) => setTimeout(r, 30))
    expect(pairCalls).toBe(1)
  })

  it("P1-6: preserves creds on 401, prefers healthy sibling over busy machine, and re-discovers cleanly on cleanup rotated / sibling handoff", async () => {
    // 1) HTTP 401 from primary check MUST NOT invoke cleanupDeletedLocalMachine -> starts local machine instead.
    let cleanupCalls = 0
    mocks.apiFetch.mockRejectedValueOnce(new ApiError("Unauthorized", 401))
    mockTauri({
      daemon_local_machines: knownMachines(
        makeLocalRecord({ machineId: "cm_busy_first", running: false, busy: true, hasLaunchRecord: true }),
        makeLocalRecord({ machineId: "cm_healthy_sibling", running: false, busy: false, hasLaunchRecord: true }),
      ),
      daemon_cleanup_deleted_local_machine: () => {
        cleanupCalls += 1
        return { outcome: "cleaned" }
      },
      daemon_start_local: makeStartResult({ message: "Started" }),
    })

    await expectBoot({ outcome: "connected", detail: "cm_healthy_sibling" })
    expect(cleanupCalls).toBe(0)
    expect(mocks.tauriInvoke).toHaveBeenCalledWith(
      "daemon_start_local",
      expect.objectContaining({ machineId: "cm_healthy_sibling" }),
    )

    // 2) Deleted machine returning `rotated` whose cred is gone on re-discovery falls through cleanly to auto-pair (NOT auth_rejected).
    resetBootCase({ resetApi: true })
    let discoverCount = 0
    mocks.apiFetch
      .mockRejectedValueOnce(makeNotFoundError())
      .mockResolvedValueOnce({ tokenId: "cmt_after_rotated_01" })
    mockAutoPair({
      machines: () => {
        discoverCount += 1
        return discoverCount === 1
          ? knownMachines(makeLocalRecord({ machineId: "cm_deleted_rot" }))
          : knownMachines()
      },
      pair: makePairResult("cm_new_paired01", { message: "Paired" }),
      extra: { daemon_cleanup_deleted_local_machine: { outcome: "rotated" } },
    })

    await expectBoot({ outcome: "connected", detail: "cm_new_paired01" })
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

      await expectBoot({ phase: "error" })
      mocks.reportClientError.mockClear()
      clickRetry()

      await waitFor(() =>
        expect(mocks.reportClientError).toHaveBeenCalledWith(
          "Desktop runtime boot retry (ipc_timeout)",
          bootTelemetryMatcher({
            kind: "ui_retry",
            code: "ui_retry",
            state: expect.objectContaining({ shellVersion: "0.1.116", ipcFailureReason: "ipc_timeout" }),
          }),
        ),
      )
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("desktop_runtime_boot_retry")
      await waitFor(() =>
        expect(fetchSpy).toHaveBeenCalledWith(
          expect.stringContaining("/version.json"),
          expect.objectContaining({ cache: "no-store" }),
        ),
      )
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

  it("emits 0-PII telemetry with distinct internal codes across all 7 previously silent generic boot error sites while keeping UI copy unchanged", async () => {
    const scenarios: Array<[string, () => void]> = [
      ["account_sync_failed", () => {
        mocks.syncedAccount.current = null
        mocks.syncDesktopActiveAccount.mockRejectedValue(new Error("sync failed"))
        mockTauri({})
      }],
      ["machine_busy", () => mockTauri({ daemon_local_machines: [makeLocalRecord({ busy: true })] })],
      ["account_sync_mismatch", () => {
        mocks.syncedAccount.current = { userId: "u_other", authGeneration: 1 }
        mockTauri({ daemon_local_machines: [makeLocalRecord()] })
      }],
      ["start_busy", () => {
        mocks.onlineAccount.current = false
        mockLocalStart({}, { success: false, busy: true })
      }],
      ["start_failed", () => {
        mocks.onlineAccount.current = false
        mockLocalStart({}, { success: false, busy: false, alreadyRunning: false })
      }],
      ["pair_in_progress", () => {
        mocks.onlineAccount.current = true
        mockAutoPair({ eligibility: { pairInProgress: true } })
      }],
      ["unexpected_boot_error", () => {
        mocks.syncDesktopActiveAccount.mockResolvedValue(undefined)
        mocks.refreshLocalBridgeStatus.mockImplementationOnce(() => { throw new Error("boom /Users/alice") })
        mockTauri({})
      }],
    ]

    for (const [expectedCode, setup] of scenarios) {
      resetBootCase({ clearReports: true })
      mocks.refreshLocalBridgeStatus.mockResolvedValue({ available: false })
      mocks.syncDesktopActiveAccount.mockResolvedValue(true)
      mocks.syncedAccount.current = { userId: "u_alice", authGeneration: 1 }
      setup()

      await expectBoot({
        phase: "error",
        error: "Check your connection and try again.",
        detail: `"reason":"${expectedCode}"`,
      }, { busyRecheckDelayMs: 1 })
      expect(mocks.reportClientError).toHaveBeenCalledWith(
        expect.not.stringContaining("/Users/"),
        bootTelemetryMatcher({ kind: "native_boot_failed", code: expectedCode }),
      )
    }
  })

  it("returns plain automatic-setup fallback copy when reconnect capability is unavailable", async () => {
    mockTauri(
      {
        daemon_local_machines: [makeLocalRecord({ machineId: "cm_fallback_copy" })],
        daemon_runtime_capability: { available: false, reason: null, nodeVersion: null },
      },
      { strict: true, includeDefaultListen: false },
    )

    const reconnect = renderReconnect("cm_fallback_copy")
    reconnect.trigger()
    await waitFor(() => expect(reconnect.outcomes).toHaveLength(1))
    expect(reconnect.outcomes[0]).toEqual({
      status: "fallback",
      reason: "Automatic setup isn't available on this computer. Try restarting Alook or reconnect manually.",
    })
  })

  it("allowlists all busyReason values including granular pid_* sub-reasons in normalizeLocalMachine and detects busyReason changes in localMachinesEqual", async () => {
    const normRecord = (busyReason?: string) => ({
      ...makeLocalRecord({ machineId: "cm_norm00001", busy: true }),
      ...(busyReason !== undefined ? { busyReason } : {}),
    })
    const listener = vi.fn()
    const unsubscribe = subscribeLocalDaemonState(listener)
    try {
      for (const reason of BUSY_REASONS) {
        const expected = { status: "known", machines: [normRecord(reason)] }
        mocks.tauriInvoke.mockResolvedValueOnce(expected)
        const res = await discoverLocalDaemonMachines()
        expect(res).toEqual(expected)
        expect(normalizeDesktopBootProbeReason(reason)).toBe(reason)
      }
      // Each distinct busyReason change notified subscribers.
      expect(listener).toHaveBeenCalledTimes(BUSY_REASONS.length)

      // Repeating identical busyReason must NOT notify subscribers.
      const lastReason = BUSY_REASONS[BUSY_REASONS.length - 1]!
      mocks.tauriInvoke.mockResolvedValueOnce({ status: "known", machines: [normRecord(lastReason)] })
      await discoverLocalDaemonMachines()
      expect(listener).toHaveBeenCalledTimes(BUSY_REASONS.length)

      // Unrecognized / PII-like busyReason is stripped (0-PII) and triggers equality change.
      mocks.tauriInvoke.mockResolvedValueOnce({
        status: "known",
        machines: [normRecord("/Users/alice/private.lock")],
      })
      const stripped = await discoverLocalDaemonMachines()
      expect(stripped).toEqual({ status: "known", machines: [normRecord()] })
      expect(getLocalDaemonStateSnapshot().localMachines[0]?.busyReason).toBeUndefined()
      expect(listener).toHaveBeenCalledTimes(BUSY_REASONS.length + 1)
    } finally {
      unsubscribe()
    }
  })

  it("avoids machine_busy wedging on pid_access_denied when Bridge /v1/health proves ownership", async () => {
    mocks.refreshLocalBridgeStatus.mockResolvedValue({
      available: true,
      machineId: "cm_local00001",
      ownerUserId: "u_alice",
      installSource: "managed",
    })
    mockTauri(
      { daemon_local_machines: [makeLocalRecord({ busy: true, busyReason: "pid_access_denied" })] },
      { strict: (cmd) => `should not spawn daemon when Bridge already proves ownership: ${cmd}` },
    )
    await expectBoot(
      { blocking: false, phase: "ready", outcome: "connected", detail: "cm_local00001" },
      { busyRecheckDelayMs: 5 },
    )
    expect(mocks.reportClientError).not.toHaveBeenCalledWith(expect.anything(), MACHINE_BUSY_MATCHER)
  })

  it("starts local daemon cleanly after recycled pid_access_denied clears while staying fail-closed when unresolved", async () => {
    // 1) Transient pid_access_denied clears on recheck -> starts daemon cleanly with 0 machine_busy errors.
    mocks.onlineAccount.current = false
    let calls = 0
    mockTauri(
      {
        daemon_local_machines: () =>
          (calls += 1) === 1
            ? [makeLocalRecord({ busy: true, busyReason: "pid_access_denied" })]
            : [makeLocalRecord({ busy: false })],
        daemon_start_local: makeStartResult({ message: "connected" }),
      },
      { strict: true },
    )
    await expectBoot(
      { blocking: false, phase: "ready", outcome: "connected", detail: "cm_local00001" },
      { onlineAccount: false, busyRecheckDelayMs: 5 },
    )
    expect(calls).toBe(2)
    expect(mocks.tauriInvoke).toHaveBeenCalledWith(
      "daemon_start_local",
      expect.objectContaining({ machineId: "cm_local00001" }),
    )
    expect(mocks.reportClientError).not.toHaveBeenCalledWith(expect.anything(), MACHINE_BUSY_MATCHER)

    // 2) Persistent pid_access_denied with no bridge (e.g. elevated node.exe) stays fail-closed without spawning.
    resetBootCase({ resetApi: true, resetTauri: true, clearReports: true, bridgeUnavailable: true })
    mocks.onlineAccount.current = false
    mockTauri(
      { daemon_local_machines: [makeLocalRecord({ busy: true, busyReason: "pid_access_denied" })] },
      { strict: (cmd) => `must not spawn duplicate daemon on unresolved pid_access_denied: ${cmd}` },
    )
    await expectBoot(
      { blocking: true, phase: "error", outcome: "error" },
      { onlineAccount: false, busyRecheckDelayMs: 5 },
    )
    expect(mocks.reportClientError).toHaveBeenCalledWith(
      "Desktop local daemon busy (machine_busy:pid_access_denied)",
      expect.objectContaining({
        kind: "native_boot_failed",
        code: "machine_busy",
        state: expect.objectContaining({ probeReason: "pid_access_denied", recoveryAttempt: 2 }),
      }),
    )
  })

  it("silently auto-rechecks transient owned.busy and recovers via Bridge v1 or cleared startLocalDaemon", async () => {
    // 1) Busy on initial check -> Bridge becomes verified (external) on recheck #1 -> connected with 0 machine_busy errors.
    let bridgeChecks = 0
    mocks.refreshLocalBridgeStatus.mockImplementation(async () =>
      (bridgeChecks += 1) === 1
        ? { ...UNAVAILABLE_BRIDGE }
        : { available: true, machineId: "cm_local00001", ownerUserId: "u_alice", installSource: "external" },
    )
    mockTauri(
      { daemon_local_machines: [makeLocalRecord({ busy: true, busyReason: "launch_lock" })] },
      { strict: (cmd) => `should not spawn daemon on bridge recovery: ${cmd}` },
    )

    await expectBoot(
      { blocking: false, phase: "ready", outcome: "connected", detail: "cm_local00001" },
      { busyRecheckDelayMs: 5 },
    )
    expect(bridgeChecks).toBe(2)
    expect(mocks.reportClientError).toHaveBeenCalledWith(
      "Desktop reused running external daemon bridge",
      expect.objectContaining({ kind: "external_bridge_reused", code: "external_bridge_reused" }),
    )
    expect(mocks.reportClientError).not.toHaveBeenCalledWith(expect.anything(), MACHINE_BUSY_MATCHER)

    // 2) Busy on initial check + recheck #1 -> cleared on recheck #2 -> calls daemon_start_local and connects.
    resetBootCase({ resetApi: true, resetTauri: true, clearReports: true, bridgeUnavailable: true })
    mocks.onlineAccount.current = false
    let discoveryCalls = 0
    mockTauri(
      {
        daemon_local_machines: () => {
          discoveryCalls += 1
          return discoveryCalls <= 2
            ? [makeLocalRecord({ busy: true, busyReason: "coarse_lock" })]
            : [makeLocalRecord({ busy: false })]
        },
        daemon_start_local: makeStartResult({ message: "connected" }),
      },
      { strict: true },
    )

    await expectBoot(
      { blocking: false, phase: "ready", outcome: "connected", detail: "cm_local00001" },
      { onlineAccount: false, busyRecheckDelayMs: 5 },
    )
    expect(discoveryCalls).toBe(3)
    expect(mocks.tauriInvoke).toHaveBeenCalledWith(
      "daemon_start_local",
      expect.objectContaining({ machineId: "cm_local00001" }),
    )
    expect(mocks.reportClientError).not.toHaveBeenCalledWith(expect.anything(), MACHINE_BUSY_MATCHER)

    // 3) Busy on initial check -> owned machine disappears on recheck #1 -> breaks out to auto-pair cleanly.
    resetBootCase({ resetApi: true, resetTauri: true, clearReports: true, bridgeUnavailable: true })
    mocks.onlineAccount.current = true
    let goneDiscoveryCalls = 0
    mocks.apiFetch.mockResolvedValueOnce(pairTokenResponse("b"))
    mockAutoPair({
      machines: () =>
        (goneDiscoveryCalls += 1) === 1
          ? [makeLocalRecord({ busy: true, busyReason: "replace_lock" })]
          : [],
      pair: makePairResult("cm_repaired01", { message: "paired" }),
      tauriOpts: { strict: true },
    })
    await expectBoot(
      { blocking: false, phase: "ready", outcome: "connected", detail: "cm_repaired01" },
      { onlineAccount: true, busyRecheckDelayMs: 5 },
    )
    expect(mocks.reportClientError).not.toHaveBeenCalledWith(expect.anything(), MACHINE_BUSY_MATCHER)
  })

  it("enforces default 2x 1500ms (3000ms cap) busy recheck and emits N-1-safe telemetry with final busyReason across all 5 reasons", async () => {
    // 1) Real default 1500ms x 2 = 3000ms timing with fake timers + changing reason -> reports final reason.
    await withFakeTimers(async () => {
      mockBridgeUnavailable()
      let calls = 0
      mockTauri({
        daemon_local_machines: () => {
          calls += 1
          return [makeLocalRecord({ busy: true, busyReason: calls === 1 ? "launch_lock" : "pid_unknown" })]
        },
      })

      renderBootHarness()
      await flushMicrotasks()
      expect(calls).toBe(1)
      expect(screen.getByTestId("phase")).toHaveTextContent("checking")
      expect(mocks.reportClientError).not.toHaveBeenCalled()

      await advanceTimers(1_499)
      expect(calls).toBe(1)
      expect(mocks.reportClientError).not.toHaveBeenCalled()

      await advanceTimers(1)
      expect(calls).toBe(2)
      expect(screen.getByTestId("phase")).toHaveTextContent("checking")
      expect(mocks.reportClientError).not.toHaveBeenCalled()

      await advanceTimers(1_499)
      expect(calls).toBe(2)
      expect(mocks.reportClientError).not.toHaveBeenCalled()

      await advanceTimers(1)
      expect(calls).toBe(3)
      expect(screen.getByTestId("phase")).toHaveTextContent("error")
      expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent('"reason":"machine_busy"')
      expect(mocks.reportClientError).toHaveBeenCalledTimes(1)
      const [reportedMessage, reportedOptions] = mocks.reportClientError.mock.calls[0] as [
        string,
        { kind: "native_boot_failed"; code: string; boundary: string; state?: Record<string, unknown> },
      ]
      const expectedState = { probeReason: "pid_unknown", recoveryAttempt: 2, elapsedMs: 3_000 }
      expect(reportedMessage).toBe("Desktop local daemon busy (machine_busy:pid_unknown)")
      expect(reportedOptions).toMatchObject({
        kind: "native_boot_failed",
        code: "machine_busy",
        boundary: "desktop_runtime_boot",
        noStack: true,
        breadcrumbs: [],
        state: expectedState,
      })
      const normalized = normalizeClientErrorEvent({
        platform: "desktop_macos",
        kind: reportedOptions.kind,
        boundary: reportedOptions.boundary,
        code: reportedOptions.code,
        message: reportedMessage,
        state: reportedOptions.state,
      })
      expect(normalized.state).toEqual(expectedState)
    })

    // 2) All 5 busyReason values + omitted busyReason (legacy shell).
    for (const reason of [...BUSY_REASONS, undefined]) {
      resetBootCase({ resetTauri: true, clearReports: true, bridgeUnavailable: true })
      mockTauri({
        daemon_local_machines: [makeLocalRecord({ busy: true, ...(reason ? { busyReason: reason } : {}) })],
      })
      await expectBoot(
        { blocking: true, phase: "error", detail: '"reason":"machine_busy"' },
        { busyRecheckDelayMs: 1 },
      )
      const expectedMessage = reason
        ? `Desktop local daemon busy (machine_busy:${reason})`
        : "Desktop local daemon busy (machine_busy)"
      const [msg, opts] = mocks.reportClientError.mock.calls[0] as [
        string,
        { state?: { probeReason?: string; recoveryAttempt?: number; elapsedMs?: number } },
      ]
      expect(msg).toBe(expectedMessage)
      expect(opts.state?.recoveryAttempt).toBe(2)
      expect(typeof opts.state?.elapsedMs).toBe("number")
      expect(opts.state?.elapsedMs).toBeGreaterThanOrEqual(0)
      expect(opts.state?.probeReason).toBe(reason)
    }
  })

  it("cancels pending busy rechecks on unmount and account change with zero post-cancel calls or commits", async () => {
    await withFakeTimers(async () => {
      // 1) Unmount mid-delay clears timer with zero post-cancel calls/reports.
      mockBridgeUnavailable()
      let discoveryCalls = 0
      mockTauri({
        daemon_local_machines: () => {
          discoveryCalls += 1
          return [makeLocalRecord({ busy: true, busyReason: "launch_lock" })]
        },
      })

      const unmountView = renderBootHarness()
      await flushMicrotasks()
      expect(discoveryCalls).toBe(1)
      const bridgeCallsBeforeUnmount = mocks.refreshLocalBridgeStatus.mock.calls.length
      unmountView.unmount()

      await advanceTimers(10_000)
      expect(discoveryCalls).toBe(1)
      expect(mocks.refreshLocalBridgeStatus.mock.calls.length).toBe(bridgeCallsBeforeUnmount)
      expect(mocks.reportClientError).not.toHaveBeenCalled()

      // 2) Account switch mid-delay aborts previous account's recheck cleanly and boots new account.
      resetBootCase({ resetTauri: true, clearReports: true })
      let switchDiscoveryCalls = 0
      mocks.refreshLocalBridgeStatus.mockImplementation(async () =>
        mocks.syncedAccount.current?.userId === "u_bob"
          ? { available: true, machineId: "cm_bob000001", ownerUserId: "u_bob" }
          : { ...UNAVAILABLE_BRIDGE },
      )
      mockTauri({
        daemon_local_machines: () => {
          switchDiscoveryCalls += 1
          return [
            makeLocalRecord({ machineId: "cm_alice0001", busy: true, busyReason: "launch_lock" }),
            makeLocalRecord({ machineId: "cm_bob000001", ownerUserId: "u_bob", running: true }),
          ]
        },
      })

      const switchView = renderBootHarness({ accountId: "u_alice" })
      await flushMicrotasks()
      expect(switchDiscoveryCalls).toBe(1)
      expect(screen.getByTestId("phase")).toHaveTextContent("checking")

      switchView.rerenderBoot({ accountId: "u_bob" })
      await flushMicrotasks()
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("connected")
      expect(screen.getByTestId("connection-outcome-detail")).toHaveTextContent("cm_bob000001")
      const callsAfterBobConnected = switchDiscoveryCalls

      await advanceTimers(10_000)
      expect(switchDiscoveryCalls).toBe(callsAfterBobConnected)
      expect(screen.getByTestId("connection-outcome")).toHaveTextContent("connected")
      expect(mocks.reportClientError).not.toHaveBeenCalled()
    })
  })

  it("validates every allowlisted probeReason and stallStage via parseApiClientErrorBatch with zero 400s", () => {
    const canonicalReasons = new Set(Object.values(DESKTOP_BOOT_PROBE_REASON_MAP))
    for (const [raw, canonical] of Object.entries(DESKTOP_BOOT_PROBE_REASON_MAP)) {
      expect(normalizeDesktopBootProbeReason(raw)).toBe(canonical)
      expect(canonical).toMatch(/^[a-z0-9_]{1,24}$/)
    }

    // Exact harmonized >24-char aliases and untrusted/PII closed fallback.
    expect(normalizeDesktopBootProbeReason("daemons_dir_entry_read_failed")).toBe("daemons_dir_entry_fail")
    expect(normalizeDesktopBootProbeReason("malformed_discovery_response")).toBe("malformed_discovery")
    expect(normalizeDesktopBootProbeReason("missing_paired_machine_id")).toBe("missing_paired_machine")
    expect(normalizeDesktopBootProbeReason("corrupt_boot_snapshot")).toBe("corrupt_boot_snapshot")
    for (const untrusted of [
      "",
      "   ",
      null,
      undefined,
      "future_unmapped_very_long_discovery_reason_string",
      "/Users/alice/secret token=cmt_123456",
      "__proto__",
      "constructor",
    ]) {
      expect(normalizeDesktopBootProbeReason(untrusted)).toBe(DESKTOP_BOOT_PROBE_REASON_FALLBACK)
      expect(DESKTOP_BOOT_PROBE_REASON_FALLBACK).toBe("unknown_reason")
    }

    for (const probeReason of canonicalReasons) {
      for (const kind of ["native_boot_failed", "ui_retry"] as const) {
        const parsed = parseApiClientErrorBatch({
          events: [
            {
              platform: "desktop_macos",
              kind,
              appVersion: "0.1.120",
              webBuildId: "build-1",
              schemaVersion: 4,
              surface: "/c",
              boundary: "desktop_runtime_boot",
              code: kind === "ui_retry" ? "ui_retry" : "discovery_unknown",
              message: `Desktop boot (${probeReason})`,
              stack: [],
              breadcrumbs: [],
              state: {
                probeReason,
                stallStage: "local_discovery",
                online: true,
              },
            },
          ],
        })
        expect(parsed.ok, `${kind}:${probeReason}`).toBe(true)
        if (parsed.ok) {
          expect(parsed.events[0]?.state?.probeReason).toBe(probeReason)
          const wae = toClientErrorWaeDataPoint(parsed.events[0]!)
          expect(wae.blobs).toHaveLength(20)
          expect(wae.blobs.slice(13, 19)).toEqual(["", "", "", "", "", ""])
          expect(wae.blobs[19]).toBe(`local_discovery:${probeReason}`)
          expect(wae.doubles).toHaveLength(2)
        }
      }
    }

    for (const stallStage of DESKTOP_BOOT_STALL_STAGES) {
      const parsed = parseApiClientErrorBatch({
        events: [
          {
            platform: "desktop_windows",
            kind: "ui_retry",
            appVersion: "0.1.120",
            webBuildId: "build-1",
            schemaVersion: 4,
            surface: "/c",
            boundary: "desktop_runtime_boot",
            code: "ui_retry",
            message: "Desktop runtime boot retry",
            stack: [],
            breadcrumbs: [],
            state: {
              probeReason: "offline",
              stallStage,
              online: false,
            },
          },
        ],
      })
      expect(parsed.ok, stallStage).toBe(true)
      if (parsed.ok) {
        expect(parsed.events[0]?.state?.stallStage).toBe(stallStage)
      }
    }

    expect(
      buildDesktopBootRetryTelemetryState({
        nativeIsError: false,
        ipcFailureReason: null,
        nativeBlocking: null,
        localBlocking: null,
      }),
    ).toBeUndefined()
    expect(formatDesktopBootRetryMessage(undefined)).toBe("Desktop runtime boot retry")
    expect(formatDesktopBootRetryMessage({})).toBe("Desktop runtime boot retry")
    expect(
      formatDesktopBootRetryMessage({ probeReason: "bridge_unavailable", ipcFailureReason: "ipc_timeout" }),
    ).toBe("Desktop runtime boot retry (bridge_unavailable)")
    expect(formatDesktopBootRetryMessage({ ipcFailureReason: "ipc_timeout" })).toBe(
      "Desktop runtime boot retry (ipc_timeout)",
    )
  })

  it("emits 0-PII native_boot_failed telemetry across all 12 discovery_unknown branches with closed probeReason", async () => {
    const branches: Array<{
      label: string
      expectedProbeReason: string
      expectedStallStage: string
      setup: () => void
      bootOpts?: {
        localStepTimeoutMs?: number
        busyRecheckDelayMs?: number
        bridgeVerifyRecheckDelaysMs?: readonly number[]
      }
    }> = [
      {
        label: "1) initial discovery unknown (>24-char Rust daemons_dir_entry_read_failed)",
        expectedProbeReason: "daemons_dir_entry_fail",
        expectedStallStage: "local_discovery",
        setup: () => mockTauri({
          daemon_local_machines: { status: "unknown", reason: "daemons_dir_entry_read_failed" },
        }),
      },
      {
        label: "1b) initial discovery malformed response (>24-char malformed_discovery_response)",
        expectedProbeReason: "malformed_discovery",
        expectedStallStage: "local_discovery",
        setup: () => mockTauri({ daemon_local_machines: { unexpected: true } }),
      },
      {
        label: "1c) initial discovery untrusted/PII raw reason -> unknown_reason",
        expectedProbeReason: "unknown_reason",
        expectedStallStage: "local_discovery",
        setup: () => mockTauri({
          daemon_local_machines: { status: "unknown", reason: "/Users/alice/secret token=cmt_999" },
        }),
      },
      {
        label: "2) running owned machine without verified Bridge",
        expectedProbeReason: "bridge_unavailable",
        expectedStallStage: "bridge_verify",
        bootOpts: { bridgeVerifyRecheckDelaysMs: [1, 1] },
        setup: () => mockTauri({ daemon_local_machines: [makeLocalRecord({ running: true })] }),
      },
      {
        label: "3) busy recheck rediscovery unknown",
        expectedProbeReason: "daemons_dir_unreadable",
        expectedStallStage: "busy_recheck",
        bootOpts: { busyRecheckDelayMs: 1 },
        setup: () => {
          let calls = 0
          mockTauri({
            daemon_local_machines: () =>
              (calls += 1) === 1
                ? [makeLocalRecord({ busy: true, busyReason: "launch_lock" })]
                : { status: "unknown", reason: "daemons_dir_unreadable" },
          })
        },
      },
      {
        label: "4) primary delete verify timeout",
        expectedProbeReason: "primary_verify_timeout",
        expectedStallStage: "primary_verify",
        bootOpts: { localStepTimeoutMs: 20 },
        setup: () => {
          mocks.onlineAccount.current = true
          mocks.apiFetch.mockImplementation(() => new Promise(() => {}))
          mockTauri({ daemon_local_machines: [makeLocalRecord()] })
        },
      },
      {
        label: "5) primary delete verify aborted",
        expectedProbeReason: "primary_verify_aborted",
        expectedStallStage: "primary_verify",
        setup: () => {
          mocks.onlineAccount.current = true
          mocks.apiFetch.mockRejectedValueOnce(new DOMException("aborted", "AbortError"))
          mockTauri({ daemon_local_machines: [makeLocalRecord()] })
        },
      },
      {
        label: "6) cleanup rotated rediscovery unknown",
        expectedProbeReason: "data_dir_unavailable",
        expectedStallStage: "deleted_cleanup",
        setup: () => {
          mocks.onlineAccount.current = true
          mocks.apiFetch.mockRejectedValueOnce(
            new CommunityApiError({ code: "not_found", message: "Machine not found", retryable: false }, 404),
          )
          let calls = 0
          mockTauri({
            daemon_local_machines: () =>
              (calls += 1) === 1
                ? [makeLocalRecord()]
                : { status: "unknown", reason: "data_dir_unavailable" },
            daemon_cleanup_deleted_local_machine: { outcome: "rotated" },
          })
        },
      },
      {
        label: "7) cleanup rotated with owned machine still present",
        expectedProbeReason: "cleanup_rotated",
        expectedStallStage: "deleted_cleanup",
        setup: () => {
          mocks.onlineAccount.current = true
          mocks.apiFetch.mockRejectedValueOnce(
            new CommunityApiError({ code: "not_found", message: "Machine not found", retryable: false }, 404),
          )
          mockTauri({
            daemon_local_machines: [makeLocalRecord()],
            daemon_cleanup_deleted_local_machine: { outcome: "rotated" },
          })
        },
      },
      {
        label: "8) cleanup rotated on sibling pass",
        expectedProbeReason: "cleanup_rotated",
        expectedStallStage: "deleted_cleanup",
        setup: () => {
          mocks.onlineAccount.current = true
          mocks.apiFetch
            .mockRejectedValueOnce(
              new CommunityApiError({ code: "not_found", message: "Machine not found", retryable: false }, 404),
            )
            .mockRejectedValueOnce(
              new CommunityApiError({ code: "not_found", message: "Machine not found", retryable: false }, 404),
            )
          let cleanupCalls = 0
          mockTauri({
            daemon_local_machines: [
              makeLocalRecord({ machineId: "cm_first0001" }),
              makeLocalRecord({ machineId: "cm_second001" }),
            ],
            daemon_cleanup_deleted_local_machine: () =>
              (cleanupCalls += 1) === 1 ? { outcome: "cleaned" } : { outcome: "rotated" },
          })
        },
      },
      {
        label: "9) cleanup non-cleaned outcome (partial_fail)",
        expectedProbeReason: "cleanup_partial_fail",
        expectedStallStage: "deleted_cleanup",
        setup: () => {
          mocks.onlineAccount.current = true
          mocks.apiFetch.mockRejectedValueOnce(
            new CommunityApiError({ code: "not_found", message: "Machine not found", retryable: false }, 404),
          )
          mockTauri({
            daemon_local_machines: [makeLocalRecord()],
            daemon_cleanup_deleted_local_machine: { outcome: "partial_fail" },
          })
        },
      },
      {
        label: "9b) cleanup non-cleaned outcome (unknown_liveness)",
        expectedProbeReason: "unknown_liveness",
        expectedStallStage: "deleted_cleanup",
        setup: () => {
          mocks.onlineAccount.current = true
          mocks.apiFetch.mockRejectedValueOnce(
            new CommunityApiError({ code: "not_found", message: "Machine not found", retryable: false }, 404),
          )
          mockTauri({
            daemon_local_machines: [makeLocalRecord()],
            daemon_cleanup_deleted_local_machine: { outcome: "unknown_liveness" },
          })
        },
      },
      {
        label: "10) startLocalDaemon alreadyRunning without verified Bridge",
        expectedProbeReason: "bridge_unavailable",
        expectedStallStage: "start_local",
        bootOpts: { bridgeVerifyRecheckDelaysMs: [1, 1] },
        setup: () => {
          mocks.onlineAccount.current = false
          mockLocalStart({}, { status: "already_running", success: true, alreadyRunning: true, busy: false })
        },
      },
      {
        label: "11) auto-pair paired without machineId (>24-char missing_paired_machine_id)",
        expectedProbeReason: "missing_paired_machine",
        expectedStallStage: "auto_pair",
        setup: () => {
          mocks.onlineAccount.current = true
          mocks.apiFetch.mockResolvedValueOnce(pairTokenResponse("m"))
          mockAutoPair({
            machines: [],
            pair: { status: "started", success: true, busy: false, machineId: null, message: "Paired" },
          })
        },
      },
      {
        label: "12) auto-pair discovery_unknown (eligibility_unavailable)",
        expectedProbeReason: "eligibility_unavailable",
        expectedStallStage: "auto_pair",
        setup: () => {
          mocks.onlineAccount.current = true
          mockAutoPair({
            machines: [],
            eligibility: () => {
              throw new Error("eligibility failed")
            },
          })
        },
      },
    ]

    for (const branch of branches) {
      resetBootCase({ resetApi: true, resetTauri: true, clearReports: true, bridgeUnavailable: true })
      setOnline(true)
      mocks.syncDesktopActiveAccount.mockResolvedValue(undefined)
      mocks.syncedAccount.current = { userId: "u_alice", authGeneration: 7 }
      branch.setup()

      await expectBoot({ outcome: "discovery_unknown", blocking: true, phase: "error" }, branch.bootOpts)

      const matchingCalls = mocks.reportClientError.mock.calls.filter(([, opts]) => {
        const o = opts as { kind?: string; code?: string } | undefined
        return o?.kind === "native_boot_failed" && o?.code === "discovery_unknown"
      })
      expect(matchingCalls, branch.label).toHaveLength(1)
      const [msg, opts] = matchingCalls[0] as [
        string,
        {
          kind: "native_boot_failed"
          code: string
          boundary: string
          force?: boolean
          noStack?: boolean
          breadcrumbs?: string[]
          state?: { probeReason?: string; stallStage?: string }
        },
      ]
      expect(msg, branch.label).toBe(`Desktop local discovery unknown (${branch.expectedProbeReason})`)
      expect(msg, branch.label).not.toContain("/Users/")
      expect(msg, branch.label).not.toContain("cmt_999")
      expect(opts.force, branch.label).toBeUndefined()
      expect(opts, branch.label).toMatchObject({
        kind: "native_boot_failed",
        code: "discovery_unknown",
        boundary: "desktop_runtime_boot",
        noStack: true,
        breadcrumbs: [],
        state: {
          probeReason: branch.expectedProbeReason,
          stallStage: branch.expectedStallStage,
        },
      })
    }
  })

  it("separates entry-time probeReason from click-time online via real collector.ts and resets across retries", async () => {
    await withRealCollectorBeacon(async ({
      sendBeaconSpy,
      resetCollectorCase,
      waitForBatchCount,
      assertAllBatchesValid,
    }) => {
      // 1) Local offline entry -> 0 native_boot_failed; come back online -> click Retry ->
      // ui_retry records entry-time probeReason="offline" + click-time online=true.
      resetCollectorCase()
      setOnline(false)
      mockTauri({
        daemon_local_machines: { status: "unknown", reason: "daemons_dir_unreadable" },
      })
      await expectBoot({ blocking: true, phase: "error", offline: true })
      expect(sendBeaconSpy).not.toHaveBeenCalled()

      setOnline(true)
      clickRetry()
      const events1 = await waitForBatchCount(1)
      expect(events1[0]).toMatchObject({
        kind: "ui_retry",
        code: "ui_retry",
        boundary: "desktop_runtime_boot",
        state: expect.objectContaining({
          probeReason: "offline",
          stallStage: "local_discovery",
          online: true,
          shellVersion: "0.1.120",
        }),
      })
      expect((events1[0]?.state as Record<string, unknown>)?.ipcFailureReason).toBeUndefined()
      assertAllBatchesValid()

      // 2) Local offline entry retried while STILL offline -> probeReason="offline", online=false.
      resetCollectorCase()
      setOnline(false)
      mockTauri({ daemon_local_machines: [] })
      await expectBoot({ blocking: true, phase: "error", offline: true })
      expect(sendBeaconSpy).not.toHaveBeenCalled()

      clickRetry()
      const events2 = await waitForBatchCount(1)
      expect(events2[0]).toMatchObject({
        kind: "ui_retry",
        code: "ui_retry",
        state: expect.objectContaining({
          probeReason: "offline",
          stallStage: "local_boot",
          online: false,
        }),
      })
      assertAllBatchesValid()

      // 3) Native Rust phase="error" entered offline -> 0 Web native_boot_failed; flip online ->
      // ui_retry records probeReason="offline", stallStage="native_boot", online=true.
      resetCollectorCase()
      setOnline(false)
      mockTauri({
        desktop_runtime_boot_listen: {
          registrationId: 71,
          snapshot: makeBootSnapshot("error", { retryable: true }),
        },
        desktop_runtime_boot_retry: makeBootSnapshot("ready"),
        daemon_local_machines: [],
      })
      await expectBoot({ blocking: true, phase: "error", offline: true })
      expect(sendBeaconSpy).not.toHaveBeenCalled()

      setOnline(true)
      clickRetry()
      const events3 = await waitForBatchCount(1)
      expect(events3[0]).toMatchObject({
        kind: "ui_retry",
        code: "ui_retry",
        state: expect.objectContaining({
          probeReason: "offline",
          stallStage: "native_boot",
          online: true,
        }),
      })
      assertAllBatchesValid()

      // 4) Non-offline discovery_unknown entered online -> emits native_boot_failed; go offline ->
      // ui_retry preserves entry-time probeReason & stallStage with click-time online=false.
      resetCollectorCase()
      setOnline(true)
      mockTauri({
        daemon_local_machines: { status: "unknown", reason: "daemons_dir_entry_read_failed" },
      })
      await expectBoot({ blocking: true, phase: "error", outcome: "discovery_unknown" })
      const entryEvents4 = await waitForBatchCount(1)
      expect(entryEvents4[0]).toMatchObject({
        kind: "native_boot_failed",
        code: "discovery_unknown",
        state: expect.objectContaining({
          probeReason: "daemons_dir_entry_fail",
          stallStage: "local_discovery",
          online: true,
        }),
      })

      setOnline(false)
      clickRetry()
      const allEvents4 = await waitForBatchCount(2)
      expect(allEvents4[1]).toMatchObject({
        kind: "ui_retry",
        code: "ui_retry",
        state: expect.objectContaining({
          probeReason: "daemons_dir_entry_fail",
          stallStage: "local_discovery",
          online: false,
        }),
      })
      assertAllBatchesValid()

      // 5) Offline local-only bridge_unavailable: silent on entry, keeps bridge_unavailable on ui_retry.
      resetCollectorCase()
      setOnline(false)
      mockTauri({ daemon_local_machines: [makeLocalRecord({ running: true })] })
      await expectBoot(
        { blocking: true, phase: "error", outcome: "discovery_unknown" },
        { bridgeVerifyRecheckDelaysMs: [1, 1] },
      )
      expect(sendBeaconSpy).not.toHaveBeenCalled()

      setOnline(true)
      clickRetry()
      const events5 = await waitForBatchCount(1)
      expect(events5[0]).toMatchObject({
        kind: "ui_retry",
        code: "ui_retry",
        state: expect.objectContaining({
          probeReason: "bridge_unavailable",
          stallStage: "bridge_verify",
          online: true,
        }),
      })
      assertAllBatchesValid()

      // 6) Post-ready machine_busy + Retry attaches busyReason on ui_retry with ipcFailureReason omitted;
      // switching accounts clears prior blocking context cleanly.
      resetCollectorCase()
      setOnline(true)
      mockTauri({
        daemon_local_machines: [makeLocalRecord({ busy: true, busyReason: "replace_lock" })],
      })
      const view = renderBootHarness({ accountId: "u_alice", busyRecheckDelayMs: 1 })
      await waitForBootState({ blocking: true, phase: "error", detail: '"reason":"machine_busy"' })
      await waitForBatchCount(1)
      clickRetry()
      const events6 = await waitForBatchCount(2)
      expect(events6[1]).toMatchObject({
        kind: "ui_retry",
        code: "ui_retry",
        state: expect.objectContaining({
          probeReason: "replace_lock",
          stallStage: "busy_recheck",
          online: true,
        }),
      })
      expect((events6[1]?.state as Record<string, unknown>)?.ipcFailureReason).toBeUndefined()

      // Switch to u_bob whose bridge is ready -> zero leaked u_alice blocking reason.
      mocks.syncedAccount.current = { userId: "u_bob", authGeneration: 8 }
      mockBridgeAvailable("cm_bob000001", "u_bob")
      mockTauri({
        daemon_local_machines: [makeLocalRecord({ machineId: "cm_bob000001", ownerUserId: "u_bob", running: true })],
      })
      view.rerenderBoot({ accountId: "u_bob" })
      await waitForBootState({ blocking: false, outcome: "connected", detail: "cm_bob000001" })

      // 7) Offline during busy_recheck rediscovery -> silent entry, ui_retry reports offline@busy_recheck.
      resetCollectorCase()
      setOnline(true)
      mocks.syncedAccount.current = { userId: "u_alice", authGeneration: 7 }
      let busyCalls = 0
      mockTauri({
        daemon_local_machines: () => {
          busyCalls += 1
          if (busyCalls === 1) return [makeLocalRecord({ busy: true, busyReason: "launch_lock" })]
          setOnline(false)
          return { status: "unknown", reason: "daemons_dir_unreadable" }
        },
      })
      await expectBoot({ blocking: true, phase: "error", offline: true }, { busyRecheckDelayMs: 1 })
      expect(sendBeaconSpy).not.toHaveBeenCalled()
      setOnline(true)
      clickRetry()
      const events7 = await waitForBatchCount(1)
      expect(events7[0]).toMatchObject({
        kind: "ui_retry",
        state: expect.objectContaining({
          probeReason: "offline",
          stallStage: "busy_recheck",
          online: true,
        }),
      })

      // 8) Post-rotated cleanup rediscovery offline -> offline@deleted_cleanup; incompatible_shell -> unblock.
      resetCollectorCase({ resetApi: true })
      setOnline(true)
      mocks.onlineAccount.current = true
      mocks.apiFetch.mockRejectedValueOnce(makeMachineNotFoundError())
      let cleanupOfflineCalls = 0
      mockTauri({
        daemon_local_machines: () => {
          cleanupOfflineCalls += 1
          if (cleanupOfflineCalls === 1) return [makeLocalRecord()]
          setOnline(false)
          return { status: "unknown", reason: "data_dir_unavailable" }
        },
        daemon_cleanup_deleted_local_machine: { outcome: "rotated" },
      })
      await expectBoot({ blocking: true, phase: "error", offline: true })
      expect(sendBeaconSpy).not.toHaveBeenCalled()
      setOnline(true)
      clickRetry()
      const events8 = await waitForBatchCount(1)
      expect(events8[0]).toMatchObject({
        kind: "ui_retry",
        state: expect.objectContaining({
          probeReason: "offline",
          stallStage: "deleted_cleanup",
          online: true,
        }),
      })

      resetBootCase({ resetApi: true, resetTauri: true, bridgeUnavailable: true })
      setOnline(true)
      mocks.onlineAccount.current = true
      mocks.apiFetch.mockRejectedValueOnce(makeMachineNotFoundError())
      let cleanupCompatCalls = 0
      mockTauri({
        daemon_local_machines: () =>
          (cleanupCompatCalls += 1) === 1
            ? [makeLocalRecord()]
            : { status: "unknown", reason: "incompatible_shell" },
        daemon_cleanup_deleted_local_machine: { outcome: "rotated" },
      })
      await expectBoot({ blocking: false, outcome: "incompatible_shell" })

      // 9) pair_failed online -> pair_submit_failed@auto_pair; pair_failed offline -> offline@auto_pair.
      resetCollectorCase({ resetApi: true })
      setOnline(true)
      mocks.onlineAccount.current = true
      mocks.apiFetch.mockResolvedValueOnce(pairTokenResponse("p"))
      mockAutoPair({
        machines: [],
        pair: { status: "failed", success: false, busy: false, machineId: null, message: "failed" },
      })
      await expectBoot({ blocking: true, phase: "error", detail: '"reason":"pair_submit_failed"' })
      await waitForBatchCount(1)
      clickRetry()
      const events9 = await waitForBatchCount(2)
      expect(events9[1]).toMatchObject({
        kind: "ui_retry",
        state: expect.objectContaining({
          probeReason: "pair_submit_failed",
          stallStage: "auto_pair",
          online: true,
        }),
      })

      resetCollectorCase({ resetApi: true })
      setOnline(true)
      mocks.onlineAccount.current = true
      mocks.apiFetch.mockResolvedValueOnce(pairTokenResponse("q"))
      mockAutoPair({
        machines: [],
        pair: () => {
          setOnline(false)
          return { status: "failed", success: false, busy: false, machineId: null, message: "failed" }
        },
      })
      await expectBoot({ blocking: true, phase: "error", offline: true })
      setOnline(true)
      clickRetry()
      const events10 = await waitForBatchCount(2)
      expect(events10[1]).toMatchObject({
        kind: "ui_retry",
        state: expect.objectContaining({
          probeReason: "offline",
          stallStage: "auto_pair",
          online: true,
        }),
      })
      expect(parseApiClientErrorBatch({ events: [events9[1]] }).ok).toBe(true)
      expect(parseApiClientErrorBatch({ events: [events10[1]] }).ok).toBe(true)
    })
  })

  it(
    "bridge_verify: recovers transient bridge_verify failure via bounded [500, 1000, 1500, 2000, 2500]ms recheck with zero errors",
    async () => {
    expect(LOCAL_BRIDGE_VERIFY_RETRY_DELAYS_MS).toEqual([500, 1_000, 1_500, 2_000, 2_500])
    expect(makeInitialLocalBootStage(false)).toEqual({
      kind: "no_local_needed",
      reason: "signed_out_or_non_desktop",
    })
    await withFakeTimers(async () => {
      // 1) Recovers on retry 1 (500ms)
      mockBridgeUnavailable()
      mocks.refreshLocalBridgeStatus
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockResolvedValueOnce({ available: true, machineId: "cm_local00001", ownerUserId: "u_alice" })
      mockTauri({
        daemon_local_machines: [makeLocalRecord({ running: true })],
      })

      renderBootHarness()
      await flushMicrotasks()
      expect(screen.getByTestId("connection-outcome").textContent).toBe("pending")
      expect(mocks.refreshLocalBridgeStatus).toHaveBeenCalledTimes(2)

      await advanceTimers(500)
      expect(screen.getByTestId("connection-outcome").textContent).toBe("connected")
      expect(screen.getByTestId("blocking").textContent).toBe("false")
      expect(mocks.reportClientError).not.toHaveBeenCalled()

      // 2) Recovers on retry 4 (~5s delayed Windows named-pipe bind) with zero discovery_unknown / ui_retry
      resetBootCase({ resetTauri: true, clearReports: true, bridgeUnavailable: true })
      mocks.refreshLocalBridgeStatus
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockResolvedValueOnce({ available: true, machineId: "cm_local00001", ownerUserId: "u_alice" })
      mockTauri({
        daemon_local_machines: [makeLocalRecord({ running: true })],
      })

      renderBootHarness()
      await flushMicrotasks()
      for (const delay of [500, 1_000, 1_500]) {
        await advanceTimers(delay)
        expect(screen.getByTestId("connection-outcome").textContent).toBe("pending")
      }
      await advanceTimers(2_000)
      expect(screen.getByTestId("connection-outcome").textContent).toBe("connected")
      expect(screen.getByTestId("blocking").textContent).toBe("false")
      expect(mocks.reportClientError).not.toHaveBeenCalled()

      // 3) Slow 1,500ms-timeout probes fail closed within MAX_BRIDGE_VERIFY_ELAPSED_MS (<= 10s)
      resetBootCase({ resetTauri: true, clearReports: true, bridgeUnavailable: true })
      let initialProbeDone = false
      mocks.refreshLocalBridgeStatus.mockImplementation(
        () =>
          new Promise((resolve) => {
            if (!initialProbeDone) {
              initialProbeDone = true
              resolve({ ...UNAVAILABLE_BRIDGE, unavailableReason: "ipc_error" })
              return
            }
            setTimeout(() => {
              resolve({ ...UNAVAILABLE_BRIDGE, unavailableReason: "ipc_error" })
            }, 1_500)
          }),
      )
      mockTauri({
        daemon_local_machines: [makeLocalRecord({ running: true })],
      })

      renderBootHarness()
      await flushMicrotasks()
      await advanceTimers(10_000)
      expect(screen.getByTestId("connection-outcome").textContent).toBe("discovery_unknown")
      expectDiscoveryUnknownReport("bridge_ipc_error", "bridge_verify", 3)
      expect(mocks.reportClientError).toHaveBeenCalledWith(
        "Desktop local discovery unknown (bridge_ipc_error)",
        expect.objectContaining({
          state: expect.objectContaining({
            elapsedMs: 9_000,
          }),
        }),
      )
    })
  })

  it(
    "bridge_verify: fails closed with zero retries on owner mismatch, missing owner, machine mismatch, and mid-retry mismatch",
    async () => {
    expect(
      classifyBridgeVerifyFailure({
        bridge: { available: true, ownerUserId: "u_alice", machineId: "cm_local00001" },
        accountId: "u_alice",
        expectedMachineId: "cm_local00001",
      }),
    ).toEqual({
      kind: "verified",
      bridge: { available: true, ownerUserId: "u_alice", machineId: "cm_local00001" },
    })

    await withFakeTimers(async () => {
      // 1) Cross-account owner mismatch -> 0 retries, bridge_owner_mismatch (owner checked first)
      mockBridgeUnavailable()
      mocks.refreshLocalBridgeStatus
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockResolvedValueOnce({ available: true, machineId: "cm_bob000001", ownerUserId: "u_bob" })
      mockTauri({ daemon_local_machines: [makeLocalRecord({ running: true })] })

      renderBootHarness()
      await flushMicrotasks()
      expect(screen.getByTestId("connection-outcome").textContent).toBe("discovery_unknown")
      expect(mocks.refreshLocalBridgeStatus).toHaveBeenCalledTimes(2)
      expectDiscoveryUnknownReport("bridge_owner_mismatch", "bridge_verify", 0)
      await advanceTimers(5_000)
      expect(mocks.refreshLocalBridgeStatus).toHaveBeenCalledTimes(2)

      // 2) Missing/null ownerUserId -> 0 retries, probeReason=bridge_owner_mismatch
      resetBootCase({ resetTauri: true, clearReports: true, bridgeUnavailable: true })
      mocks.refreshLocalBridgeStatus
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockResolvedValueOnce({ available: true, machineId: "cm_local00001", ownerUserId: null })
      mockTauri({ daemon_local_machines: [makeLocalRecord({ running: true })] })

      renderBootHarness()
      await flushMicrotasks()
      expect(screen.getByTestId("connection-outcome").textContent).toBe("discovery_unknown")
      expect(mocks.refreshLocalBridgeStatus).toHaveBeenCalledTimes(2)
      expectDiscoveryUnknownReport("bridge_owner_mismatch", "bridge_verify", 0)

      // 3) Same-owner machine mismatch -> 0 retries, probeReason=bridge_machine_mismatch
      resetBootCase({ resetTauri: true, clearReports: true, bridgeUnavailable: true })
      mocks.refreshLocalBridgeStatus
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockResolvedValueOnce({ available: true, machineId: "cm_other_same_owner", ownerUserId: "u_alice" })
      mockTauri({ daemon_local_machines: [makeLocalRecord({ running: true })] })

      renderBootHarness()
      await flushMicrotasks()
      expect(screen.getByTestId("connection-outcome").textContent).toBe("discovery_unknown")
      expect(mocks.refreshLocalBridgeStatus).toHaveBeenCalledTimes(2)
      expectDiscoveryUnknownReport("bridge_machine_mismatch", "bridge_verify", 0)

      // 4) Mid-retry owner mismatch stops immediately on retry 1 (never runs retry 2)
      resetBootCase({ resetTauri: true, clearReports: true, bridgeUnavailable: true })
      mocks.refreshLocalBridgeStatus
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockResolvedValueOnce({ available: true, machineId: "cm_bob000001", ownerUserId: "u_bob" })
      mockTauri({ daemon_local_machines: [makeLocalRecord({ running: true })] })

      renderBootHarness()
      await flushMicrotasks()
      await advanceTimers(500)
      expect(screen.getByTestId("connection-outcome").textContent).toBe("discovery_unknown")
      expect(mocks.refreshLocalBridgeStatus).toHaveBeenCalledTimes(3)
      expectDiscoveryUnknownReport("bridge_owner_mismatch", "bridge_verify", 1)
      await advanceTimers(5_000)
      expect(mocks.refreshLocalBridgeStatus).toHaveBeenCalledTimes(3)
    })
  })

  it(
    "bridge_verify: distinguishes bridge_refresh_error, bridge_unavailable, and outdated -> incompatible_shell",
    async () => {
    await withFakeTimers(async () => {
      // 1) Rejected refreshLocalBridgeStatus -> 5 retries ([500, 1000, 1500, 2000, 2500]ms), emits bridge_refresh_error
      mockBridgeUnavailable()
      mocks.refreshLocalBridgeStatus
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockRejectedValue(new Error("ipc broken /Users/alice/secret"))
      mockTauri({ daemon_local_machines: [makeLocalRecord({ running: true })] })

      renderBootHarness()
      await flushMicrotasks()
      expect(screen.getByTestId("connection-outcome").textContent).toBe("pending")

      for (const delay of [500, 1_000, 1_500, 2_000]) {
        await advanceTimers(delay)
        expect(screen.getByTestId("connection-outcome").textContent).toBe("pending")
      }

      await advanceTimers(2_500)
      expect(screen.getByTestId("connection-outcome").textContent).toBe("discovery_unknown")
      expect(mocks.refreshLocalBridgeStatus).toHaveBeenCalledTimes(7)
      expectDiscoveryUnknownReport("bridge_refresh_error", "bridge_verify", 5)

      // 2) Swallowed IPC error surfaced via getLastLocalBridgeRefreshError() -> bridge_refresh_error
      resetBootCase({ resetTauri: true, clearReports: true, bridgeUnavailable: true })
      mocks.refreshLocalBridgeStatus.mockImplementation(async () => {
        mocks.bridgeRefreshError.current = "ipc_error"
        return { ...UNAVAILABLE_BRIDGE }
      })
      mockTauri({ daemon_local_machines: [makeLocalRecord({ running: true })] })

      renderBootHarness()
      await flushMicrotasks()
      await advanceTimers(7_500)
      expect(screen.getByTestId("connection-outcome").textContent).toBe("discovery_unknown")
      expectDiscoveryUnknownReport("bridge_refresh_error", "bridge_verify", 5)

      // 3) Outdated native bridge (flag or thrown outdated error) -> incompatible_shell with 0 retries
      resetBootCase({ resetTauri: true, clearReports: true, bridgeUnavailable: true })
      mocks.bridgeOutdated.current = true
      mockTauri({ daemon_local_machines: [makeLocalRecord({ running: true })] })

      renderBootHarness()
      await flushMicrotasks()
      expect(screen.getByTestId("connection-outcome").textContent).toBe("incompatible_shell")
      expect(screen.getByTestId("blocking").textContent).toBe("false")
      expect(mocks.reportClientError).not.toHaveBeenCalled()

      // 4) Outdated error thrown during retry -> incompatible_shell immediately
      resetBootCase({ resetTauri: true, clearReports: true, bridgeUnavailable: true })
      mocks.refreshLocalBridgeStatus
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockRejectedValueOnce(new Error("Command daemon_local_bridge_status not found"))
      mockTauri({ daemon_local_machines: [makeLocalRecord({ running: true })] })

      renderBootHarness()
      await flushMicrotasks()
      await advanceTimers(500)
      expect(screen.getByTestId("connection-outcome").textContent).toBe("incompatible_shell")
      expect(mocks.reportClientError).not.toHaveBeenCalled()
    })
  })

  it(
    "bridge_verify: rediscovery fallback handles daemon exit, unknown rediscovery, and running<->busy oscillation",
    async () => {
    await withFakeTimers(async () => {
      // 1) Daemon exits between discovery and retry 1 -> falls through cleanly to startLocalDaemon
      mockBridgeUnavailable()
      mocks.onlineAccount.current = false
      let discCalls = 0
      mockTauri({
        daemon_local_machines: () =>
          (discCalls += 1) === 1
            ? [makeLocalRecord({ running: true })]
            : [makeLocalRecord({ running: false })],
        daemon_start_local: makeStartResult(),
      })

      renderBootHarness({ onlineAccount: false })
      await flushMicrotasks()
      await advanceTimers(500)
      expect(screen.getByTestId("connection-outcome").textContent).toBe("connected")
      expect(mocks.reportClientError).toHaveBeenCalledTimes(1)
      expect(mocks.reportClientError).toHaveBeenCalledWith("Desktop boot completed", BOOT_TIMING_MATCHER)

      // 2) Rediscovery returns unknown (online -> discovery_unknown, offline, incompatible_shell)
      resetBootCase({ resetTauri: true, clearReports: true, bridgeUnavailable: true })
      let unknownCalls = 0
      mockTauri({
        daemon_local_machines: () =>
          (unknownCalls += 1) === 1
            ? [makeLocalRecord({ running: true })]
            : { status: "unknown", reason: "daemons_dir_unreadable" },
      })
      renderBootHarness()
      await flushMicrotasks()
      await advanceTimers(500)
      expect(screen.getByTestId("connection-outcome").textContent).toBe("discovery_unknown")
      expectDiscoveryUnknownReport("daemons_dir_unreadable", "bridge_verify")

      resetBootCase({ resetTauri: true, clearReports: true, bridgeUnavailable: true })
      setOnline(false)
      let offlineDiscCalls = 0
      mockTauri({
        daemon_local_machines: () =>
          (offlineDiscCalls += 1) === 1
            ? [makeLocalRecord({ running: true })]
            : { status: "unknown", reason: "daemons_dir_unreadable" },
      })
      renderBootHarness()
      await flushMicrotasks()
      await advanceTimers(500)
      expect(screen.getByTestId("phase").textContent).toBe("error")
      expect(screen.getByTestId("offline").textContent).toBe("true")
      expect(mocks.reportClientError).not.toHaveBeenCalled()

      resetBootCase({ resetTauri: true, clearReports: true, bridgeUnavailable: true })
      setOnline(true)
      let incompatDiscCalls = 0
      mockTauri({
        daemon_local_machines: () =>
          (incompatDiscCalls += 1) === 1
            ? [makeLocalRecord({ running: true })]
            : { status: "unknown", reason: "incompatible_shell" },
      })
      renderBootHarness()
      await flushMicrotasks()
      await advanceTimers(500)
      expect(screen.getByTestId("connection-outcome").textContent).toBe("incompatible_shell")

      // 3) Oscillating running <-> busy terminates strictly within bridgeVerify<=5 + busy<=2 (never loops)
      resetBootCase({ resetTauri: true, clearReports: true, bridgeUnavailable: true })
      let oscCalls = 0
      mockTauri({
        daemon_local_machines: () => {
          oscCalls += 1
          return oscCalls % 2 === 1
            ? [makeLocalRecord({ running: true })]
            : [makeLocalRecord({ running: false, busy: true, busyReason: "launch_lock" })]
        },
      })
      renderBootHarness({ busyRecheckDelayMs: 500 })
      await flushMicrotasks()
      await advanceTimers(15_000)
      expect(screen.getByTestId("connection-outcome").textContent).toBe("error")
      expect(oscCalls).toBeLessThanOrEqual(6)
    })
  })

  it(
    "bridge_verify: cancels pending bridge_verify rechecks on unmount and account switch with zero post-cancel calls",
    async () => {
    await withFakeTimers(async () => {
      // 1) Unmount mid-delay clears timer with zero post-cancel calls or reports
      mockBridgeUnavailable()
      let discCalls = 0
      mockTauri({
        daemon_local_machines: () => {
          discCalls += 1
          return [makeLocalRecord({ running: true })]
        },
      })
      const view = renderBootHarness()
      await flushMicrotasks()
      expect(discCalls).toBe(1)
      const bridgeCallsBeforeUnmount = mocks.refreshLocalBridgeStatus.mock.calls.length
      view.unmount()

      await advanceTimers(5_000)
      expect(discCalls).toBe(1)
      expect(mocks.refreshLocalBridgeStatus.mock.calls.length).toBe(bridgeCallsBeforeUnmount)
      expect(mocks.reportClientError).not.toHaveBeenCalled()

      // 2) Account switch mid-delay aborts previous account and clears stale refresh error
      resetBootCase({ resetTauri: true, clearReports: true, bridgeUnavailable: true })
      mocks.bridgeRefreshError.current = "ipc_error"
      mocks.refreshLocalBridgeStatus.mockImplementation(async () =>
        mocks.syncedAccount.current?.userId === "u_bob"
          ? { available: true, machineId: "cm_bob000001", ownerUserId: "u_bob" }
          : { ...UNAVAILABLE_BRIDGE },
      )
      mockTauri({
        daemon_local_machines: () => [
          makeLocalRecord({ machineId: "cm_local00001", ownerUserId: "u_alice", running: true }),
          makeLocalRecord({ machineId: "cm_bob000001", ownerUserId: "u_bob", running: true }),
        ],
      })
      const switchView = renderBootHarness({ accountId: "u_alice" })
      await flushMicrotasks()
      expect(screen.getByTestId("connection-outcome").textContent).toBe("pending")

      switchView.rerenderBoot({ accountId: "u_bob" })
      await flushMicrotasks()
      expect(screen.getByTestId("connection-outcome").textContent).toBe("connected")
      expect(screen.getByTestId("connection-outcome-detail").textContent).toContain("cm_bob000001")
      expect(mocks.bridgeRefreshError.current).toBeNull()
      expect(mocks.reportClientError).not.toHaveBeenCalled()
    })
  })

  it(
    "bridge_verify: started.alreadyRunning reuses bounded recheck (recovery and 0-retry mismatch)",
    async () => {
    await withFakeTimers(async () => {
      // 1) Transient failure recovers on retry 1 -> connected
      mockBridgeUnavailable()
      mocks.onlineAccount.current = false
      mocks.refreshLocalBridgeStatus
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockResolvedValueOnce({ available: true, machineId: "cm_local00001", ownerUserId: "u_alice" })
      mockLocalStart({}, makeStartResult({ alreadyRunning: true, message: "already running" }), { known: true })

      renderBootHarness({ onlineAccount: false })
      await flushMicrotasks()
      expect(screen.getByTestId("connection-outcome").textContent).toBe("pending")

      await advanceTimers(500)
      expect(screen.getByTestId("connection-outcome").textContent).toBe("connected")
      expect(mocks.reportClientError).not.toHaveBeenCalled()

      // 2) Owner mismatch on alreadyRunning fails closed with 0 retries at stallStage=start_local
      resetBootCase({ resetTauri: true, clearReports: true, bridgeUnavailable: true })
      mocks.refreshLocalBridgeStatus
        .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
        .mockResolvedValueOnce({ available: true, machineId: "cm_bob000001", ownerUserId: "u_bob" })
      mockLocalStart({}, makeStartResult({ alreadyRunning: true, message: "already running" }), { known: true })

      renderBootHarness({ onlineAccount: false })
      await flushMicrotasks()
      expect(screen.getByTestId("connection-outcome").textContent).toBe("discovery_unknown")
      expect(mocks.refreshLocalBridgeStatus).toHaveBeenCalledTimes(2)
      expectDiscoveryUnknownReport("bridge_owner_mismatch", "start_local", 0)
    })
  })

  it(
    "bridge_verify: pipes all bridge_verify probeReasons (incl. 6 unavailableReason sub-reasons) through real collector.ts and parseApiClientErrorBatch",
    async () => {
    const cases: Array<{ reason: string; expectedAttempts: number; setup: () => void }> = [
      { reason: "bridge_unavailable", expectedAttempts: 2, setup: () => mockBridgeUnavailable() },
      {
        reason: "bridge_no_active_account",
        expectedAttempts: 2,
        setup: () => {
          mocks.refreshLocalBridgeStatus.mockResolvedValue({
            ...UNAVAILABLE_BRIDGE,
            unavailableReason: "no_active_account",
          })
        },
      },
      {
        reason: "bridge_no_data_dir",
        expectedAttempts: 2,
        setup: () => {
          mocks.refreshLocalBridgeStatus.mockResolvedValue({
            ...UNAVAILABLE_BRIDGE,
            unavailableReason: "no_data_dir",
          })
        },
      },
      {
        reason: "bridge_pipe_not_found",
        expectedAttempts: 2,
        setup: () => {
          mocks.refreshLocalBridgeStatus.mockResolvedValue({
            ...UNAVAILABLE_BRIDGE,
            unavailableReason: "pipe_not_found",
          })
        },
      },
      {
        reason: "bridge_socket_not_found",
        expectedAttempts: 2,
        setup: () => {
          mocks.refreshLocalBridgeStatus.mockResolvedValue({
            ...UNAVAILABLE_BRIDGE,
            unavailableReason: "socket_not_found",
          })
        },
      },
      {
        reason: "bridge_account_changed",
        expectedAttempts: 2,
        setup: () => {
          mocks.refreshLocalBridgeStatus.mockResolvedValue({
            ...UNAVAILABLE_BRIDGE,
            unavailableReason: "account_changed",
          })
        },
      },
      {
        reason: "bridge_ipc_error",
        expectedAttempts: 2,
        setup: () => {
          mocks.refreshLocalBridgeStatus.mockResolvedValue({
            ...UNAVAILABLE_BRIDGE,
            unavailableReason: "ipc_error",
          })
        },
      },
      {
        reason: "bridge_refresh_error",
        expectedAttempts: 2,
        setup: () => {
          mockBridgeUnavailable()
          mocks.refreshLocalBridgeStatus
            .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
            .mockRejectedValue(new Error("boom /Users/alice/private"))
        },
      },
      {
        reason: "bridge_owner_mismatch",
        expectedAttempts: 0,
        setup: () => {
          mockBridgeUnavailable()
          mocks.refreshLocalBridgeStatus
            .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
            .mockResolvedValueOnce({ available: true, machineId: "cm_bob000001", ownerUserId: "u_bob" })
        },
      },
      {
        reason: "bridge_machine_mismatch",
        expectedAttempts: 0,
        setup: () => {
          mockBridgeUnavailable()
          mocks.refreshLocalBridgeStatus
            .mockResolvedValueOnce({ ...UNAVAILABLE_BRIDGE })
            .mockResolvedValueOnce({ available: true, machineId: "cm_other_same_owner", ownerUserId: "u_alice" })
        },
      },
    ]

    await withRealCollectorBeacon(async ({
      capturedBatches,
      resetCollectorCase,
      waitForBatchCount,
      assertAllBatchesValid,
    }) => {
      const retryFingerprints = new Set<string>()
      for (const item of cases) {
        expect(item.reason).toMatch(/^[a-z0-9_]{1,24}$/)
        resetCollectorCase()
        setOnline(true)
        item.setup()
        mockTauri({ daemon_local_machines: [makeLocalRecord({ running: true })] })

        await expectBoot(
          { blocking: true, phase: "error", outcome: "discovery_unknown" },
          { bridgeVerifyRecheckDelaysMs: [1, 1] },
        )
        await waitForBatchCount(1)
        clickRetry()
        const events = await waitForBatchCount(2)
        expect(events[0]).toMatchObject({
          kind: "native_boot_failed",
          code: "discovery_unknown",
          state: expect.objectContaining({
            probeReason: item.reason,
            stallStage: "bridge_verify",
            recoveryAttempt: item.expectedAttempts,
          }),
        })
        expect(events[1]).toMatchObject({
          kind: "ui_retry",
          code: "ui_retry",
          message: `Desktop runtime boot retry (${item.reason})`,
          state: expect.objectContaining({ probeReason: item.reason, stallStage: "bridge_verify" }),
        })
        const parsedFail = parseApiClientErrorBatch({ events: [events[0]] })
        expect(parsedFail.ok).toBe(true)
        if (parsedFail.ok) {
          const failWae = toClientErrorWaeDataPoint(parsedFail.events[0]!)
          expect(failWae.blobs).toHaveLength(20)
          expect(failWae.blobs[19]).toBe(`bridge_verify:${item.reason}`)
        }
        const parsedRetry = parseApiClientErrorBatch({ events: [events[1]] })
        expect(parsedRetry.ok).toBe(true)
        if (parsedRetry.ok) {
          const wae = toClientErrorWaeDataPoint(parsedRetry.events[0]!)
          expect(wae.blobs).toHaveLength(20)
          expect(wae.blobs[19]).toBe(`bridge_verify:${item.reason}`)
          retryFingerprints.add(wae.blobs[7]!)
        }
        assertAllBatchesValid()
        for (const batch of capturedBatches) {
          const raw = JSON.stringify(batch)
          expect(raw).not.toContain("/Users/")
          expect(raw).not.toContain("u_bob")
          expect(raw).not.toContain("cm_bob000001")
        }
      }
      expect(retryFingerprints.size).toBe(cases.length)
    })
  })
})
