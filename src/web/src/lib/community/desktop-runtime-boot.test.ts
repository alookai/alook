import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  isTauri: true,
  isDesktop: true,
  tauriInvoke: vi.fn(),
}))

vi.mock("@alook/shared/mode", () => ({
  isTauri: () => mocks.isTauri,
  isDesktop: () => mocks.isDesktop,
  isMobile: () => false,
  tauriInvoke: (...args: unknown[]) => mocks.tauriInvoke(...args),
}))

import { parseApiClientErrorBatch } from "../../../../api/src/services/client-errors"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import {
  resetClientErrorTelemetryForTests,
  toClientErrorWaeDataPoint,
} from "@alook/shared/client-errors"
import { recordClientErrorBreadcrumb } from "@alook/shared/client-errors/collector"
import {
  noteNativeLifecycleState,
  notePageLifecycleFreeze,
  notePageLifecycleResume,
  resetBusinessSchemaLifecycleForTests,
} from "../business-schema-lifecycle"
import { WEB_BUILD_ID } from "../web-build"
import { formatDesktopBootRetryMessage } from "./desktop-local-daemon-lifecycle"
import {
  classifyBootIpcError,
  formatBootByteProgress,
  getCachedDesktopShellVersion,
  getDesktopRuntimeBootSnapshot,
  getLastDesktopBootIpcFailureReason,
  getLastDesktopNativeBootBlockingState,
  isDesktopRuntimeBootShellIncompatible,
  normalizeBootSnapshot,
  primeDesktopShellVersion,
  reloadIfNewerDocumentAvailable,
  reportDesktopBootClientError,
  reportDesktopBootTiming,
  resetDesktopRuntimeBootForTest,
  resolveBootCopy,
  resolveBootProgressScale,
  retryDesktopRuntimeBootNative,
  shouldShowBootProgressShimmer,
  subscribeDesktopRuntimeBoot,
} from "./desktop-runtime-boot"

class StubChannel<T = unknown> {
  onmessage: (payload: T) => void = () => {}
}

type BootSnapshotOverrides = {
  downloadedBytes?: number
  totalBytes?: number | null
  currentAsset?: string | null
  errorMessage?: string | null
  retryable?: boolean
}

const RETRYABLE_CONN_ERROR = {
  phase: "error",
  retryable: true,
  errorMessage: "Check your connection and try again.",
} as const

function bootSnapshot(phase: string, overrides: BootSnapshotOverrides = {}) {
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

function downloadingSnapshot(
  downloadedBytes: number,
  totalBytes: number | null,
  currentAsset: string | null = null,
) {
  return bootSnapshot("downloading", { downloadedBytes, totalBytes, currentAsset })
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
}

function mockBootInvoke(handlers: {
  listen?: () => unknown
  retry?: () => unknown
  status?: () => unknown
  unlisten?: () => unknown
  strict?: boolean
}) {
  mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
    if (cmd === "desktop_runtime_boot_listen" && handlers.listen) return handlers.listen()
    if (cmd === "desktop_runtime_boot_retry" && handlers.retry) return handlers.retry()
    if (cmd === "desktop_runtime_boot_status" && handlers.status) return handlers.status()
    if (cmd === "desktop_runtime_boot_unlisten") return handlers.unlisten?.()
    if (handlers.strict) throw new Error(`unexpected ${cmd}`)
    return undefined
  })
}

const bootPhase = () => getDesktopRuntimeBootSnapshot().phase

async function subscribeAndAdvance(ms = 0) {
  const unsub = subscribeDesktopRuntimeBoot(() => {})
  await vi.advanceTimersByTimeAsync(ms)
  return unsub
}

function mockListenWithDeferredRetry(registrationId: number, snapshot: ReturnType<typeof bootSnapshot>) {
  const resolvers: Array<(value: unknown) => void> = []
  let retryInvokes = 0
  mockBootInvoke({
    listen: () => ({ registrationId, snapshot }),
    retry: () => {
      retryInvokes += 1
      return new Promise((resolve) => {
        resolvers.push(resolve)
      })
    },
  })
  return { resolvers, getRetryInvokes: () => retryInvokes }
}

function expectNativeBootFailedEvent(
  events: Array<Record<string, unknown>>,
  code: string,
  state: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  expect(events).toContainEqual(
    expect.objectContaining({
      kind: "native_boot_failed",
      code,
      ...extra,
      state: expect.objectContaining(state),
    }),
  )
}

function stubBeaconCollector(userAgent = "Mozilla/5.0") {
  const sendBeacon = vi.fn((_url: string, _data?: BodyInit | null) => true)
  vi.stubGlobal("navigator", { onLine: true, userAgent, sendBeacon })
  const readPayloads = () =>
    Promise.all(
      sendBeacon.mock.calls.map(async (call) => {
        const text = await (call[1] as Blob).text()
        return { text, json: JSON.parse(text) as { events: Array<Record<string, unknown>> } }
      }),
    )
  const readEvents = async () => (await readPayloads()).flatMap((p) => p.json.events)
  return { sendBeacon, readPayloads, readEvents }
}

