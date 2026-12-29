import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import {
  flushAnalyticsEvents,
  resetAnalyticsFoundationForTests,
} from "@/lib/analytics-foundation"
import {
  attachSlowInteractionTelemetry,
  MAX_SLOW_INTERACTIONS_PER_SESSION,
  resetSlowInteractionTelemetryForTests,
  SLOW_INTERACTION_COOLDOWN_MS,
} from "./slow-interaction-telemetry"

async function readBeaconEvents(
  sendBeacon: ReturnType<typeof vi.fn>,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = []
  for (const [, body] of sendBeacon.mock.calls) {
    const parsed = JSON.parse(await (body as Blob).text()) as {
      events: Array<Record<string, unknown>>
    }
    out.push(...parsed.events)
  }
  return out
}

type FakeEntry = {
  name: string
  duration: number
  interactionId?: number
  target?: { id?: string; textContent?: string }
}

describe("slow-interaction-telemetry (ui.slow_interaction)", () => {
  let sendBeacon: ReturnType<typeof vi.fn>
  let observedCallback: ((list: { getEntries: () => FakeEntry[] }) => void) | null
  let observeMock: ReturnType<typeof vi.fn>
  let disconnectMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers()
    document.cookie = "alook_analytics_consent=; Max-Age=0; Path=/"
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })
    window.history.replaceState({}, "", "/c/channels/srv_secret/ch_private")
    resetAnalyticsFoundationForTests()
    resetSlowInteractionTelemetryForTests()

    sendBeacon = vi.fn(() => true)
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      writable: true,
      value: sendBeacon,
    })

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
    resetAnalyticsFoundationForTests()
    resetSlowInteractionTelemetryForTests()
    document.cookie = "alook_analytics_consent=; Max-Age=0; Path=/"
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

  it("records >=150ms discrete interactions with coarse surface, allowlisted target, and 0 PII", async () => {
    const detach = attachSlowInteractionTelemetry()
    expect(observeMock).toHaveBeenCalledWith({
      type: "event",
      durationThreshold: 150,
      buffered: false,
    })

    // Below threshold or interactionId === 0 -> ignored.
    emitEntries([
      { name: "click", duration: 120, interactionId: 1 },
      { name: "pointermove", duration: 240, interactionId: 0 },
    ])

    // Slow click with sensitive DOM target -> emitted with 0 PII and coarse surface.
    emitEntries([
      {
        name: "click",
        duration: 214.6,
        interactionId: 2,
        target: { id: "user-alice@example.com", textContent: "Private DM body" },
      },
    ])

    // Unknown interaction name on public route -> sanitized to "other" + surface "public".
    vi.advanceTimersByTime(SLOW_INTERACTION_COOLDOWN_MS + 10)
    window.history.replaceState({}, "", "/pricing?email=secret@example.com")
    emitEntries([{ name: "custom_secret_selector", duration: 190, interactionId: 3 }])

    flushAnalyticsEvents()
    const events = await readBeaconEvents(sendBeacon)
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({
      kind: "operation",
      name: "ui.slow_interaction",
      surface: "community",
      target: "click",
      outcome: "ok",
      durationMs: 215,
      value: 215,
    })
    expect(events[1]).toMatchObject({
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

    // Same-window burst hits cooldown -> only 1 event emitted.
    emitEntries([
      { name: "keydown", duration: 200, interactionId: 10 },
      { name: "keydown", duration: 220, interactionId: 11 },
    ])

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

    flushAnalyticsEvents()
    const events = await readBeaconEvents(sendBeacon)
    expect(events).toHaveLength(MAX_SLOW_INTERACTIONS_PER_SESSION)
    expect(disconnectMock).toHaveBeenCalledTimes(1)
    detach()

    // Consent denied before attach -> never observes.
    resetSlowInteractionTelemetryForTests()
    observeMock.mockClear()
    disconnectMock.mockClear()
    sendBeacon.mockClear()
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
    flushAnalyticsEvents()
    expect(sendBeacon).not.toHaveBeenCalled()
    liveDetach()
  })

  it("fails open cleanly when PerformanceObserver or event timing is unsupported or throws", () => {
    // Missing PerformanceObserver
    vi.stubGlobal("PerformanceObserver", undefined)
    expect(() => attachSlowInteractionTelemetry()()).not.toThrow()

    // Unsupported entry type (e.g. older WebKit)
    class UnsupportedObserver {
      static supportedEntryTypes = ["mark", "measure"]
      observe = vi.fn()
      disconnect = vi.fn()
    }
    vi.stubGlobal("PerformanceObserver", UnsupportedObserver)
    expect(() => attachSlowInteractionTelemetry()()).not.toThrow()

    // observe() throws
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
})
