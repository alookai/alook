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

import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { resetClientErrorTelemetryForTests } from "@alook/shared/client-errors"
import { recordClientErrorBreadcrumb } from "@alook/shared/client-errors/collector"
import {
  noteNativeLifecycleState,
  notePageLifecycleFreeze,
  notePageLifecycleResume,
  resetBusinessSchemaLifecycleForTests,
} from "../business-schema-lifecycle"
import { WEB_BUILD_ID } from "../web-build"
import {
  classifyBootIpcError,
  formatBootByteProgress,
  getCachedDesktopShellVersion,
  getDesktopRuntimeBootSnapshot,
  getLastDesktopBootIpcFailureReason,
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

describe("desktop-runtime-boot store", () => {
  const createdChannels: StubChannel[] = []

  beforeEach(() => {
    mocks.isTauri = true
    mocks.isDesktop = true
    mocks.tauriInvoke.mockReset()
    createdChannels.length = 0
    resetClientErrorTelemetryForTests()
    resetDesktopRuntimeBootForTest()
    vi.stubGlobal("window", {
      location: { hostname: "alook.ai", pathname: "/c" },
      __TAURI__: {
        core: {
          Channel: class extends StubChannel {
            constructor() {
              super()
              createdChannels.push(this)
            }
          },
        },
      },
    })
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

    // Strictly monotonic scale across all boot phases: checking -> downloading (4..72%) -> verifying (76%) -> starting (80..95%, strictly < 100%) -> ready (100%).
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

    expect(resolveBootCopy({ phase: "checking", checkingRevealed: false })).toEqual({
      title: null,
      detail: null,
    })
    expect(resolveBootCopy({ phase: "checking", checkingRevealed: true })).toEqual({
      title: "Preparing Alook…",
      detail: null,
    })
    expect(resolveBootCopy({ phase: "downloading" })).toEqual({
      title: "Downloading components…",
      detail: null,
    })
    expect(resolveBootCopy({ phase: "verifying" })).toEqual({
      title: "Verifying installation…",
      detail: null,
    })
    expect(resolveBootCopy({ phase: "starting" })).toEqual({
      title: "Starting up…",
      detail: null,
    })
    expect(resolveBootCopy({ phase: "starting", startingStage: "start_local", startingElapsedMs: 0 })).toEqual({
      title: "Starting up…",
      detail: null,
    })
    expect(resolveBootCopy({ phase: "starting", startingStage: "start_local", startingElapsedMs: 2_499 })).toEqual({
      title: "Starting up…",
      detail: null,
    })
    expect(resolveBootCopy({ phase: "starting", startingStage: "start_local", startingElapsedMs: 2_500 })).toEqual({
      title: "Starting up…",
      detail: "Connecting to Alook…",
    })
    expect(resolveBootCopy({ phase: "starting", startingStage: "auto_pair", startingElapsedMs: 0 })).toEqual({
      title: "Starting up…",
      detail: "Setting up this computer…",
    })
    expect(resolveBootCopy({ phase: "starting", startingStage: "auto_pair", startingElapsedMs: 3_000 })).toEqual({
      title: "Starting up…",
      detail: "Checking installed tools…",
    })
    expect(resolveBootCopy({ phase: "starting", startingStage: "auto_pair", startingElapsedMs: 10_000 })).toEqual({
      title: "Starting up…",
      detail: "Almost ready — first-time setup can take a moment.",
    })
    expect(resolveBootCopy({ phase: "error", offline: true })).toEqual({
      title: "Couldn’t finish setup.",
      detail: "You’re offline. Reconnect and try again.",
    })
    expect(resolveBootCopy({ phase: "error", offline: false })).toEqual({
      title: "Couldn’t finish setup.",
      detail: "Check your connection and try again.",
    })

    expect(shouldShowBootProgressShimmer({ phase: "verifying" })).toBe(true)
    expect(shouldShowBootProgressShimmer({ phase: "starting" })).toBe(true)
    expect(shouldShowBootProgressShimmer({ phase: "downloading", totalBytes: null })).toBe(true)
    expect(shouldShowBootProgressShimmer({ phase: "downloading", totalBytes: 50_000_000 })).toBe(false)
    expect(shouldShowBootProgressShimmer({ phase: "starting", paused: true })).toBe(false)
    expect(shouldShowBootProgressShimmer({ phase: "error" })).toBe(false)
    expect(shouldShowBootProgressShimmer({ phase: "ready" })).toBe(false)
  })

  it("subscribes via Tauri Channel, collapses stray native starting to ready, streams updates, retries, and unlistens", async () => {
    mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "desktop_runtime_boot_listen") {
        return {
          registrationId: 17,
          snapshot: {
            phase: "downloading",
            downloadedBytes: 10_000_000,
            totalBytes: 50_000_000,
            currentAsset: "runtime",
            errorMessage: null,
            retryable: false,
          },
        }
      }
      if (cmd === "desktop_runtime_boot_retry") {
        return {
          phase: "checking",
          downloadedBytes: 0,
          totalBytes: null,
          currentAsset: null,
          errorMessage: null,
          retryable: false,
        }
      }
      if (cmd === "desktop_runtime_boot_unlisten") {
        return undefined
      }
      throw new Error(`unexpected ${cmd}`)
    })

    const listener = vi.fn()
    const unsubscribe = subscribeDesktopRuntimeBoot(listener)
    await Promise.resolve()
    await Promise.resolve()

    expect(createdChannels).toHaveLength(1)
    expect(getDesktopRuntimeBootSnapshot()).toMatchObject({
      phase: "downloading",
      downloadedBytes: 10_000_000,
      totalBytes: 50_000_000,
    })

    // Any stray native "starting" payload collapses safely to "ready" so Web localStage never hangs.
    expect(normalizeBootSnapshot({ phase: "starting" }).phase).toBe("ready")

    createdChannels[0]!.onmessage({
      phase: "error",
      downloadedBytes: 10_000_000,
      totalBytes: 50_000_000,
      currentAsset: "runtime",
      errorMessage: "Check your connection and try again.",
      retryable: true,
    })
    expect(getDesktopRuntimeBootSnapshot()).toMatchObject({
      phase: "error",
      retryable: true,
    })

    const retried = await retryDesktopRuntimeBootNative()
    expect(retried.phase).toBe("checking")
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("desktop_runtime_boot_retry")

    unsubscribe()
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("desktop_runtime_boot_unlisten", {
      registrationId: 17,
    })
  })

  it("fails open to incompatible shell on non-desktop or outdated native binary, and fails closed on corrupt snapshots", async () => {
    mocks.isDesktop = false
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("ready")
    expect(isDesktopRuntimeBootShellIncompatible()).toBe(false)

    mocks.isDesktop = true
    mocks.tauriInvoke.mockRejectedValue(new Error("Command desktop_runtime_boot_listen not found"))
    const unsub = subscribeDesktopRuntimeBoot(() => {})
    await Promise.resolve()
    await Promise.resolve()
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("ready")
    expect(isDesktopRuntimeBootShellIncompatible()).toBe(true)
    unsub()

    // Corrupt / malformed / unknown snapshots must NEVER silently normalize into ready!
    expect(normalizeBootSnapshot(null)).toMatchObject({ phase: "error", retryable: true })
    expect(normalizeBootSnapshot("bad")).toMatchObject({ phase: "error", retryable: true })
    expect(normalizeBootSnapshot([])).toMatchObject({ phase: "error", retryable: true })
    expect(normalizeBootSnapshot({})).toMatchObject({ phase: "error", retryable: true })
    expect(normalizeBootSnapshot({ phase: "unknown_phase" })).toMatchObject({ phase: "error", retryable: true })
  })

  it("transitions synchronously to checking on retry, preserves newer channel updates, and falls back to error on invoke failure", async () => {
    let resolveRetry: ((value: unknown) => void) | null = null
    mocks.tauriInvoke.mockImplementation((cmd: string) => {
      if (cmd === "desktop_runtime_boot_listen") {
        return Promise.resolve({
          registrationId: 21,
          snapshot: {
            phase: "ready",
            downloadedBytes: 0,
            totalBytes: null,
            currentAsset: null,
            errorMessage: null,
            retryable: false,
          },
        })
      }
      if (cmd === "desktop_runtime_boot_retry") {
        return new Promise((resolve) => {
          resolveRetry = resolve
        })
      }
      return Promise.resolve(undefined)
    })

    const listener = vi.fn()
    const unsubscribe = subscribeDesktopRuntimeBoot(listener)
    await Promise.resolve()
    await Promise.resolve()
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("ready")

    // Calling retry must synchronously leave "ready" -> "checking" BEFORE the invoke resolves.
    const retryPromise = retryDesktopRuntimeBootNative()
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("checking")
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("desktop_runtime_boot_retry")

    // If the channel advances to downloading before the invoke returns checking, do not regress.
    createdChannels[0]!.onmessage({
      phase: "downloading",
      downloadedBytes: 4_000_000,
      totalBytes: 20_000_000,
      currentAsset: "runtime",
      errorMessage: null,
      retryable: false,
    })
    resolveRetry!({
      phase: "checking",
      downloadedBytes: 0,
      totalBytes: null,
      currentAsset: null,
      errorMessage: null,
      retryable: false,
    })
    const settled = await retryPromise
    expect(settled.phase).toBe("downloading")
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("downloading")

    // When retry invoke rejects with a non-outdated error, fall back to a retryable error snapshot.
    mocks.tauriInvoke.mockRejectedValueOnce(new Error("transport closed"))
    const failed = await retryDesktopRuntimeBootNative()
    expect(failed).toMatchObject({
      phase: "error",
      retryable: true,
      errorMessage: "Check your connection and try again.",
    })
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("error")

    // When retry invoke rejects with an outdated native error, fail open cleanly to ready.
    mocks.tauriInvoke.mockRejectedValueOnce(new Error("Command desktop_runtime_boot_retry not found"))
    const outdated = await retryDesktopRuntimeBootNative()
    expect(outdated.phase).toBe("ready")
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("ready")

    unsubscribe()
  })

  it("polls status until terminal when listen degrades and rejects stale registration snapshots overwriting terminal state", async () => {
    // 1) Stale desktop_runtime_boot_listen registration snapshot must NOT overwrite a newer terminal channel state.
    let resolveListen!: (value: unknown) => void
    mocks.tauriInvoke.mockImplementation((cmd: string) => {
      if (cmd === "desktop_runtime_boot_listen") {
        return new Promise((resolve) => {
          resolveListen = resolve
        })
      }
      return Promise.resolve(undefined)
    })

    const unsub1 = subscribeDesktopRuntimeBoot(() => {})
    expect(createdChannels).toHaveLength(1)
    createdChannels[0]!.onmessage({
      phase: "ready",
      downloadedBytes: 50_000_000,
      totalBytes: 50_000_000,
      currentAsset: null,
      errorMessage: null,
      retryable: false,
    })
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("ready")

    // Late registration response carrying an older "downloading" snapshot is ignored.
    resolveListen({
      registrationId: 31,
      snapshot: {
        phase: "downloading",
        downloadedBytes: 5_000_000,
        totalBytes: 50_000_000,
        currentAsset: "runtime",
        errorMessage: null,
        retryable: false,
      },
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("ready")
    unsub1()

    // 2) Listen failure degrades into bounded polling until terminal ("ready").
    resetDesktopRuntimeBootForTest()
    vi.useFakeTimers()
    let statusCalls = 0
    mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "desktop_runtime_boot_listen") {
        throw new Error("channel registration failed")
      }
      if (cmd === "desktop_runtime_boot_status") {
        statusCalls += 1
        if (statusCalls === 1) {
          return {
            phase: "downloading",
            downloadedBytes: 15_000_000,
            totalBytes: 50_000_000,
            currentAsset: "runtime",
            errorMessage: null,
            retryable: false,
          }
        }
        if (statusCalls === 2) {
          // Simulate mirror fallback byte drop -> store keeps monotonic high-water mark (15M).
          return {
            phase: "downloading",
            downloadedBytes: 3_000_000,
            totalBytes: 50_000_000,
            currentAsset: "runtime",
            errorMessage: null,
            retryable: false,
          }
        }
        return {
          phase: "ready",
          downloadedBytes: 50_000_000,
          totalBytes: 50_000_000,
          currentAsset: null,
          errorMessage: null,
          retryable: false,
        }
      }
      return undefined
    })

    const unsub2 = subscribeDesktopRuntimeBoot(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(getDesktopRuntimeBootSnapshot()).toMatchObject({
      phase: "downloading",
      downloadedBytes: 15_000_000,
    })

    await vi.advanceTimersByTimeAsync(250)
    // Monotonic high-water mark prevents mirror fallback from jumping progress backward.
    expect(getDesktopRuntimeBootSnapshot()).toMatchObject({
      phase: "downloading",
      downloadedBytes: 15_000_000,
    })

    await vi.advanceTimersByTimeAsync(250)
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("ready")
    const terminalCalls = statusCalls
    await vi.advanceTimersByTimeAsync(1_000)
    // Polling stops immediately once terminal.
    expect(statusCalls).toBe(terminalCalls)
    unsub2()
  })

  it("settles silent Channel drop and hung status polls to retryable error after 120s watchdog", async () => {
    vi.useFakeTimers()

    // 1) Silent Channel drop while in downloading -> watchdog settles to retryable error after 120s.
    mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "desktop_runtime_boot_listen") {
        return {
          registrationId: 41,
          snapshot: {
            phase: "downloading",
            downloadedBytes: 12_000_000,
            totalBytes: 50_000_000,
            currentAsset: "runtime",
            errorMessage: null,
            retryable: false,
          },
        }
      }
      return undefined
    })

    const unsubDrop = subscribeDesktopRuntimeBoot(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("downloading")

    await vi.advanceTimersByTimeAsync(119_000)
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("downloading")

    await vi.advanceTimersByTimeAsync(1_000)
    expect(getDesktopRuntimeBootSnapshot()).toMatchObject({
      phase: "error",
      retryable: true,
      errorMessage: "Check your connection and try again.",
    })
    unsubDrop()

    // 2) Hung desktop_runtime_boot_status invoke when Channel is absent -> watchdog settles after 120s.
    resetDesktopRuntimeBootForTest()
    vi.stubGlobal("window", { location: { hostname: "alook.ai", pathname: "/c" }, __TAURI__: {} })
    mocks.tauriInvoke.mockImplementation((cmd: string) => {
      if (cmd === "desktop_runtime_boot_status") {
        return new Promise(() => {})
      }
      return Promise.resolve(undefined)
    })

    const unsubHung = subscribeDesktopRuntimeBoot(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("checking")

    await vi.advanceTimersByTimeAsync(120_000)
    expect(getDesktopRuntimeBootSnapshot()).toMatchObject({
      phase: "error",
      retryable: true,
      errorMessage: "Check your connection and try again.",
    })
    unsubHung()
  })

  it("degrades cleanly to ready on non-IPC window.__TAURI__ stub without blocking /c", async () => {
    vi.stubGlobal("window", { location: { hostname: "alook.ai", pathname: "/c" }, __TAURI__: {} })
    mocks.tauriInvoke.mockRejectedValue(new Error("window.__TAURI__.core.invoke not available"))

    const unsub = subscribeDesktopRuntimeBoot(() => {})
    await Promise.resolve()
    await Promise.resolve()

    expect(getDesktopRuntimeBootSnapshot().phase).toBe("ready")
    unsub()
  })

  it("excludes global breadcrumbs from boot client-errors reports so synthetic PII never leaks", async () => {
    const sentBlobs: Blob[] = []
    vi.stubGlobal("navigator", {
      userAgent: "AlookDesktop/0.1.115",
      onLine: true,
      sendBeacon: (_url: string, data: BodyInit | null | undefined) => {
        if (data instanceof Blob) sentBlobs.push(data)
        return true
      },
    })

    // Seed synthetic PII path & token into global breadcrumbs before emitting a boot error.
    recordClientErrorBreadcrumb("/Users/alice/secret/cmk_SECRET_123")

    const emitted = reportDesktopBootClientError("Desktop auto-pair failed (pair_request_failed)", {
      kind: "native_boot_failed",
      code: "native_boot_failed",
      state: { endpoint: "/api/community/machines/pair" },
      force: true,
    })
    expect(emitted).toBe(true)
    expect(sentBlobs).toHaveLength(1)

    const rawBody = await sentBlobs[0]!.text()
    const parsed = JSON.parse(rawBody) as {
      events: Array<{ code?: string; kind?: string; breadcrumbs?: string[] }>
    }
    expect(parsed.events[0]?.kind).toBe("native_boot_failed")
    expect(parsed.events[0]?.code).toBe("native_boot_failed")
    expect(parsed.events[0]?.breadcrumbs ?? []).toEqual([])
    expect(rawBody).not.toContain("alice")
    expect(rawBody).not.toContain("Users")
    expect(rawBody).not.toContain("cmk_")
    expect(rawBody).not.toContain("SECRET_123")
    expect(rawBody).not.toContain("secret")
  })

  it("emits ONE unified low-severity boot_timing event with pure numeric/enum bootTotalMs + bootKind + daemon receipt fields and zero breadcrumbs or PII", async () => {
    const sentBlobs: Blob[] = []
    vi.stubGlobal("navigator", {
      userAgent: "AlookDesktop/0.1.115",
      onLine: true,
      sendBeacon: (_url: string, data: BodyInit | null | undefined) => {
        if (data instanceof Blob) sentBlobs.push(data)
        return true
      },
    })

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
    expect(sentBlobs).toHaveLength(1)

    const rawBody = await sentBlobs[0]!.text()
    const parsed = JSON.parse(rawBody) as {
      events: Array<{
        kind?: string
        code?: string
        boundary?: string
        breadcrumbs?: string[]
        state?: Record<string, unknown>
      }>
    }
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
    expect(rawBody).not.toContain("alice")
    expect(rawBody).not.toContain("C:\\")
    expect(rawBody).not.toContain("cmt_")
    expect(rawBody).not.toContain("SECRET_999")
  })

  it("P1-3: coalesces concurrent retryDesktopRuntimeBootNative() calls without resetting downloading progress or invoking dual native retries", async () => {
    let resolveRetry: ((value: unknown) => void) | null = null
    let retryInvokes = 0
    mocks.tauriInvoke.mockImplementation((cmd: string) => {
      if (cmd === "desktop_runtime_boot_listen") {
        return Promise.resolve({
          registrationId: 31,
          snapshot: { phase: "error", downloadedBytes: 0, totalBytes: null, errorMessage: "Network lost", retryable: true },
        })
      }
      if (cmd === "desktop_runtime_boot_retry") {
        retryInvokes += 1
        return new Promise((resolve) => {
          resolveRetry = resolve
        })
      }
      return Promise.resolve(undefined)
    })

    const unsub = subscribeDesktopRuntimeBoot(() => {})
    await Promise.resolve()
    await Promise.resolve()

    const first = retryDesktopRuntimeBootNative()
    // Progress starts streaming over the channel while the retry IPC is still in flight.
    createdChannels[0]!.onmessage({
      phase: "downloading",
      downloadedBytes: 8_000_000,
      totalBytes: 20_000_000,
      errorMessage: null,
      retryable: false,
    })
    // Concurrent double-click / online event MUST coalesce without resetting progress back to checking (0%)!
    const second = retryDesktopRuntimeBootNative()
    expect(second).toBe(first)
    expect(retryInvokes).toBe(1)
    expect(getDesktopRuntimeBootSnapshot()).toMatchObject({
      phase: "downloading",
      downloadedBytes: 8_000_000,
      totalBytes: 20_000_000,
    })

    resolveRetry!({ phase: "checking", downloadedBytes: 0, totalBytes: null, errorMessage: null, retryable: false })
    const [res1, res2] = await Promise.all([first, second])
    expect(res1.phase).toBe("downloading")
    expect(res2.phase).toBe("downloading")
    expect(retryInvokes).toBe(1)
    unsub()
  })

  it("R2 P1 #2: clears retryInFlight on 120s watchdog timeout so subsequent retries run cleanly and late hung settlements are ignored", async () => {
    vi.useFakeTimers()
    try {
      const resolvers: Array<(value: unknown) => void> = []
      let retryInvokes = 0
      mocks.tauriInvoke.mockImplementation((cmd: string) => {
        if (cmd === "desktop_runtime_boot_listen") {
          return Promise.resolve({
            registrationId: 41,
            snapshot: { phase: "error", downloadedBytes: 0, totalBytes: null, errorMessage: "Network lost", retryable: true },
          })
        }
        if (cmd === "desktop_runtime_boot_retry") {
          retryInvokes += 1
          return new Promise((resolve) => {
            resolvers.push(resolve)
          })
        }
        return Promise.resolve(undefined)
      })

      const unsub = subscribeDesktopRuntimeBoot(() => {})
      await Promise.resolve()
      await Promise.resolve()

      // First retry hangs until 120s watchdog fires -> transitions to error and clears retryInFlight!
      const hungRetry = retryDesktopRuntimeBootNative()
      expect(retryInvokes).toBe(1)
      expect(getDesktopRuntimeBootSnapshot().phase).toBe("checking")

      await vi.advanceTimersByTimeAsync(120_000)
      expect(getDesktopRuntimeBootSnapshot()).toMatchObject({ phase: "error", retryable: true })

      // Second retry MUST NOT coalesce onto the hung promise; it must invoke a fresh native retry.
      const freshRetry = retryDesktopRuntimeBootNative()
      expect(freshRetry).not.toBe(hungRetry)
      expect(retryInvokes).toBe(2)

      // Advance fresh retry to downloading via channel, then settle the old hung retry late -> MUST be ignored!
      createdChannels[0]!.onmessage({
        phase: "downloading",
        downloadedBytes: 5_000_000,
        totalBytes: 10_000_000,
        errorMessage: null,
        retryable: false,
      })
      resolvers[0]!({ phase: "error", downloadedBytes: 0, totalBytes: null, errorMessage: "Stale error", retryable: true })
      await hungRetry
      expect(getDesktopRuntimeBootSnapshot()).toMatchObject({
        phase: "downloading",
        downloadedBytes: 5_000_000,
        totalBytes: 10_000_000,
      })

      resolvers[1]!({ phase: "ready", downloadedBytes: 10_000_000, totalBytes: 10_000_000, errorMessage: null, retryable: false })
      await freshRetry
      expect(getDesktopRuntimeBootSnapshot().phase).toBe("downloading")
      unsub()
    } finally {
      vi.useRealTimers()
    }
  })

  it("reads shellVersion synchronously from __ALOOK_NATIVE_RUNTIME__, falls back once to __TAURI__.app.getVersion(), and merges it into boot telemetry", async () => {
    const sendBeacon = vi.fn((_url: string, _data?: BodyInit | null) => true)
    vi.stubGlobal("navigator", { onLine: true, userAgent: "Mozilla/5.0", sendBeacon })

    // 1) Sync injected descriptor path
    vi.stubGlobal("window", {
      location: { hostname: "alook.ai", pathname: "/c" },
      __ALOOK_NATIVE_RUNTIME__: { platform: "macos", appVersion: "0.1.116" },
      __TAURI__: { app: { getVersion: vi.fn(async () => "0.1.999") } },
    })
    expect(getCachedDesktopShellVersion()).toBe("0.1.116")
    primeDesktopShellVersion()
    expect(
      (window as unknown as { __TAURI__: { app: { getVersion: ReturnType<typeof vi.fn> } } }).__TAURI__.app.getVersion,
    ).not.toHaveBeenCalled()

    expect(
      reportDesktopBootClientError("Desktop runtime boot retry", {
        kind: "ui_retry",
        code: "ui_retry",
        force: true,
      }),
    ).toBe(true)
    const syncBlob = sendBeacon.mock.calls.at(-1)?.[1] as Blob
    const syncJson = JSON.parse(await syncBlob.text()) as { events: Array<{ state?: Record<string, unknown> }> }
    expect(syncJson.events[0]?.state?.shellVersion).toBe("0.1.116")

    // 2) Async fallback when descriptor appVersion is absent (older shell)
    resetDesktopRuntimeBootForTest()
    const getVersion = vi.fn(async () => "0.1.114")
    vi.stubGlobal("window", {
      location: { hostname: "alook.ai", pathname: "/c" },
      __ALOOK_NATIVE_RUNTIME__: { platform: "macos" },
      __TAURI__: { app: { getVersion } },
    })
    expect(getCachedDesktopShellVersion()).toBeUndefined()
    primeDesktopShellVersion()
    primeDesktopShellVersion()
    await Promise.resolve()
    await Promise.resolve()
    expect(getVersion).toHaveBeenCalledTimes(1)
    expect(getCachedDesktopShellVersion()).toBe("0.1.114")

    // 3) ACL rejection on getVersion() is swallowed silently
    resetDesktopRuntimeBootForTest()
    vi.stubGlobal("window", {
      location: { hostname: "alook.ai", pathname: "/c" },
      __TAURI__: { app: { getVersion: vi.fn(async () => { throw new Error("not allowed by ACL") }) } },
    })
    primeDesktopShellVersion()
    await Promise.resolve()
    await Promise.resolve()
    expect(getCachedDesktopShellVersion()).toBeUndefined()
  })

  it("classifies boot IPC errors cleanly, emits zero-PII native_boot_failed events, and clears lastBootIpcFailureReason on ready", async () => {
    expect(classifyBootIpcError(new Error("Command desktop_runtime_boot_listen not allowed by ACL"))).toBe("ipc_acl_denied")
    expect(classifyBootIpcError("Command not allowed on any window")).toBe("ipc_acl_denied")
    expect(classifyBootIpcError(new Error("Command desktop_runtime_boot_status not found"))).toBe("ipc_command_not_found")
    expect(classifyBootIpcError(new Error("IPC request timed out"))).toBe("ipc_timeout")
    expect(classifyBootIpcError(new Error("Transport broke at /Users/alice/secret token=cmt_123456"))).toBe("ipc_unknown")

    const sendBeacon = vi.fn((_url: string, _data?: BodyInit | null) => true)
    vi.stubGlobal("navigator", { onLine: true, userAgent: "Mozilla/5.0", sendBeacon })
    vi.stubGlobal("window", {
      location: { hostname: "alook.ai", pathname: "/c" },
      __ALOOK_NATIVE_RUNTIME__: { platform: "macos", appVersion: "0.1.116" },
      __TAURI__: {
        core: {
          Channel: class extends StubChannel {
            constructor() {
              super()
              createdChannels.push(this)
            }
          },
        },
      },
    })

    mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "desktop_runtime_boot_listen") {
        throw new Error("Unexpected IPC failure at /Users/alice/private/path secret=cmk_99999")
      }
      if (cmd === "desktop_runtime_boot_status") {
        throw new Error("Status request timed out while reading /Users/alice/file")
      }
      return undefined
    })

    const unsub = subscribeDesktopRuntimeBoot(() => {})
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(getLastDesktopBootIpcFailureReason()).toBe("ipc_timeout")
    expect(sendBeacon.mock.calls.length).toBeGreaterThanOrEqual(2)
    const payloads = await Promise.all(
      sendBeacon.mock.calls.map(async (call) => {
        const text = await (call[1] as Blob).text()
        return { text, json: JSON.parse(text) as { events: Array<Record<string, unknown>> } }
      }),
    )
    for (const payload of payloads) {
      expect(payload.text).not.toContain("/Users/alice")
      expect(payload.text).not.toContain("cmk_99999")
    }
    const events = payloads.flatMap((p) => p.json.events)
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "native_boot_failed",
        boundary: "desktop_runtime_boot",
        code: "ipc_unknown",
        message: "Desktop runtime boot IPC failed",
        breadcrumbs: [],
        stack: [],
        state: expect.objectContaining({
          shellVersion: "0.1.116",
          ipcFailureReason: "ipc_unknown",
        }),
      }),
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "native_boot_failed",
        boundary: "desktop_runtime_boot",
        code: "ipc_timeout",
        state: expect.objectContaining({
          shellVersion: "0.1.116",
          ipcFailureReason: "ipc_timeout",
        }),
      }),
    )

    // Transitioning to ready clears lastBootIpcFailureReason.
    mocks.tauriInvoke.mockResolvedValueOnce({
      phase: "ready",
      downloadedBytes: 0,
      totalBytes: null,
      errorMessage: null,
      retryable: false,
    })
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

    vi.stubGlobal("window", Object.assign(windowEvents, {
      location: { href: "https://alook.ai/c/channels/s1/c1", origin: "https://alook.ai", replace, reload },
      history: { state: null, replaceState: vi.fn() },
    }))
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
      removeItem: (key: string) => { storage.delete(key) },
    })
    vi.stubGlobal("navigator", {
      get onLine() { return onLine },
      serviceWorker: { getRegistration: vi.fn(async () => ({ unregister })), register },
    })
    vi.stubGlobal("fetch", fetchMock)

    try {
      // 1) Same build without waiting SW returns false
      expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(false)
      expect(replace).not.toHaveBeenCalled()
      expect(reload).not.toHaveBeenCalled()

      // 2) Offline / frozen / suspended short-circuit without fetching
      fetchMock.mockClear()
      onLine = false
      expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(false)
      expect(fetchMock).not.toHaveBeenCalled()
      onLine = true

      notePageLifecycleFreeze()
      expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(false)
      expect(fetchMock).not.toHaveBeenCalled()
      notePageLifecycleResume()

      noteNativeLifecycleState("suspended")
      expect(await reloadIfNewerDocumentAvailable(2_000)).toBe(false)
      expect(fetchMock).not.toHaveBeenCalled()
      noteNativeLifecycleState("resumed")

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
      resetDesktopRuntimeBootForTest()
      resetBusinessSchemaLifecycleForTests()
      storage.clear()
      reload.mockClear()
      liveReply = { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID }
      const postMessage = vi.fn()
      vi.stubGlobal("navigator", {
        onLine: true,
        serviceWorker: {
          getRegistration: vi.fn(async () => ({ waiting: { postMessage }, unregister })),
          register,
        },
      })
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
      resetDesktopRuntimeBootForTest()
      resetBusinessSchemaLifecycleForTests()
      storage.clear()
      vi.stubGlobal("navigator", {
        onLine: true,
        serviceWorker: {
          getRegistration: vi.fn(async () => ({ unregister })),
          register,
        },
      })
      fetchMock.mockImplementationOnce(() => new Promise<Response>(() => {}))
      const pending = reloadIfNewerDocumentAvailable(5_000)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(await pending).toBe(false)
    } finally {
      resetBusinessSchemaLifecycleForTests()
      vi.useRealTimers()
    }
  })

  it("distinguishes ipc_watchdog_timeout vs ipc_poll_timeout (N-1 safe ipcFailureReason) and resets poll inactivity timer on byte progress up to 1260s cap", async () => {
    vi.useFakeTimers()
    const sendBeacon = vi.fn((_url: string, _data?: BodyInit | null) => true)
    try {
      // 1) Channel watchdog timeout emits ipc_watchdog_timeout + stallStage=boot_watchdog + elapsedMs while keeping ipcFailureReason=ipc_timeout.
      resetDesktopRuntimeBootForTest()
      vi.stubGlobal("navigator", { onLine: true, sendBeacon })
      const channels: StubChannel[] = []
      vi.stubGlobal("window", {
        location: { hostname: "alook.ai", pathname: "/c" },
        __ALOOK_NATIVE_RUNTIME__: { platform: "macos", appVersion: "0.1.120" },
        __TAURI__: {
          core: {
            Channel: class extends StubChannel {
              constructor() {
                super()
                channels.push(this)
              }
            },
          },
        },
      })
      mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "desktop_runtime_boot_listen") {
          return {
            registrationId: 1,
            snapshot: { phase: "downloading", downloadedBytes: 100, totalBytes: 1000, errorMessage: null, retryable: false },
          }
        }
        return undefined
      })

      const unsub1 = subscribeDesktopRuntimeBoot(() => {})
      await vi.advanceTimersByTimeAsync(0)
      sendBeacon.mockClear()
      await vi.advanceTimersByTimeAsync(120_000)

      expect(getDesktopRuntimeBootSnapshot().phase).toBe("error")
      expect(getLastDesktopBootIpcFailureReason()).toBe("ipc_timeout")
      const wdPayloads = await Promise.all(
        sendBeacon.mock.calls.map(async (call) => JSON.parse(await (call[1] as Blob).text()) as { events: Array<Record<string, unknown>> }),
      )
      expect(wdPayloads.flatMap((p) => p.events)).toContainEqual(
        expect.objectContaining({
          kind: "native_boot_failed",
          code: "ipc_watchdog_timeout",
          message: "Desktop runtime boot watchdog timed out",
          state: expect.objectContaining({
            ipcFailureReason: "ipc_timeout",
            stallStage: "boot_watchdog",
            elapsedMs: 120_000,
          }),
        }),
      )
      unsub1()

      // 2) Status polling resets its 120s inactivity timer when downloadedBytes advances past 120s, then fires ipc_poll_timeout after 120s of inactivity.
      resetDesktopRuntimeBootForTest()
      sendBeacon.mockClear()
      vi.stubGlobal("window", {
        location: { hostname: "alook.ai", pathname: "/c" },
        __ALOOK_NATIVE_RUNTIME__: { platform: "macos", appVersion: "0.1.120" },
        __TAURI__: { core: {} },
      })
      let polledBytes = 100
      let freezeAt = 160_000
      const startMs = Date.now()
      mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "desktop_runtime_boot_status") {
          if (Date.now() - startMs < freezeAt) polledBytes += 10
          return { phase: "downloading", downloadedBytes: polledBytes, totalBytes: 10_000_000, errorMessage: null, retryable: false }
        }
        return undefined
      })

      const unsub2 = subscribeDesktopRuntimeBoot(() => {})
      await vi.advanceTimersByTimeAsync(160_000)
      expect(getDesktopRuntimeBootSnapshot().phase).toBe("downloading")

      await vi.advanceTimersByTimeAsync(119_500)
      expect(getDesktopRuntimeBootSnapshot().phase).toBe("downloading")
      await vi.advanceTimersByTimeAsync(1_000)
      expect(getDesktopRuntimeBootSnapshot().phase).toBe("error")
      expect(getLastDesktopBootIpcFailureReason()).toBe("ipc_timeout")

      const pollPayloads = await Promise.all(
        sendBeacon.mock.calls.map(async (call) => JSON.parse(await (call[1] as Blob).text()) as { events: Array<Record<string, unknown>> }),
      )
      expect(pollPayloads.flatMap((p) => p.events)).toContainEqual(
        expect.objectContaining({
          kind: "native_boot_failed",
          code: "ipc_poll_timeout",
          message: "Desktop runtime boot status poll timed out",
          state: expect.objectContaining({
            ipcFailureReason: "ipc_timeout",
            stallStage: "boot_status_poll",
            elapsedMs: expect.any(Number),
          }),
        }),
      )
      unsub2()

      // 3) Overall 1260s wall cap terminates polling even when bytes continuously advance.
      resetDesktopRuntimeBootForTest()
      sendBeacon.mockClear()
      polledBytes = 100
      freezeAt = 2_000_000
      const wallStart = Date.now()
      mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "desktop_runtime_boot_status") {
          polledBytes += 50
          return { phase: "downloading", downloadedBytes: polledBytes, totalBytes: 999_999_999, errorMessage: null, retryable: false }
        }
        return undefined
      })
      const unsub3 = subscribeDesktopRuntimeBoot(() => {})
      await vi.advanceTimersByTimeAsync(1_259_500)
      expect(getDesktopRuntimeBootSnapshot().phase).toBe("downloading")
      await vi.advanceTimersByTimeAsync(1_000)
      expect(getDesktopRuntimeBootSnapshot().phase).toBe("error")
      expect(Date.now() - wallStart).toBeGreaterThanOrEqual(1_260_000)
      unsub3()
    } finally {
      resetDesktopRuntimeBootForTest()
      vi.useRealTimers()
    }
  })
})