describe("desktop-runtime-boot store", () => {
  const createdChannels: StubChannel[] = []

  function stubTauriWindow(options?: {
    appVersion?: string
    channel?: boolean
    channels?: StubChannel[]
    nativeRuntime?: Record<string, unknown>
    tauri?: Record<string, unknown>
  }) {
    const targetChannels = options?.channels ?? createdChannels
    const tauri = options?.tauri ?? {
      core: (options?.channel ?? true)
        ? {
            Channel: class extends StubChannel {
              constructor() {
                super()
                targetChannels.push(this)
              }
            },
          }
        : {},
    }
    const nativeRuntime =
      options?.nativeRuntime ??
      (options?.appVersion ? { platform: "macos", appVersion: options.appVersion } : undefined)
    vi.stubGlobal("window", {
      location: { hostname: "alook.ai", pathname: "/c" },
      ...(nativeRuntime ? { __ALOOK_NATIVE_RUNTIME__: nativeRuntime } : {}),
      __TAURI__: tauri,
    })
  }

  async function subscribeBoot(listener = () => {}) {
    const unsubscribe = subscribeDesktopRuntimeBoot(listener)
    await flushMicrotasks()
    return unsubscribe
  }

  beforeEach(() => {
    mocks.isTauri = true
    mocks.isDesktop = true
    mocks.tauriInvoke.mockReset()
    createdChannels.length = 0
    resetClientErrorTelemetryForTests()
    resetDesktopRuntimeBootForTest()
    stubTauriWindow()
  })

  afterEach(() => {
    vi.useRealTimers()
    resetDesktopRuntimeBootForTest()
    vi.unstubAllGlobals()
  })

  it("formats byte progress cleanly, keeps progress strictly monotonic, and resolves jargon-free copy", () => {
    expect(formatBootByteProgress(24_600_000, 52_800_000)).toBe("23.5 MB / 50.4 MB")
    expect(formatBootByteProgress(24.6 * 1024 * 1024, 52.8 * 1024 * 1024)).toBe("24.6 MB / 52.8 MB")
    expect(formatBootByteProgress(512 * 1024, null)).toBe("512 KB")
    expect(formatBootByteProgress(0, null)).toBe("")
    expect(formatBootByteProgress(90_000_000, 50_000_000)).toBe("47.7 MB / 47.7 MB")

    // Strictly monotonic scale: checking -> downloading (4..72%) -> verifying (76%) -> starting (80..95%) -> ready.
    const sequence = [
      resolveBootProgressScale("checking", 0, 100),
      resolveBootProgressScale("downloading", 0, 100),
      resolveBootProgressScale("downloading", 25, 100),
      resolveBootProgressScale("downloading", 50, 100),
      resolveBootProgressScale("downloading", 100, 100),
      resolveBootProgressScale("verifying", 100, 100),
      resolveBootProgressScale("starting", 100, 100, 0),
      resolveBootProgressScale("starting", 100, 100, 1_500),
      resolveBootProgressScale("starting", 100, 100, 9_000),
      resolveBootProgressScale("starting", 100, 100, 120_000),
      resolveBootProgressScale("ready", 100, 100),
    ]
    for (let i = 1; i < sequence.length; i += 1) {
      expect(sequence[i]).toBeGreaterThan(sequence[i - 1]!)
    }
    expect(resolveBootProgressScale("downloading", 0, null)).toBe(0.25)
    expect(resolveBootProgressScale("downloading", 100, 100)).toBeCloseTo(0.72, 5)
    expect(resolveBootProgressScale("verifying", 100, 100)).toBe(0.76)
    expect(resolveBootProgressScale("starting", 100, 100, 0)).toBeCloseTo(0.8, 5)
    expect(resolveBootProgressScale("starting", 100, 100, 1_500)).toBeCloseTo(0.8176, 3)
    expect(resolveBootProgressScale("starting", 100, 100, 9_000)).toBeCloseTo(0.8791, 3)
    expect(resolveBootProgressScale("starting", 100, 100, 600_000)).toBeLessThanOrEqual(0.95)
    expect(resolveBootProgressScale("starting", 100, 100, 600_000)).toBeLessThan(1)
    expect(resolveBootProgressScale("ready", 100, 100)).toBe(1)

    const expectBootCopy = (
      input: Parameters<typeof resolveBootCopy>[0],
      title: string | null,
      detail: string | null = null,
    ) => {
      expect(resolveBootCopy(input)).toEqual({ title, detail })
    }
    const expectStartingCopy = (
      startingStage: "start_local" | "auto_pair",
      startingElapsedMs: number,
      detail: string | null = null,
    ) => expectBootCopy({ phase: "starting", startingStage, startingElapsedMs }, "Starting up…", detail)

    expectBootCopy({ phase: "checking", checkingRevealed: false }, null)
    expectBootCopy({ phase: "checking", checkingRevealed: true }, "Preparing Alook…")
    expectBootCopy({ phase: "downloading" }, "Downloading components…")
    expectBootCopy({ phase: "verifying" }, "Verifying installation…")
    expectBootCopy({ phase: "starting" }, "Starting up…")
    expectStartingCopy("start_local", 0)
    expectStartingCopy("start_local", 2_499)
    expectStartingCopy("start_local", 2_500, "Connecting to Alook…")
    expectStartingCopy("auto_pair", 0, "Setting up this computer…")
    expectStartingCopy("auto_pair", 3_000, "Checking installed tools…")
    expectStartingCopy("auto_pair", 10_000, "Almost ready — first-time setup can take a moment.")
    const FAILED = "Couldn’t finish setup."
    expectBootCopy({ phase: "error", offline: true }, FAILED, "You’re offline. Reconnect and try again.")
    expectBootCopy({ phase: "error", offline: false }, FAILED, "Check your connection and try again.")

    expect(shouldShowBootProgressShimmer({ phase: "verifying" })).toBe(true)
    expect(shouldShowBootProgressShimmer({ phase: "starting" })).toBe(true)
    expect(shouldShowBootProgressShimmer({ phase: "downloading", totalBytes: null })).toBe(true)
    expect(shouldShowBootProgressShimmer({ phase: "downloading", totalBytes: 50_000_000 })).toBe(false)
    expect(shouldShowBootProgressShimmer({ phase: "starting", paused: true })).toBe(false)
    expect(shouldShowBootProgressShimmer({ phase: "error" })).toBe(false)
    expect(shouldShowBootProgressShimmer({ phase: "ready" })).toBe(false)
  })

  it("subscribes via Tauri Channel, collapses stray native starting to ready, streams updates, retries, and unlistens", async () => {
    mockBootInvoke({
      strict: true,
      listen: () => ({
        registrationId: 17,
        snapshot: downloadingSnapshot(10_000_000, 50_000_000, "runtime"),
      }),
      retry: () => bootSnapshot("checking"),
    })

    const unsubscribe = await subscribeBoot(vi.fn())

    expect(createdChannels).toHaveLength(1)
    expect(getDesktopRuntimeBootSnapshot()).toMatchObject({
      phase: "downloading",
      downloadedBytes: 10_000_000,
      totalBytes: 50_000_000,
    })

    // Any stray native "starting" payload collapses safely to "ready" so Web localStage never hangs.
    expect(normalizeBootSnapshot({ phase: "starting" }).phase).toBe("ready")

    createdChannels[0]!.onmessage(
      bootSnapshot("error", {
        downloadedBytes: 10_000_000,
        totalBytes: 50_000_000,
        currentAsset: "runtime",
        errorMessage: "Check your connection and try again.",
        retryable: true,
      }),
    )
    expect(getDesktopRuntimeBootSnapshot()).toMatchObject({ phase: "error", retryable: true })

    const retried = await retryDesktopRuntimeBootNative()
    expect(retried.phase).toBe("checking")
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("desktop_runtime_boot_retry")

    unsubscribe()
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("desktop_runtime_boot_unlisten", { registrationId: 17 })
  })

  it("fails open to incompatible shell on non-desktop or outdated native binary, and fails closed on corrupt snapshots", async () => {
    mocks.isDesktop = false
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("ready")
    expect(isDesktopRuntimeBootShellIncompatible()).toBe(false)

    mocks.isDesktop = true
    mocks.tauriInvoke.mockRejectedValue(new Error("Command desktop_runtime_boot_listen not found"))
    const unsub = await subscribeBoot()
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("ready")
    expect(isDesktopRuntimeBootShellIncompatible()).toBe(true)
    unsub()

    // Corrupt / malformed / unknown snapshots must NEVER silently normalize into ready!
    for (const bad of [null, "bad", [], {}, { phase: "unknown_phase" }]) {
      expect(normalizeBootSnapshot(bad)).toMatchObject({ phase: "error", retryable: true })
    }
  })

  it("transitions synchronously to checking on retry, preserves newer channel updates, and falls back to error on invoke failure", async () => {
    const { resolvers } = mockListenWithDeferredRetry(21, bootSnapshot("ready"))

    const unsubscribe = await subscribeBoot(vi.fn())
    expect(bootPhase()).toBe("ready")

    // Calling retry must synchronously leave "ready" -> "checking" BEFORE the invoke resolves.
    const retryPromise = retryDesktopRuntimeBootNative()
    expect(bootPhase()).toBe("checking")
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("desktop_runtime_boot_retry")

    // If the channel advances to downloading before the invoke returns checking, do not regress.
    createdChannels[0]!.onmessage(downloadingSnapshot(4_000_000, 20_000_000, "runtime"))
    resolvers[0]!(bootSnapshot("checking"))
    const settled = await retryPromise
    expect(settled.phase).toBe("downloading")
    expect(bootPhase()).toBe("downloading")

    // When retry invoke rejects with a non-outdated error, fall back to a retryable error snapshot.
    mocks.tauriInvoke.mockRejectedValueOnce(new Error("transport closed"))
    const failed = await retryDesktopRuntimeBootNative()
    expect(failed).toMatchObject(RETRYABLE_CONN_ERROR)
    expect(bootPhase()).toBe("error")

    // When retry invoke rejects with an outdated native error, fail open cleanly to ready.
    mocks.tauriInvoke.mockRejectedValueOnce(new Error("Command desktop_runtime_boot_retry not found"))
    const outdated = await retryDesktopRuntimeBootNative()
    expect(outdated.phase).toBe("ready")
    expect(bootPhase()).toBe("ready")

    unsubscribe()
  })

  it("polls status until terminal when listen degrades and rejects stale registration snapshots overwriting terminal state", async () => {
    // 1) Stale desktop_runtime_boot_listen registration snapshot must NOT overwrite a newer terminal channel state.
    let resolveListen!: (value: unknown) => void
    mockBootInvoke({
      listen: () => new Promise((resolve) => {
        resolveListen = resolve
      }),
    })

    const unsub1 = subscribeDesktopRuntimeBoot(() => {})
    expect(createdChannels).toHaveLength(1)
    createdChannels[0]!.onmessage(
      bootSnapshot("ready", { downloadedBytes: 50_000_000, totalBytes: 50_000_000 }),
    )
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("ready")

    // Late registration response carrying an older "downloading" snapshot is ignored.
    resolveListen({
      registrationId: 31,
      snapshot: downloadingSnapshot(5_000_000, 50_000_000, "runtime"),
    })
    await flushMicrotasks()
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("ready")
    unsub1()

    // 2) Listen failure degrades into bounded polling until terminal ("ready").
    resetDesktopRuntimeBootForTest()
    vi.useFakeTimers()
    let statusCalls = 0
    mockBootInvoke({
      listen: () => {
        throw new Error("channel registration failed")
      },
      status: () => {
        statusCalls += 1
        if (statusCalls === 1) return downloadingSnapshot(15_000_000, 50_000_000, "runtime")
        // Simulate mirror fallback byte drop -> store keeps monotonic high-water mark (15M).
        if (statusCalls === 2) return downloadingSnapshot(3_000_000, 50_000_000, "runtime")
        return bootSnapshot("ready", { downloadedBytes: 50_000_000, totalBytes: 50_000_000 })
      },
    })

    const unsub2 = await subscribeAndAdvance(0)
    expect(getDesktopRuntimeBootSnapshot()).toMatchObject({ phase: "downloading", downloadedBytes: 15_000_000 })

    await vi.advanceTimersByTimeAsync(250)
    // Monotonic high-water mark prevents mirror fallback from jumping progress backward.
    expect(getDesktopRuntimeBootSnapshot()).toMatchObject({ phase: "downloading", downloadedBytes: 15_000_000 })

    await vi.advanceTimersByTimeAsync(250)
    expect(bootPhase()).toBe("ready")
    const terminalCalls = statusCalls
    await vi.advanceTimersByTimeAsync(1_000)
    // Polling stops immediately once terminal.
    expect(statusCalls).toBe(terminalCalls)
    unsub2()
  })

  it("settles silent Channel drop and hung status polls to retryable error after 120s watchdog", async () => {
    vi.useFakeTimers()

    // 1) Silent Channel drop while in downloading -> watchdog settles to retryable error after 120s.
    mockBootInvoke({
      listen: () => ({
        registrationId: 41,
        snapshot: downloadingSnapshot(12_000_000, 50_000_000, "runtime"),
      }),
    })

    const unsubDrop = await subscribeAndAdvance(0)
    expect(bootPhase()).toBe("downloading")

    await vi.advanceTimersByTimeAsync(119_000)
    expect(bootPhase()).toBe("downloading")

    await vi.advanceTimersByTimeAsync(1_000)
    expect(getDesktopRuntimeBootSnapshot()).toMatchObject(RETRYABLE_CONN_ERROR)
    unsubDrop()

    // 2) Hung desktop_runtime_boot_status invoke when Channel is absent -> watchdog settles after 120s.
    resetDesktopRuntimeBootForTest()
    stubTauriWindow({ tauri: {} })
    mockBootInvoke({ status: () => new Promise(() => {}) })

    const unsubHung = await subscribeAndAdvance(0)
    expect(bootPhase()).toBe("checking")

    await vi.advanceTimersByTimeAsync(120_000)
    expect(getDesktopRuntimeBootSnapshot()).toMatchObject(RETRYABLE_CONN_ERROR)
    unsubHung()
  })

  it("degrades cleanly to ready on non-IPC window.__TAURI__ stub without blocking /c", async () => {
    stubTauriWindow({ tauri: {} })
    mocks.tauriInvoke.mockRejectedValue(new Error("window.__TAURI__.core.invoke not available"))

    const unsub = await subscribeBoot()
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("ready")
    unsub()
  })

  it("excludes global breadcrumbs from boot client-errors reports so synthetic PII never leaks", async () => {
    const { sendBeacon, readPayloads } = stubBeaconCollector("AlookDesktop/0.1.115")

    // Seed synthetic PII path & token into global breadcrumbs before emitting a boot error.
    recordClientErrorBreadcrumb("/Users/alice/secret/cmk_SECRET_123")

    const emitted = reportDesktopBootClientError("Desktop auto-pair failed (pair_request_failed)", {
      kind: "native_boot_failed",
      code: "native_boot_failed",
      state: { endpoint: "/api/community/machines/pair" },
      force: true,
    })
    expect(emitted).toBe(true)
    expect(sendBeacon).toHaveBeenCalledTimes(1)

    const [{ text: rawBody, json: parsed }] = await readPayloads()
    expect(parsed.events[0]?.kind).toBe("native_boot_failed")
    expect(parsed.events[0]?.code).toBe("native_boot_failed")
    expect(parsed.events[0]?.breadcrumbs ?? []).toEqual([])
    for (const token of ["alice", "Users", "cmk_", "SECRET_123", "secret"]) {
      expect(rawBody).not.toContain(token)
    }
  })

  it("emits ONE unified low-severity boot_timing event with pure numeric/enum bootTotalMs + bootKind + daemon receipt fields and zero breadcrumbs or PII", async () => {
    const { sendBeacon, readPayloads } = stubBeaconCollector("AlookDesktop/0.1.115")

    recordClientErrorBreadcrumb("C:\\Users\\alice\\cmt_SECRET_999")

    const emitted = reportDesktopBootTiming({
      bootKind: "first_pair",
      bootTotalMs: 3421.6,
      bootTiming: {
        pathRefreshMs: 38.4,
        pathSource: "reg",
        discoveryTotalMs: 520.9,
        healthyCount: 2,
        slowestProbeId: "codex-cli",
        slowestProbeMs: 490.2,
      },
    })
    expect(emitted).toBe(true)
    expect(sendBeacon).toHaveBeenCalledTimes(1)

    const [{ text: rawBody, json: parsed }] = await readPayloads()
    expect(parsed.events[0]).toMatchObject({
      kind: "boot_timing",
      code: "first_pair",
      boundary: "desktop_runtime_boot",
      breadcrumbs: [],
      state: {
        bootKind: "first_pair",
        bootTotalMs: 3422,
        pathRefreshMs: 38,
        pathSource: "reg",
        discoveryTotalMs: 521,
        healthyCount: 2,
        slowestProbeId: "codex-cli",
        slowestProbeMs: 490,
      },
    })
    for (const token of ["alice", "C:\\", "cmt_", "SECRET_999"]) {
      expect(rawBody).not.toContain(token)
    }
  })

  it("P1-3: coalesces concurrent retryDesktopRuntimeBootNative() calls without resetting downloading progress or invoking dual native retries", async () => {
    const { resolvers, getRetryInvokes } = mockListenWithDeferredRetry(
      31,
      bootSnapshot("error", { errorMessage: "Network lost", retryable: true }),
    )

    const unsub = await subscribeBoot()

    const first = retryDesktopRuntimeBootNative()
    // Progress starts streaming over the channel while the retry IPC is still in flight.
    createdChannels[0]!.onmessage(downloadingSnapshot(8_000_000, 20_000_000))
    // Concurrent double-click / online event MUST coalesce without resetting progress back to checking (0%)!
    const second = retryDesktopRuntimeBootNative()
    expect(second).toBe(first)
    expect(getRetryInvokes()).toBe(1)
    expect(getDesktopRuntimeBootSnapshot()).toMatchObject({
      phase: "downloading",
      downloadedBytes: 8_000_000,
      totalBytes: 20_000_000,
    })

    resolvers[0]!(bootSnapshot("checking"))
    const [res1, res2] = await Promise.all([first, second])
    expect(res1.phase).toBe("downloading")
    expect(res2.phase).toBe("downloading")
    expect(getRetryInvokes()).toBe(1)
    unsub()
  })

  it("R2 P1 #2: clears retryInFlight on 120s watchdog timeout so subsequent retries run cleanly and late hung settlements are ignored", async () => {
    vi.useFakeTimers()
    const { resolvers, getRetryInvokes } = mockListenWithDeferredRetry(
      41,
      bootSnapshot("error", { errorMessage: "Network lost", retryable: true }),
    )

    const unsub = await subscribeBoot()

    // First retry hangs until 120s watchdog fires -> transitions to error and clears retryInFlight!
    const hungRetry = retryDesktopRuntimeBootNative()
    expect(getRetryInvokes()).toBe(1)
    expect(bootPhase()).toBe("checking")

    await vi.advanceTimersByTimeAsync(120_000)
    expect(getDesktopRuntimeBootSnapshot()).toMatchObject({ phase: "error", retryable: true })

    // Second retry MUST NOT coalesce onto the hung promise; it must invoke a fresh native retry.
    const freshRetry = retryDesktopRuntimeBootNative()
    expect(freshRetry).not.toBe(hungRetry)
    expect(getRetryInvokes()).toBe(2)

    // Advance fresh retry to downloading via channel, then settle the old hung retry late -> MUST be ignored!
    createdChannels[0]!.onmessage(downloadingSnapshot(5_000_000, 10_000_000))
    resolvers[0]!(bootSnapshot("error", { errorMessage: "Stale error", retryable: true }))
    await hungRetry
    expect(getDesktopRuntimeBootSnapshot()).toMatchObject({
      phase: "downloading",
      downloadedBytes: 5_000_000,
      totalBytes: 10_000_000,
    })

    resolvers[1]!(bootSnapshot("ready", { downloadedBytes: 10_000_000, totalBytes: 10_000_000 }))
    await freshRetry
    expect(bootPhase()).toBe("downloading")
    unsub()
  })

  it("reads shellVersion synchronously from __ALOOK_NATIVE_RUNTIME__, falls back once to __TAURI__.app.getVersion(), and merges it into boot telemetry", async () => {
    const { readPayloads } = stubBeaconCollector()

    // 1) Sync injected descriptor path
    const unusedGetVersion = vi.fn(async () => "0.1.999")
    stubTauriWindow({ appVersion: "0.1.116", tauri: { app: { getVersion: unusedGetVersion } } })
    expect(getCachedDesktopShellVersion()).toBe("0.1.116")
    primeDesktopShellVersion()
    expect(unusedGetVersion).not.toHaveBeenCalled()

    expect(
      reportDesktopBootClientError("Desktop runtime boot retry", {
        kind: "ui_retry",
        code: "ui_retry",
        force: true,
      }),
    ).toBe(true)
    const payloads = await readPayloads()
    const lastState = payloads.at(-1)?.json.events[0]?.state as Record<string, unknown> | undefined
    expect(lastState?.shellVersion).toBe("0.1.116")

    // 2) Async fallback when descriptor appVersion is absent (older shell)
    resetDesktopRuntimeBootForTest()
    const getVersion = vi.fn(async () => "0.1.114")
    stubTauriWindow({ nativeRuntime: { platform: "macos" }, tauri: { app: { getVersion } } })
    expect(getCachedDesktopShellVersion()).toBeUndefined()
    primeDesktopShellVersion()
    primeDesktopShellVersion()
    await flushMicrotasks()
    expect(getVersion).toHaveBeenCalledTimes(1)
    expect(getCachedDesktopShellVersion()).toBe("0.1.114")

    // 3) ACL rejection on getVersion() is swallowed silently
    resetDesktopRuntimeBootForTest()
    stubTauriWindow({
      tauri: {
        app: {
          getVersion: vi.fn(async () => {
            throw new Error("not allowed by ACL")
          }),
        },
      },
    })
    primeDesktopShellVersion()
    await flushMicrotasks()
    expect(getCachedDesktopShellVersion()).toBeUndefined()
  })

  it("classifies boot IPC errors cleanly, emits zero-PII native_boot_failed events, and clears lastBootIpcFailureReason on ready", async () => {
    expect(classifyBootIpcError(new Error("Command desktop_runtime_boot_listen not allowed by ACL"))).toBe(
      "ipc_acl_denied",
    )
    expect(classifyBootIpcError("Command not allowed on any window")).toBe("ipc_acl_denied")
    expect(classifyBootIpcError(new Error("Command desktop_runtime_boot_status not found"))).toBe(
      "ipc_command_not_found",
    )
    expect(classifyBootIpcError(new Error("IPC request timed out"))).toBe("ipc_timeout")
    expect(classifyBootIpcError(new Error("Transport broke at /Users/alice/secret token=cmt_123456"))).toBe(
      "ipc_unknown",
    )
    expect(classifyBootIpcError({ code: "untrusted_caller", message: "Caller is not trusted" })).toBe(
      "ipc_acl_denied",
    )

    const { sendBeacon, readPayloads } = stubBeaconCollector()
    stubTauriWindow({ appVersion: "0.1.116" })
    mockBootInvoke({
      listen: () => {
        throw new Error("Unexpected IPC failure at /Users/alice/private/path secret=cmk_99999")
      },
      status: () => {
        throw new Error("Status request timed out while reading /Users/alice/file")
      },
    })

    const unsub = subscribeDesktopRuntimeBoot(() => {})
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(getLastDesktopBootIpcFailureReason()).toBe("ipc_timeout")
    expect(sendBeacon.mock.calls.length).toBeGreaterThanOrEqual(2)
    const payloads = await readPayloads()
    for (const payload of payloads) {
      expect(payload.text).not.toContain("/Users/alice")
      expect(payload.text).not.toContain("cmk_99999")
    }
    const events = payloads.flatMap((p) => p.json.events)
    expectNativeBootFailedEvent(
      events,
      "ipc_unknown",
      { shellVersion: "0.1.116", ipcFailureReason: "ipc_unknown" },
      { boundary: "desktop_runtime_boot", message: "Desktop runtime boot IPC failed", breadcrumbs: [], stack: [] },
    )
    expectNativeBootFailedEvent(
      events,
      "ipc_timeout",
      { shellVersion: "0.1.116", ipcFailureReason: "ipc_timeout" },
      { boundary: "desktop_runtime_boot" },
    )

    // Transitioning to ready clears lastBootIpcFailureReason.
    mocks.tauriInvoke.mockResolvedValueOnce(bootSnapshot("ready"))
    await retryDesktopRuntimeBootNative()
    expect(getLastDesktopBootIpcFailureReason()).toBeNull()
    unsub()
  })

  it("reloadIfNewerDocumentAvailable skips offline/frozen/suspended/same-build, reloads once on newer build or waiting SW, respects 2s timeout, and prevents loops", async () => {
    vi.useFakeTimers()
    resetBusinessSchemaLifecycleForTests()
    const storage = new Map<string, string>()
    const replace = vi.fn()
    const reload = vi.fn()
    const windowEvents = new EventTarget()
    let onLine = true
    let liveReply = { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID }
    const unregister = vi.fn(async () => true)
    const register = vi.fn(async () => ({ unregister }))
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(liveReply), {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      }),
    )

    const stubServiceWorker = (waiting?: { postMessage: ReturnType<typeof vi.fn> }) => {
      vi.stubGlobal("navigator", {
        get onLine() { return onLine },
        serviceWorker: {
          getRegistration: vi.fn(async () => (waiting ? { waiting, unregister } : { unregister })),
          register,
        },
      })
    }
    const resetReloadState = () => {
      resetDesktopRuntimeBootForTest()
      resetBusinessSchemaLifecycleForTests()
      storage.clear()
    }
    const expectShortCircuitNoFetch = async (enter: () => void, exit: () => void) => {
      enter()
      expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(false)
      expect(fetchMock).not.toHaveBeenCalled()
      exit()
    }

    vi.stubGlobal(
      "window",
      Object.assign(windowEvents, {
        location: { href: "https://alook.ai/c/channels/s1/c1", origin: "https://alook.ai", replace, reload },
        history: { state: null, replaceState: vi.fn() },
      }),
    )
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    })
    stubServiceWorker()
    vi.stubGlobal("fetch", fetchMock)

    try {
      // 1) Same build without waiting SW returns false
      expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(false)
      expect(replace).not.toHaveBeenCalled()
      expect(reload).not.toHaveBeenCalled()

      // 2) Offline / frozen / suspended short-circuit without fetching
      fetchMock.mockClear()
      await expectShortCircuitNoFetch(() => { onLine = false }, () => { onLine = true })
      await expectShortCircuitNoFetch(notePageLifecycleFreeze, notePageLifecycleResume)
      await expectShortCircuitNoFetch(
        () => noteNativeLifecycleState("suspended"),
        () => noteNativeLifecycleState("resumed"),
      )

      // 3) Newer buildId triggers reloadForLatestDocument once; second call for same target is blocked
      liveReply = { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-self-heal-next" }
      expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(true)
      expect(replace).toHaveBeenCalledTimes(1)
      expect(storage.get("alook:boot-retry-web-reload")).toBe(`${BUSINESS_SCHEMA_VERSION}:build-self-heal-next`)
      windowEvents.dispatchEvent(new Event("pagehide"))

      replace.mockClear()
      expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(false)
      expect(replace).not.toHaveBeenCalled()

      // 4) Waiting SW on same buildId sends SKIP_WAITING and reloads once, then blocks loop
      resetReloadState()
      reload.mockClear()
      liveReply = { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID }
      const postMessage = vi.fn()
      stubServiceWorker({ postMessage })
      expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(true)
      expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" })
      expect(reload).toHaveBeenCalledTimes(1)
      expect(storage.get("alook:boot-retry-web-reload")).toBe(`waiting_sw:${WEB_BUILD_ID}`)

      reload.mockClear()
      postMessage.mockClear()
      expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(false)
      expect(postMessage).not.toHaveBeenCalled()
      expect(reload).not.toHaveBeenCalled()

      // 5) Hanging /version.json respects 2s bounded timeout and returns false cleanly
      resetReloadState()
      stubServiceWorker()
      fetchMock.mockImplementationOnce(() => new Promise<Response>(() => {}))
      const pending = reloadIfNewerDocumentAvailable(5_000)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(await pending).toBe(false)
    } finally {
      resetBusinessSchemaLifecycleForTests()
    }
  })

  it("distinguishes ipc_watchdog_timeout vs ipc_poll_timeout (N-1 safe ipcFailureReason) and resets poll inactivity timer on byte progress up to 1260s cap", async () => {
    vi.useFakeTimers()
    const { sendBeacon, readEvents } = stubBeaconCollector()

    // 1) Channel watchdog timeout emits ipc_watchdog_timeout + stallStage=boot_watchdog + elapsedMs.
    resetDesktopRuntimeBootForTest()
    const channels: StubChannel[] = []
    stubTauriWindow({ appVersion: "0.1.120", channels })
    mockBootInvoke({
      listen: () => ({ registrationId: 1, snapshot: downloadingSnapshot(100, 1_000) }),
    })

    const unsub1 = await subscribeAndAdvance(0)
    sendBeacon.mockClear()
    await vi.advanceTimersByTimeAsync(120_000)

    expect(bootPhase()).toBe("error")
    expect(getLastDesktopBootIpcFailureReason()).toBe("ipc_timeout")
    expectNativeBootFailedEvent(
      await readEvents(),
      "ipc_watchdog_timeout",
      { ipcFailureReason: "ipc_timeout", stallStage: "boot_watchdog", elapsedMs: 120_000 },
      { message: "Desktop runtime boot watchdog timed out" },
    )
    unsub1()

    // 2) Status polling resets its 120s inactivity timer on byte progress, then fires ipc_poll_timeout.
    resetDesktopRuntimeBootForTest()
    sendBeacon.mockClear()
    stubTauriWindow({ appVersion: "0.1.120", channel: false })
    let polledBytes = 100
    let freezeAt = 160_000
    const startMs = Date.now()
    mockBootInvoke({
      status: () => {
        if (Date.now() - startMs < freezeAt) polledBytes += 10
        return downloadingSnapshot(polledBytes, 10_000_000)
      },
    })

    const unsub2 = await subscribeAndAdvance(160_000)
    expect(bootPhase()).toBe("downloading")

    await vi.advanceTimersByTimeAsync(119_500)
    expect(bootPhase()).toBe("downloading")
    await vi.advanceTimersByTimeAsync(1_000)
    expect(bootPhase()).toBe("error")
    expect(getLastDesktopBootIpcFailureReason()).toBe("ipc_timeout")
    expectNativeBootFailedEvent(
      await readEvents(),
      "ipc_poll_timeout",
      { ipcFailureReason: "ipc_timeout", stallStage: "boot_status_poll", elapsedMs: expect.any(Number) },
      { message: "Desktop runtime boot status poll timed out" },
    )
    unsub2()

    // 3) Overall 1260s wall cap terminates polling even when bytes continuously advance.
    resetDesktopRuntimeBootForTest()
    sendBeacon.mockClear()
    polledBytes = 100
    freezeAt = 2_000_000
    const wallStart = Date.now()
    mockBootInvoke({
      status: () => {
        polledBytes += 50
        return downloadingSnapshot(polledBytes, 999_999_999)
      },
    })
    const unsub3 = await subscribeAndAdvance(1_259_500)
    expect(bootPhase()).toBe("downloading")
    await vi.advanceTimersByTimeAsync(1_000)
    expect(bootPhase()).toBe("error")
    expect(Date.now() - wallStart).toBeGreaterThanOrEqual(1_260_000)
    unsub3()
  })

  it("keeps normalizeBootSnapshot pure, emits corrupt_boot_snapshot across 4 sources with dedup, and stays silent offline", async () => {
    const { sendBeacon, readPayloads } = stubBeaconCollector()
    stubTauriWindow({ appVersion: "0.1.120" })

    // 1) Pure normalizeBootSnapshot emits zero telemetry and leaves native blocking state untouched.
    for (const bad of [null, "bad", [], {}, { phase: "unknown_phase" }]) {
      expect(normalizeBootSnapshot(bad)).toMatchObject(RETRYABLE_CONN_ERROR)
    }
    expect(sendBeacon).not.toHaveBeenCalled()
    expect(getLastDesktopNativeBootBlockingState()).toBeNull()

    // 2) boot_listen corrupt snapshot emits once and passes real live API schema validation.
    mockBootInvoke({
      listen: () => ({ registrationId: 41, snapshot: { phase: "corrupt_listen" } }),
    })
    const unsubListen = await subscribeBoot()
    expect(bootPhase()).toBe("error")
    expect(getLastDesktopNativeBootBlockingState()).toEqual({
      probeReason: "corrupt_boot_snapshot",
      stallStage: "boot_listen",
    })
    const listenPayloads = await readPayloads()
    expect(listenPayloads).toHaveLength(1)
    const listenParsed = parseApiClientErrorBatch(listenPayloads[0]!.json)
    expect(listenParsed.ok).toBe(true)
    if (listenParsed.ok) {
      expect(listenParsed.events[0]).toMatchObject({
        kind: "native_boot_failed",
        code: "corrupt_boot_snapshot",
        boundary: "desktop_runtime_boot",
        message: "Desktop runtime boot corrupt snapshot (boot_listen)",
        state: expect.objectContaining({
          probeReason: "corrupt_boot_snapshot",
          stallStage: "boot_listen",
          online: true,
        }),
      })
      const wae = toClientErrorWaeDataPoint(listenParsed.events[0]!)
      expect(wae.blobs).toHaveLength(20)
      expect(wae.blobs.slice(13, 19)).toEqual(["", "", "", "", "", ""])
      expect(wae.blobs[19]).toBe("boot_listen:corrupt_boot_snapshot")
      expect(wae.doubles).toHaveLength(2)
    }
    unsubListen()

    // 3) boot_channel emits once and dedups repeated corrupt channel frames.
    resetDesktopRuntimeBootForTest()
    resetClientErrorTelemetryForTests()
    sendBeacon.mockClear()
    const channels: StubChannel[] = []
    stubTauriWindow({ appVersion: "0.1.120", channels })
    mockBootInvoke({
      listen: () => ({ registrationId: 42, snapshot: bootSnapshot("checking") }),
    })
    const unsubChan = await subscribeBoot()
    channels[0]!.onmessage({ phase: "bad_frame_1" })
    channels[0]!.onmessage(null)
    channels[0]!.onmessage({ phase: "bad_frame_2" })
    expect(sendBeacon).toHaveBeenCalledTimes(1)
    expect(getLastDesktopNativeBootBlockingState()).toEqual({
      probeReason: "corrupt_boot_snapshot",
      stallStage: "boot_channel",
    })
    const chanEvents = (await readPayloads()).flatMap((p) => p.json.events)
    expectNativeBootFailedEvent(
      chanEvents,
      "corrupt_boot_snapshot",
      { probeReason: "corrupt_boot_snapshot", stallStage: "boot_channel", online: true },
      { message: "Desktop runtime boot corrupt snapshot (boot_channel)" },
    )
    unsubChan()

    // 4) boot_status_poll corrupt snapshot emits once and stops polling.
    resetDesktopRuntimeBootForTest()
    resetClientErrorTelemetryForTests()
    sendBeacon.mockClear()
    stubTauriWindow({ appVersion: "0.1.120", channel: false })
    mockBootInvoke({ status: () => ({ phase: "bad_poll" }) })
    const unsubPoll = await subscribeBoot()
    expect(sendBeacon).toHaveBeenCalledTimes(1)
    expect(getLastDesktopNativeBootBlockingState()).toEqual({
      probeReason: "corrupt_boot_snapshot",
      stallStage: "boot_status_poll",
    })
    const pollEvents = (await readPayloads()).flatMap((p) => p.json.events)
    expectNativeBootFailedEvent(
      pollEvents,
      "corrupt_boot_snapshot",
      { probeReason: "corrupt_boot_snapshot", stallStage: "boot_status_poll" },
      { message: "Desktop runtime boot corrupt snapshot (boot_status_poll)" },
    )
    unsubPoll()

    // 5) boot_retry corrupt snapshot emits once for boot_retry.
    resetDesktopRuntimeBootForTest()
    resetClientErrorTelemetryForTests()
    sendBeacon.mockClear()
    stubTauriWindow({ appVersion: "0.1.120" })
    mockBootInvoke({
      listen: () => ({ registrationId: 43, snapshot: bootSnapshot("error", { retryable: true }) }),
      retry: () => ({ phase: "bad_retry" }),
    })
    const unsubRetry = await subscribeBoot()
    expect(sendBeacon).not.toHaveBeenCalled()
    await retryDesktopRuntimeBootNative()
    expect(sendBeacon).toHaveBeenCalledTimes(1)
    expect(getLastDesktopNativeBootBlockingState()).toEqual({
      probeReason: "corrupt_boot_snapshot",
      stallStage: "boot_retry",
    })
    const retryEvents = (await readPayloads()).flatMap((p) => p.json.events)
    expectNativeBootFailedEvent(
      retryEvents,
      "corrupt_boot_snapshot",
      { probeReason: "corrupt_boot_snapshot", stallStage: "boot_retry" },
      { message: "Desktop runtime boot corrupt snapshot (boot_retry)" },
    )
    unsubRetry()

    // 6) Offline corrupt snapshot stays silent on entry while preserving corrupt_boot_snapshot for ui_retry.
    resetDesktopRuntimeBootForTest()
    resetClientErrorTelemetryForTests()
    sendBeacon.mockClear()
    let onLine = false
    vi.stubGlobal("navigator", {
      get onLine() {
        return onLine
      },
      userAgent: "Mozilla/5.0",
      sendBeacon,
    })
    const offlineChannels: StubChannel[] = []
    stubTauriWindow({ appVersion: "0.1.120", channels: offlineChannels })
    mockBootInvoke({
      listen: () => ({ registrationId: 44, snapshot: bootSnapshot("checking") }),
    })
    const unsubOffline = await subscribeBoot()
    offlineChannels[0]!.onmessage({ phase: "bad_offline_frame" })
    expect(sendBeacon).not.toHaveBeenCalled()
    expect(getLastDesktopNativeBootBlockingState()).toEqual({
      probeReason: "corrupt_boot_snapshot",
      stallStage: "boot_channel",
    })
    onLine = true
    expect(getLastDesktopNativeBootBlockingState()).toEqual({
      probeReason: "corrupt_boot_snapshot",
      stallStage: "boot_channel",
    })
    unsubOffline()
  })

  it("freezes entry-time native blocking state and clears stale ipcFailureReason on retry allowReset", async () => {
    const { sendBeacon } = stubBeaconCollector()
    let onLine = false
    vi.stubGlobal("navigator", {
      get onLine() {
        return onLine
      },
      userAgent: "Mozilla/5.0",
      sendBeacon,
    })
    const channels: StubChannel[] = []
    stubTauriWindow({ appVersion: "0.1.120", channels })
    mockBootInvoke({
      listen: () => ({ registrationId: 50, snapshot: bootSnapshot("checking") }),
      retry: () => bootSnapshot("error", { retryable: true }),
    })

    // 1) Rust phase=error entered while offline freezes probeReason=offline even after coming back online.
    const unsub1 = await subscribeBoot()
    channels[0]!.onmessage(bootSnapshot("error", { retryable: true }))
    expect(sendBeacon).not.toHaveBeenCalled()
    expect(getLastDesktopNativeBootBlockingState()).toEqual({
      probeReason: "offline",
      stallStage: "native_boot",
    })
    onLine = true
    expect(getLastDesktopNativeBootBlockingState()).toEqual({
      probeReason: "offline",
      stallStage: "native_boot",
    })

    // 2) Retrying online transitions to checking (clearing state) then Rust error -> native_error.
    await retryDesktopRuntimeBootNative()
    expect(getLastDesktopNativeBootBlockingState()).toEqual({
      probeReason: "native_error",
      stallStage: "native_boot",
    })
    unsub1()

    // 3) Attempt 1 IPC timeout sets lastBootIpcFailureReason; Attempt 2 retry allowReset clears it so
    // a subsequent non-IPC Rust error never inherits Attempt 1's stale ipcFailureReason.
    resetDesktopRuntimeBootForTest()
    resetClientErrorTelemetryForTests()
    stubTauriWindow({ appVersion: "0.1.120", channel: false })
    mockBootInvoke({
      status: () => {
        throw new Error("IPC timed out while polling")
      },
      retry: () => bootSnapshot("error", { retryable: true }),
    })
    const unsub2 = await subscribeBoot()
    expect(getLastDesktopBootIpcFailureReason()).toBe("ipc_timeout")
    expect(getLastDesktopNativeBootBlockingState()).toEqual({
      probeReason: "ipc_timeout",
      stallStage: "boot_status_poll",
    })

    await retryDesktopRuntimeBootNative()
    expect(getLastDesktopBootIpcFailureReason()).toBeNull()
    expect(getLastDesktopNativeBootBlockingState()).toEqual({
      probeReason: "native_error",
      stallStage: "native_boot",
    })

    // 4) Retry IPC failure records boot_retry stage and clears cleanly on ready.
    mockBootInvoke({
      retry: () => {
        throw new Error("retry transport broken")
      },
    })
    await retryDesktopRuntimeBootNative()
    expect(getLastDesktopBootIpcFailureReason()).toBe("ipc_unknown")
    expect(getLastDesktopNativeBootBlockingState()).toEqual({
      probeReason: "ipc_unknown",
      stallStage: "boot_retry",
    })

    mockBootInvoke({ retry: () => bootSnapshot("ready") })
    await retryDesktopRuntimeBootNative()
    expect(getLastDesktopBootIpcFailureReason()).toBeNull()
    expect(getLastDesktopNativeBootBlockingState()).toBeNull()
    unsub2()
  })

  it("splits ui_retry messages and WAE fingerprints by blocking reason with zero-PII state", async () => {
    const { sendBeacon, readEvents } = stubBeaconCollector("AlookDesktop/26.12.3002")
    stubTauriWindow({ appVersion: "26.12.3002" })

    const cases = [
      {
        state: { stallStage: "bridge_verify", probeReason: "bridge_unavailable" },
        expectedMessage: "Desktop runtime boot retry (bridge_unavailable)",
        expectedBootDetail: "bridge_verify:bridge_unavailable",
      },
      {
        state: { stallStage: "local_discovery", probeReason: "offline" },
        expectedMessage: "Desktop runtime boot retry (offline)",
        expectedBootDetail: "local_discovery:offline",
      },
      {
        state: { stallStage: "boot_watchdog", ipcFailureReason: "ipc_timeout" as const },
        expectedMessage: "Desktop runtime boot retry (ipc_timeout)",
        expectedBootDetail: "boot_watchdog:ipc_timeout",
      },
      {
        state: undefined,
        expectedMessage: "Desktop runtime boot retry",
        expectedBootDetail: null,
      },
    ]

    const fingerprints = new Set<string>()
    for (const item of cases) {
      resetClientErrorTelemetryForTests()
      sendBeacon.mockClear()
      const message = formatDesktopBootRetryMessage(item.state)
      expect(message).toBe(item.expectedMessage)

      const emitted = reportDesktopBootClientError(message, {
        kind: "ui_retry",
        code: "ui_retry",
        force: true,
        ...(item.state ? { state: item.state } : {}),
      })
      expect(emitted).toBe(true)

      const events = await readEvents()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        kind: "ui_retry",
        code: "ui_retry",
        message: item.expectedMessage,
      })

      const parsed = parseApiClientErrorBatch({ events })
      expect(parsed.ok).toBe(true)
      if (parsed.ok) {
        const wae = toClientErrorWaeDataPoint(parsed.events[0]!)
        expect(wae.blobs[5]).toBe("ui_retry")
        expect(wae.blobs[9]).toBe("ui_retry")
        fingerprints.add(wae.blobs[7]!)
        if (item.expectedBootDetail) {
          expect(wae.blobs).toHaveLength(20)
          expect(wae.blobs.slice(13, 19)).toEqual(["", "", "", "", "", ""])
          expect(wae.blobs[19]).toBe(item.expectedBootDetail)
        } else {
          expect(wae.blobs).toHaveLength(13)
        }
      }
    }

    expect(fingerprints.size).toBe(cases.length)
  })
})
