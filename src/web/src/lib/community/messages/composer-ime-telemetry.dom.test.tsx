import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { captureAnalyticsBeaconEvents, stubFakeRafQueue } from "@/test/analytics-test-helpers"
import { fireEvent, render } from "@/test/react-dom-harness"
import {
  MAX_COMPOSER_IME_LAG_EVENTS_PER_SESSION,
  resetComposerImeTelemetryForTests,
  useComposerImeTelemetry,
} from "./composer-ime-telemetry"

function ComposerImeProbe() {
  const ime = useComposerImeTelemetry()
  return (
    <div
      data-testid="composer-host"
      onCompositionStart={ime.onCompositionStart}
      onCompositionEnd={ime.onCompositionEnd}
      onBlur={ime.onBlur}
    >
      <input data-testid="composer-input" />
    </div>
  )
}

describe("useComposerImeTelemetry (ui.composer_ime_lag)", () => {
  let analytics: ReturnType<typeof captureAnalyticsBeaconEvents>
  let raf: ReturnType<typeof stubFakeRafQueue>

  beforeEach(() => {
    vi.useFakeTimers()
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })
    analytics = captureAnalyticsBeaconEvents()
    raf = stubFakeRafQueue()
    resetComposerImeTelemetryForTests()
  })

  afterEach(() => {
    analytics.restore()
    resetComposerImeTelemetryForTests()
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("does zero work on normal non-IME typing and ignores fast smooth IME composition (<=100ms)", async () => {
    const view = render(<ComposerImeProbe />)
    const input = view.getByTestId("composer-input")

    // Normal non-IME typing schedules 0 rAFs and emits 0 events.
    fireEvent.keyDown(input, { key: "a" })
    fireEvent.input(input, { target: { value: "hello secret@example.com" } })
    expect(raf.rafMock).not.toHaveBeenCalled()

    // Smooth 500ms CJK composition at ~16ms frames -> worstFrameMs <= 100ms -> 0 events.
    // cjk-fixture
    fireEvent.compositionStart(input, { data: "秘密消息" })
    for (let i = 0; i < 30; i += 1) raf.flushNext(16)
    vi.advanceTimersByTime(16)
    // cjk-fixture
    fireEvent.compositionEnd(input, { data: "秘密消息" })

    expect(await analytics.flushAndRead()).toEqual([])
    expect(raf.rafQueue.size).toBe(0)
    view.unmount()
  })

  it("emits schema-valid zero-PII ui.composer_ime_lag when worst composition frame exceeds 100ms", async () => {
    const view = render(<ComposerImeProbe />)
    const input = view.getByTestId("composer-input")

    fireEvent.compositionStart(input, { data: "private@example.com" })
    raf.flushNext(16)
    raf.flushNext(145)
    vi.advanceTimersByTime(20)
    fireEvent.compositionEnd(input, { data: "private@example.com" })

    const events = await analytics.flushAndRead()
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

  it("cancels active rAF immediately on blur and compositioncancel without spinning to 15s TTL", async () => {
    const view = render(<ComposerImeProbe />)
    const input = view.getByTestId("composer-input")

    // Abrupt blur stops active rAF immediately and suppresses any subsequent compositionend.
    fireEvent.compositionStart(input)
    expect(raf.rafQueue.size).toBe(1)
    fireEvent.blur(input)
    expect(raf.rafQueue.size).toBe(0)
    expect(raf.cancelRafMock).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(200)
    fireEvent.compositionEnd(input)
    expect(await analytics.flushAndRead()).toEqual([])

    // Abrupt compositioncancel stops active rAF immediately without emitting.
    fireEvent.compositionStart(input)
    expect(raf.rafQueue.size).toBe(1)
    window.dispatchEvent(new Event("compositioncancel"))
    expect(raf.rafQueue.size).toBe(0)
    expect(raf.cancelRafMock).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(200)
    fireEvent.compositionEnd(input)
    expect(await analytics.flushAndRead()).toEqual([])
    view.unmount()
  })

  it("enforces session cap, consent opt-out, visibilitychange/unmount/TTL teardown, and fail-open", async () => {
    const view = render(<ComposerImeProbe />)
    const input = view.getByTestId("composer-input")

    // Consent denied -> 0 rAFs and 0 events.
    document.cookie = "alook_analytics_consent=v1.denied; Path=/"
    fireEvent.compositionStart(input)
    expect(raf.rafMock).not.toHaveBeenCalled()
    vi.advanceTimersByTime(180)
    fireEvent.compositionEnd(input)
    expect(await analytics.flushAndRead()).toEqual([])

    // Re-enable consent -> visibilitychange hidden cancels active rAF cleanly.
    document.cookie = "alook_analytics_consent=; Max-Age=0; Path=/"
    fireEvent.compositionStart(input)
    expect(raf.rafQueue.size).toBe(1)
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    })
    document.dispatchEvent(new Event("visibilitychange"))
    expect(raf.rafQueue.size).toBe(0)
    expect(raf.cancelRafMock).toHaveBeenCalled()
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })

    // 15s TTL ceiling cancels runaway rAF without emitting.
    fireEvent.compositionStart(input)
    raf.flushNext(15_500)
    expect(raf.rafQueue.size).toBe(0)
    fireEvent.compositionEnd(input)
    expect(await analytics.flushAndRead()).toEqual([])

    // Session cap stops emitting and stops scheduling rAF after MAX events.
    for (let i = 0; i < MAX_COMPOSER_IME_LAG_EVENTS_PER_SESSION + 3; i += 1) {
      fireEvent.compositionStart(input)
      vi.advanceTimersByTime(140)
      fireEvent.compositionEnd(input)
    }
    const cappedEvents = await analytics.flushAndRead()
    expect(cappedEvents).toHaveLength(MAX_COMPOSER_IME_LAG_EVENTS_PER_SESSION)

    // Unmount during active composition cancels rAF cleanly.
    resetComposerImeTelemetryForTests()
    fireEvent.compositionStart(input)
    expect(raf.rafQueue.size).toBe(1)
    view.unmount()
    expect(raf.rafQueue.size).toBe(0)

    // Fail-open when requestAnimationFrame throws on tick or start, or is undefined.
    let call = 0
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: () => void) => {
      call += 1
      if (call === 1) {
        raf.rafQueue.set(1, cb)
        return 1
      }
      throw new Error("raf failed")
    }))
    const throwView = render(<ComposerImeProbe />)
    expect(() => {
      fireEvent.compositionStart(throwView.getByTestId("composer-input"))
      raf.flushNext(16)
      fireEvent.compositionStart(throwView.getByTestId("composer-input"))
      fireEvent.compositionEnd(throwView.getByTestId("composer-input"))
    }).not.toThrow()
    throwView.unmount()

    vi.stubGlobal("requestAnimationFrame", undefined)
    const fallbackView = render(<ComposerImeProbe />)
    expect(() => {
      fireEvent.compositionStart(fallbackView.getByTestId("composer-input"))
      fireEvent.compositionEnd(fallbackView.getByTestId("composer-input"))
    }).not.toThrow()
    fallbackView.unmount()
  })
})
