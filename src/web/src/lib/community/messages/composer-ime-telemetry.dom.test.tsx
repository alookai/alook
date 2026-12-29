import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import {
  flushAnalyticsEvents,
  resetAnalyticsFoundationForTests,
} from "@/lib/analytics-foundation"
import { fireEvent, render } from "@/test/react-dom-harness"
import {
  MAX_COMPOSER_IME_LAG_EVENTS_PER_SESSION,
  resetComposerImeTelemetryForTests,
  useComposerImeTelemetry,
} from "./composer-ime-telemetry"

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

function ComposerImeProbe() {
  const ime = useComposerImeTelemetry()
  return (
    <div
      data-testid="composer-host"
      onCompositionStart={ime.onCompositionStart}
      onCompositionEnd={ime.onCompositionEnd}
    >
      <input data-testid="composer-input" />
    </div>
  )
}

describe("useComposerImeTelemetry (ui.composer_ime_lag)", () => {
  let sendBeacon: ReturnType<typeof vi.fn>
  let rafQueue: Map<number, () => void>
  let nextRafId: number
  let rafMock: ReturnType<typeof vi.fn>
  let cancelRafMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers()
    document.cookie = "alook_analytics_consent=; Max-Age=0; Path=/"
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })
    resetAnalyticsFoundationForTests()
    resetComposerImeTelemetryForTests()

    sendBeacon = vi.fn(() => true)
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      writable: true,
      value: sendBeacon,
    })

    rafQueue = new Map()
    nextRafId = 1
    rafMock = vi.fn((cb: () => void) => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    })
    cancelRafMock = vi.fn((id: number) => {
      rafQueue.delete(id)
    })
    vi.stubGlobal("requestAnimationFrame", rafMock)
    vi.stubGlobal("cancelAnimationFrame", cancelRafMock)
  })

  afterEach(() => {
    resetAnalyticsFoundationForTests()
    resetComposerImeTelemetryForTests()
    document.cookie = "alook_analytics_consent=; Max-Age=0; Path=/"
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const tickRaf = (advanceMs: number) => {
    vi.advanceTimersByTime(advanceMs)
    const entries = [...rafQueue.entries()]
    rafQueue.clear()
    for (const [, cb] of entries) cb()
  }

  it("does zero work on normal non-IME typing and ignores fast smooth IME composition (<=100ms)", () => {
    const view = render(<ComposerImeProbe />)
    const input = view.getByTestId("composer-input")

    // Normal non-IME typing schedules 0 rAFs and emits 0 events.
    fireEvent.keyDown(input, { key: "a" })
    fireEvent.input(input, { target: { value: "hello secret@example.com" } })
    expect(rafMock).not.toHaveBeenCalled()

    // Smooth 500ms CJK composition at ~16ms frames -> worstFrameMs <= 100ms -> 0 events.
    // cjk-fixture
    fireEvent.compositionStart(input, { data: "秘密消息" })
    for (let i = 0; i < 30; i += 1) tickRaf(16)
    vi.advanceTimersByTime(16)
    // cjk-fixture
    fireEvent.compositionEnd(input, { data: "秘密消息" })

    flushAnalyticsEvents()
    expect(sendBeacon).not.toHaveBeenCalled()
    expect(rafQueue.size).toBe(0)
    view.unmount()
  })

  it("emits schema-valid zero-PII ui.composer_ime_lag when worst composition frame exceeds 100ms", async () => {
    const view = render(<ComposerImeProbe />)
    const input = view.getByTestId("composer-input")

    fireEvent.compositionStart(input, { data: "private@example.com" })
    tickRaf(16)
    tickRaf(145)
    vi.advanceTimersByTime(20)
    fireEvent.compositionEnd(input, { data: "private@example.com" })

    flushAnalyticsEvents()
    const events = await readBeaconEvents(sendBeacon)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      kind: "operation",
      name: "ui.composer_ime_lag",
      surface: "composer",
      target: "ime",
      outcome: "ok",
      durationMs: 181,
      value: 145,
    })
    expect(parseAnalyticsEvent(events[0])).not.toBeNull()
    expect(JSON.stringify(events[0])).not.toContain("private@example.com")
    view.unmount()
  })

  it("enforces session cap, consent opt-out, visibilitychange/unmount/TTL teardown, and fail-open", async () => {
    const view = render(<ComposerImeProbe />)
    const input = view.getByTestId("composer-input")

    // Consent denied -> 0 rAFs and 0 events.
    document.cookie = "alook_analytics_consent=v1.denied; Path=/"
    fireEvent.compositionStart(input)
    expect(rafMock).not.toHaveBeenCalled()
    vi.advanceTimersByTime(180)
    fireEvent.compositionEnd(input)
    flushAnalyticsEvents()
    expect(sendBeacon).not.toHaveBeenCalled()

    // Re-enable consent -> visibilitychange hidden cancels active rAF cleanly.
    document.cookie = "alook_analytics_consent=; Max-Age=0; Path=/"
    fireEvent.compositionStart(input)
    expect(rafQueue.size).toBe(1)
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    })
    document.dispatchEvent(new Event("visibilitychange"))
    expect(rafQueue.size).toBe(0)
    expect(cancelRafMock).toHaveBeenCalled()
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })

    // 15s TTL ceiling cancels runaway rAF without emitting.
    fireEvent.compositionStart(input)
    tickRaf(15_500)
    expect(rafQueue.size).toBe(0)
    fireEvent.compositionEnd(input)
    flushAnalyticsEvents()
    expect(sendBeacon).not.toHaveBeenCalled()

    // Session cap stops emitting and stops scheduling rAF after MAX events.
    for (let i = 0; i < MAX_COMPOSER_IME_LAG_EVENTS_PER_SESSION + 3; i += 1) {
      fireEvent.compositionStart(input)
      vi.advanceTimersByTime(140)
      fireEvent.compositionEnd(input)
    }
    flushAnalyticsEvents()
    const cappedEvents = await readBeaconEvents(sendBeacon)
    expect(cappedEvents).toHaveLength(MAX_COMPOSER_IME_LAG_EVENTS_PER_SESSION)

    // Unmount during active composition cancels rAF cleanly.
    resetComposerImeTelemetryForTests()
    fireEvent.compositionStart(input)
    expect(rafQueue.size).toBe(1)
    view.unmount()
    expect(rafQueue.size).toBe(0)

    // Fail-open when requestAnimationFrame is unavailable.
    vi.stubGlobal("requestAnimationFrame", undefined)
    const fallbackView = render(<ComposerImeProbe />)
    expect(() => {
      fireEvent.compositionStart(fallbackView.getByTestId("composer-input"))
      fireEvent.compositionEnd(fallbackView.getByTestId("composer-input"))
    }).not.toThrow()
    fallbackView.unmount()
  })
})
