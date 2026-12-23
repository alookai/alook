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

import { recordClientErrorBreadcrumb } from "@alook/shared/client-errors/collector"
import {
  formatBootByteProgress,
  getDesktopRuntimeBootSnapshot,
  normalizeBootSnapshot,
  reportDesktopBootClientError,
  resetDesktopRuntimeBootForTest,
  resolveBootCopy,
  resolveBootProgressScale,
  retryDesktopRuntimeBootNative,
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

    // Strictly monotonic scale across all boot phases: checking -> downloading -> verifying -> starting -> ready.
    const sequence = [
      resolveBootProgressScale("checking", 0, 100),
      resolveBootProgressScale("downloading", 0, 100),
      resolveBootProgressScale("downloading", 25, 100),
      resolveBootProgressScale("downloading", 50, 100),
      resolveBootProgressScale("downloading", 100, 100),
      resolveBootProgressScale("verifying", 100, 100),
      resolveBootProgressScale("starting", 100, 100),
      resolveBootProgressScale("ready", 100, 100),
    ]
    for (let i = 1; i < sequence.length; i += 1) {
      expect(sequence[i]).toBeGreaterThan(sequence[i - 1]!)
    }
    expect(resolveBootProgressScale("downloading", 100, 100)).toBeCloseTo(0.84, 5)
    expect(resolveBootProgressScale("verifying", 100, 100)).toBe(0.9)
    expect(resolveBootProgressScale("starting", 100, 100)).toBe(0.96)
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
    expect(resolveBootCopy({ phase: "error", offline: true })).toEqual({
      title: "Couldn’t finish setup.",
      detail: "You’re offline. Reconnect and try again.",
    })
    expect(resolveBootCopy({ phase: "error", offline: false })).toEqual({
      title: "Couldn’t finish setup.",
      detail: "Check your connection and try again.",
    })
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
      currentAsset: "runtime",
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
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("desktop_runtime_boot_retry", {
      bypassCachedSlot: true,
    })

    unsubscribe()
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("desktop_runtime_boot_unlisten", {
      registrationId: 17,
    })
  })

  it("fails open to ready on non-desktop or outdated native binary", async () => {
    mocks.isDesktop = false
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("ready")

    mocks.isDesktop = true
    mocks.tauriInvoke.mockRejectedValue(new Error("Command desktop_runtime_boot_listen not found"))
    const unsub = subscribeDesktopRuntimeBoot(() => {})
    await Promise.resolve()
    await Promise.resolve()
    expect(getDesktopRuntimeBootSnapshot().phase).toBe("ready")
    unsub()

    expect(normalizeBootSnapshot(null).phase).toBe("ready")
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
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("desktop_runtime_boot_retry", {
      bypassCachedSlot: true,
    })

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
})
