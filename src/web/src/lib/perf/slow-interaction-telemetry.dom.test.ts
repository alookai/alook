import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { captureAnalyticsBeaconEvents } from "@/test/analytics-test-helpers"
import {
  attachSlowInteractionTelemetry,
  MAX_SLOW_INTERACTION_MS,
  MAX_SLOW_INTERACTIONS_PER_SESSION,
  resetSlowInteractionTelemetryForTests,
  SLOW_INTERACTION_COOLDOWN_MS,
} from "./slow-interaction-telemetry"

type FakeEntry = {
  name: string
  duration: number
  startTime?: number
  interactionId?: number
  target?: { id?: string; textContent?: string }
}

describe("slow-interaction-telemetry (ui.slow_interaction)", () => {
  let analytics: ReturnType<typeof captureAnalyticsBeaconEvents>
  let observedCallback: ((list: { getEntries: () => FakeEntry[] }) => void) | null
  let observeMock: ReturnType<typeof vi.fn>
  let disconnectMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers()
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })
    window.history.replaceState({}, "", "/c/channels/srv_secret/ch_private")
    analytics = captureAnalyticsBeaconEvents()
    resetSlowInteractionTelemetryForTests()

    observedCallback = null
    observeMock = vi.fn()
    disconnectMock = vi.fn()

    class FakePerformanceObserver {
      static supportedEntryTypes = ["event", "long-animation-frame"]
      constructor(cb: (list: { getEntries: () => FakeEntry[] }) => void) {
        observedCallback = cb
      }
      observe = observeMock
      disconnect = disconnectMock
    }
    vi.stubGlobal("PerformanceObserver", FakePerformanceObserver)
  })

  afterEach(() => {
    analytics.restore()
    resetSlowInteractionTelemetryForTests()
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })
    window.history.replaceState({}, "", "/")
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const emitEntries = (entries: FakeEntry[]) => {
    observedCallback?.({ getEntries: () => entries })
  }

  it("records >=150ms discrete interactions, drops move/over without interactionId, and picks slowest entry in a batch", async () => {
    const detach = attachSlowInteractionTelemetry()
    expect(observeMock).toHaveBeenCalledWith({
      type: "event",
      durationThreshold: 150,
      buffered: false,
    })

    // Below threshold, interactionId === 0, or non-discrete move/over without interactionId -> ignored.
    emitEntries([
      { name: "click", duration: 120, interactionId: 1 },
      { name: "pointermove", duration: 240, interactionId: 0 },
      { name: "pointermove", duration: 260 },
      { name: "mousemove", duration: 310 },
      { name: "mouseover", duration: 280 },
    ])
    expect(await analytics.flushAndRead()).toEqual([])

    // Multi-event single-click batch -> selects the slowest valid discrete entry (420ms click, not 160ms pointerdown).
    emitEntries([
      { name: "pointerdown", duration: 160, interactionId: 2 },
      {
        name: "click",
        duration: 419.6,
        interactionId: 2,
        target: { id: "user-alice@example.com", textContent: "Private DM body" },
      },
      { name: "pointerup", duration: 185, interactionId: 2 },
    ])

    // Allowlisted discrete entry without interactionId (e.g. older WebKit) IS accepted.
    vi.advanceTimersByTime(SLOW_INTERACTION_COOLDOWN_MS + 10)
    emitEntries([{ name: "keydown", duration: 175 }])

    // Unknown interaction name with interactionId > 0 on public route -> sanitized to "other" + surface "public".
    vi.advanceTimersByTime(SLOW_INTERACTION_COOLDOWN_MS + 10)
    window.history.replaceState({}, "", "/pricing?email=secret@example.com")
    emitEntries([{ name: "custom_secret_selector", duration: 190, interactionId: 3 }])

    const events = await analytics.flushAndRead()
    expect(events).toHaveLength(3)
    expect(events[0]).toMatchObject({
      kind: "operation",
      name: "ui.slow_interaction",
      surface: "community",
      target: "click",
      outcome: "ok",
      durationMs: 420,
      value: 420,
    })
    expect(events[1]).toMatchObject({
      kind: "operation",
      name: "ui.slow_interaction",
      surface: "community",
      target: "keydown",
      outcome: "ok",
      durationMs: 175,
      value: 175,
    })
    expect(events[2]).toMatchObject({
      kind: "operation",
      name: "ui.slow_interaction",
      surface: "public",
      target: "other",
      outcome: "ok",
      durationMs: 190,
      value: 190,
    })
    for (const evt of events) {
      expect(parseAnalyticsEvent(evt)).not.toBeNull()
    }
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain("srv_secret")
    expect(serialized).not.toContain("ch_private")
    expect(serialized).not.toContain("alice@example.com")
    expect(serialized).not.toContain("Private DM body")
    expect(serialized).not.toContain("custom_secret_selector")

    detach()
    expect(disconnectMock).toHaveBeenCalledTimes(1)
  })

  it("enforces cooldown, per-session cap (auto-disconnect), consent opt-out, and hidden tab guard", async () => {
    const detach = attachSlowInteractionTelemetry()

    // Two batches inside the 1s cooldown window -> only 1 event emitted.
    emitEntries([{ name: "keydown", duration: 200, interactionId: 10 }])
    vi.advanceTimersByTime(200)
    emitEntries([{ name: "keydown", duration: 220, interactionId: 11 }])

    // Hidden tab -> ignored.
    vi.advanceTimersByTime(SLOW_INTERACTION_COOLDOWN_MS + 5)
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    })
    emitEntries([{ name: "click", duration: 300, interactionId: 12 }])
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })

    // Fill up to session cap -> auto-disconnects observer cleanly.
    for (let i = 0; i < MAX_SLOW_INTERACTIONS_PER_SESSION + 4; i += 1) {
      vi.advanceTimersByTime(SLOW_INTERACTION_COOLDOWN_MS + 5)
      emitEntries([{ name: "pointerdown", duration: 180, interactionId: 20 + i }])
    }

    const events = await analytics.flushAndRead()
    expect(events).toHaveLength(MAX_SLOW_INTERACTIONS_PER_SESSION)
    expect(disconnectMock).toHaveBeenCalledTimes(1)
    // Subsequent attach while already capped is a no-op.
    observeMock.mockClear()
    attachSlowInteractionTelemetry()()
    expect(observeMock).not.toHaveBeenCalled()
    detach()

    // Consent denied before attach -> never observes.
    resetSlowInteractionTelemetryForTests()
    observeMock.mockClear()
    disconnectMock.mockClear()
    document.cookie = "alook_analytics_consent=v1.denied; Path=/"
    const noopDetach = attachSlowInteractionTelemetry()
    expect(observeMock).not.toHaveBeenCalled()
    noopDetach()

    // Consent denied mid-session -> disconnects immediately and emits 0 events.
    document.cookie = "alook_analytics_consent=; Max-Age=0; Path=/"
    const liveDetach = attachSlowInteractionTelemetry()
    expect(observeMock).toHaveBeenCalledTimes(1)
    document.cookie = "alook_analytics_consent=v1.denied; Path=/"
    emitEntries([{ name: "click", duration: 250, interactionId: 99 }])
    expect(disconnectMock).toHaveBeenCalledTimes(1)
    expect(await analytics.flushAndRead()).toEqual([])
    liveDetach()
  })

  it("fails open cleanly when PerformanceObserver or event timing is unsupported or throws", () => {
    vi.stubGlobal("PerformanceObserver", undefined)
    expect(() => attachSlowInteractionTelemetry()()).not.toThrow()

    class UnsupportedObserver {
      static supportedEntryTypes = ["mark", "measure"]
      observe = vi.fn()
      disconnect = vi.fn()
    }
    vi.stubGlobal("PerformanceObserver", UnsupportedObserver)
    expect(() => attachSlowInteractionTelemetry()()).not.toThrow()

    const throwDisconnect = vi.fn()
    class ThrowingObserver {
      static supportedEntryTypes = ["event"]
      observe() {
        throw new TypeError("unsupported durationThreshold")
      }
      disconnect = throwDisconnect
    }
    vi.stubGlobal("PerformanceObserver", ThrowingObserver)
    expect(() => attachSlowInteractionTelemetry()()).not.toThrow()
    expect(throwDisconnect).toHaveBeenCalledTimes(1)
  })

  it("drops >=60s clock-skew spikes and visibility/freeze-crossing entries while keeping real slow events", async () => {
    const detach = attachSlowInteractionTelemetry()

    // Non-positive, non-finite, ceiling-boundary, Web 682,928ms, and iOS 86,400,000ms spikes MUST be dropped.
    emitEntries([
      { name: "keydown", duration: 0, interactionId: 101 },
      { name: "keydown", duration: -25, interactionId: 102 },
      { name: "keydown", duration: Number.NaN, interactionId: 103 },
      { name: "keydown", duration: Number.POSITIVE_INFINITY, interactionId: 104 },
      { name: "keydown", duration: MAX_SLOW_INTERACTION_MS, interactionId: 105 },
      { name: "keydown", duration: 682_928, interactionId: 106 },
      { name: "keydown", duration: 86_400_000, interactionId: 107 },
      { name: "keyup", duration: 86_400_000, interactionId: 108 },
    ])
    expect(await analytics.flushAndRead()).toEqual([])

    // Legitimate slow interactions (184ms, 2176ms) in foreground MUST still be reported.
    emitEntries([{ name: "keydown", duration: 184, interactionId: 109 }])
    vi.advanceTimersByTime(SLOW_INTERACTION_COOLDOWN_MS + 10)
    emitEntries([{ name: "click", duration: 2_176, interactionId: 110 }])

    // Background suspend + resume: an entry started before hide or spanning resume MUST be dropped.
    vi.advanceTimersByTime(SLOW_INTERACTION_COOLDOWN_MS + 10)
    const beforeHide = performance.now()
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    document.dispatchEvent(new Event("visibilitychange"))
    vi.advanceTimersByTime(12_000)
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    document.dispatchEvent(new Event("visibilitychange"))

    // Entry spanning background (with startTime) and entry without startTime spanning resume -> dropped.
    emitEntries([
      { name: "keydown", startTime: beforeHide - 5, duration: 12_250, interactionId: 111 },
      { name: "keyup", duration: 5_000, interactionId: 112 },
    ])
    // A fresh interaction after resuming foreground reports normally.
    vi.advanceTimersByTime(SLOW_INTERACTION_COOLDOWN_MS + 500)
    emitEntries([{ name: "click", startTime: performance.now() - 250, duration: 250, interactionId: 113 }])

    // freeze -> entry while STILL frozen (before resume, even with startTime > lastHiddenAt) MUST fail closed.
    vi.advanceTimersByTime(SLOW_INTERACTION_COOLDOWN_MS + 500)
    const beforeFreeze = performance.now()
    document.dispatchEvent(new Event("freeze"))
    vi.advanceTimersByTime(2_000)
    emitEntries([{ name: "keydown", startTime: performance.now() - 250, duration: 250, interactionId: 119 }])
    vi.advanceTimersByTime(6_000)
    document.dispatchEvent(new Event("resume"))
    emitEntries([
      { name: "keydown", startTime: beforeFreeze + 500, duration: 2_000, interactionId: 114 },
      { name: "keyup", duration: 3_000, interactionId: 115 },
    ])

    // pagehide -> pageshow without visibilitychange updates lastVisibleAt and still lets post-resume events through.
    vi.advanceTimersByTime(SLOW_INTERACTION_COOLDOWN_MS + 500)
    const beforePageHide = performance.now()
    window.dispatchEvent(new Event("pagehide"))
    vi.advanceTimersByTime(6_000)
    window.dispatchEvent(new Event("pageshow"))
    emitEntries([
      { name: "click", startTime: beforePageHide + 200, duration: 4_000, interactionId: 116 },
      { name: "keydown", duration: 2_500, interactionId: 117 },
    ])
    vi.advanceTimersByTime(SLOW_INTERACTION_COOLDOWN_MS + 500)
    emitEntries([{ name: "click", startTime: performance.now() - 210, duration: 210, interactionId: 118 }])

    // Same-ms visible -> freeze (lastHiddenAt === lastVisibleAt) MUST still fail closed via hiddenOrFrozen.
    vi.advanceTimersByTime(SLOW_INTERACTION_COOLDOWN_MS + 500)
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    document.dispatchEvent(new Event("visibilitychange"))
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    document.dispatchEvent(new Event("visibilitychange"))
    document.dispatchEvent(new Event("freeze"))
    emitEntries([{ name: "click", startTime: performance.now() + 10, duration: 240, interactionId: 120 }])
    document.dispatchEvent(new Event("resume"))

    const events = await analytics.flushAndRead()
    expect(events.map((e) => [e.target, e.durationMs])).toEqual([
      ["keydown", 184],
      ["click", 2176],
      ["click", 250],
      ["click", 210],
    ])
    detach()
  })
})
