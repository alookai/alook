import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import {
  startAnalyticsTimer,
} from "@/lib/analytics-foundation"
import { captureAnalyticsBeaconEvents, stubFakeRafQueue } from "@/test/analytics-test-helpers"
import { act, render } from "@/test/react-dom-harness"
import {
  useAnalyticsOpenTimer,
  useFinishAnalyticsTimerOnPaint,
} from "./use-analytics-timer"

function PaintProbe({
  timerKey,
  ready,
  waiting,
  chunkReady,
  matchId,
  depKey,
  renderWorkMs = 0,
}: {
  timerKey: string
  ready: boolean
  waiting?: boolean
  chunkReady?: boolean
  matchId?: string
  depKey?: string
  renderWorkMs?: number
}) {
  useFinishAnalyticsTimerOnPaint(timerKey, ready, depKey, {
    matchId,
    waiting,
    chunkReady,
  })
  if (ready && renderWorkMs > 0) {
    vi.advanceTimersByTime(renderWorkMs)
  }
  return null
}

function OpenTimerProbe({
  timerKey,
  open,
  enabled = true,
}: {
  timerKey: string
  open: boolean
  enabled?: boolean
}) {
  useAnalyticsOpenTimer(timerKey, open, enabled)
  return null
}

describe("use-analytics-timer double-rAF post-paint & phase spans", () => {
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
  })

  afterEach(() => {
    analytics.restore()
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("waits 2 consecutive rAFs via useLayoutEffect and cancels rAF 2 cleanly on unmount between frames", async () => {
    startAnalyticsTimer("nav", "channel.switch", {
      surface: "channel",
      target: "warm",
      matchId: "ch_1",
    })
    const view = render(<PaintProbe timerKey="nav" ready matchId="ch_1" />)

    // rAF 1 runs -> MUST NOT emit yet (browser hasn't painted/composited frame 1).
    raf.flushNext(18)
    expect(await analytics.flushAndRead()).toEqual([])
    expect(raf.rafQueue.size).toBe(1)

    // rAF 2 runs -> emits primary E2E with worstFrameMs = max(18, 29) = 29 + warm breakdown spans.
    raf.flushNext(29)
    const events = await analytics.flushAndRead()
    expect(events.map((e) => e.name)).toEqual([
      "channel.switch",
      "ui.span.render",
      "ui.span.paint_gpu",
      "ui.span.ui_paint",
    ])
    expect(events[0]).toMatchObject({
      kind: "operation",
      name: "channel.switch",
      surface: "channel",
      target: "warm",
      outcome: "ok",
      value: 29,
    })
    expect(Number(events[0]?.durationMs)).toBeGreaterThanOrEqual(47)
    expect(parseAnalyticsEvent(events[0])).not.toBeNull()
    view.unmount()

    // Unmount between rAF 1 and rAF 2 cancels rAF 2 and emits nothing.
    startAnalyticsTimer("nav", "channel.switch", {
      surface: "channel",
      target: "warm",
      matchId: "ch_2",
    })
    const view2 = render(<PaintProbe timerKey="nav" ready matchId="ch_2" />)
    raf.flushNext(16)
    expect(raf.rafQueue.size).toBe(1)
    view2.unmount()
    expect(raf.cancelRafMock).toHaveBeenCalledTimes(1)
    expect(raf.rafQueue.size).toBe(0)
    expect(await analytics.flushAndRead()).toEqual([])
  })

  it("isolates heavy React render into ui.span.ui_paint (not ui.span.fetch) and honors consent opt-out", async () => {
    startAnalyticsTimer("nav", "channel.switch", {
      surface: "channel",
      target: "cold",
      matchId: "ch_cold",
    })
    const view = render(<PaintProbe timerKey="nav" ready={false} waiting matchId="ch_cold" />)

    // Simulate 180ms fetch wait followed by 50ms React subtree render before commit/layout.
    vi.advanceTimersByTime(180)
    view.rerender(<PaintProbe timerKey="nav" ready waiting={false} matchId="ch_cold" renderWorkMs={50} />)

    raf.flushNext(14)
    raf.flushNext(22)

    const events = await analytics.flushAndRead()
    expect(events.map((e) => e.name)).toEqual([
      "channel.switch",
      "ui.span.fetch",
      "ui.span.render",
      "ui.span.paint_gpu",
      "ui.span.ui_paint",
    ])
    for (const evt of events) {
      expect(parseAnalyticsEvent(evt)).not.toBeNull()
    }
    expect(events[0]).toMatchObject({
      name: "channel.switch",
      surface: "channel",
      target: "cold",
      value: 22,
    })
    expect(Number(events[0]?.durationMs)).toBeGreaterThanOrEqual(266)
    // Pure fetch time (~180ms), NOT inflated by the 50ms React render work.
    expect(events[1]).toMatchObject({
      name: "ui.span.fetch",
      surface: "channel.switch",
      target: "fetch",
      value: 1,
    })
    expect(Number(events[1]?.durationMs)).toBeGreaterThanOrEqual(180)
    expect(Number(events[1]?.durationMs)).toBeLessThan(200)
    // render captures the 50ms React render work; paint_gpu captures the 36ms double-rAF paint.
    expect(events[2]).toMatchObject({
      name: "ui.span.render",
      surface: "channel.switch",
      target: "render",
      value: 1,
    })
    expect(Number(events[2]?.durationMs)).toBeGreaterThanOrEqual(50)
    expect(Number(events[2]?.durationMs)).toBeLessThan(70)
    expect(events[3]).toMatchObject({
      name: "ui.span.paint_gpu",
      surface: "channel.switch",
      target: "paint_gpu",
      value: 22,
    })
    expect(Number(events[3]?.durationMs)).toBeGreaterThanOrEqual(36)
    // ui_paint captures 50ms React render + 36ms double-rAF paint, while value stays 22ms worst paint frame.
    expect(events[4]).toMatchObject({
      name: "ui.span.ui_paint",
      surface: "channel.switch",
      target: "ui_paint",
      value: 22,
    })
    expect(Number(events[4]?.durationMs)).toBeGreaterThanOrEqual(86)
    view.unmount()

    // Consent denied -> phase sub-spans are suppressed cleanly.
    document.cookie = "alook_analytics_consent=v1.denied; Path=/"
    startAnalyticsTimer("nav", "channel.switch", {
      surface: "channel",
      target: "cold",
      matchId: "ch_denied",
    })
    const deniedView = render(<PaintProbe timerKey="nav" ready={false} waiting matchId="ch_denied" />)
    vi.advanceTimersByTime(120)
    deniedView.rerender(<PaintProbe timerKey="nav" ready waiting={false} matchId="ch_denied" />)
    raf.flushNext(16)
    raf.flushNext(16)
    const deniedEvents = await analytics.flushAndRead()
    expect(deniedEvents.filter((e) => String(e.name).startsWith("ui.span."))).toEqual([])
    deniedView.unmount()
  })

  it("cancels on close/disable in useAnalyticsOpenTimer without late-starting, and guards stale rAF2 after hide/restart", async () => {
    // Opening without a synchronous trigger does NOT silently start a late timer.
    const lateView = render(
      <>
        <OpenTimerProbe timerKey="quick_switcher.open" open />
        <PaintProbe timerKey="quick_switcher.open" ready chunkReady />
      </>,
    )
    act(() => {
      raf.flushNext(12)
      raf.flushNext(16)
    })
    expect(await analytics.flushAndRead()).toEqual([])
    lateView.unmount()

    // Trigger-time start + cold chunk spans emit cleanly; disabling cancels an in-flight timer.
    startAnalyticsTimer("quick_switcher.open", "quick_switcher.open", {
      surface: "palette",
      target: "cold",
    })
    vi.advanceTimersByTime(65)
    const view = render(
      <>
        <OpenTimerProbe timerKey="quick_switcher.open" open />
        <PaintProbe timerKey="quick_switcher.open" ready chunkReady />
      </>,
    )
    act(() => {
      raf.flushNext(12)
      raf.flushNext(24)
    })
    const events = await analytics.flushAndRead()
    expect(events.map((e) => e.name)).toEqual([
      "quick_switcher.open",
      "ui.span.chunk",
      "ui.span.render",
      "ui.span.paint_gpu",
      "ui.span.ui_paint",
    ])
    for (const evt of events) {
      expect(parseAnalyticsEvent(evt)).not.toBeNull()
    }
    expect(Number(events[0]?.durationMs)).toBeGreaterThanOrEqual(101)
    expect(Number(events[1]?.durationMs)).toBeGreaterThanOrEqual(65)
    expect(Number(events[3]?.durationMs)).toBeGreaterThanOrEqual(36)
    expect(Number(events[4]?.durationMs)).toBeGreaterThanOrEqual(36)

    // Disabling while open cancels an active timer cleanly.
    startAnalyticsTimer("quick_switcher.open", "quick_switcher.open", {
      surface: "palette",
      target: "warm",
    })
    view.rerender(<OpenTimerProbe timerKey="quick_switcher.open" open enabled={false} />)
    expect(await analytics.flushAndRead()).toEqual([])
    view.unmount()

    // Background tab during rAF 1 -> return foreground -> restart without matchId:
    // stale rAF 2 cannot hijack the new timer or pollute worstFrameMs.
    startAnalyticsTimer("quick_switcher.open", "quick_switcher.open", {
      surface: "palette",
      target: "warm",
    })
    const viewA = render(<PaintProbe timerKey="quick_switcher.open" ready />)
    raf.flushNext(16)
    const staleRaf2 = [...raf.rafQueue.values()][0]
    expect(staleRaf2).toBeTypeOf("function")

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    })
    document.dispatchEvent(new Event("visibilitychange"))
    vi.advanceTimersByTime(3_000)
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })

    // Restart timer in foreground; invoking stale rAF 2 must be a complete no-op.
    startAnalyticsTimer("quick_switcher.open", "quick_switcher.open", {
      surface: "palette",
      target: "warm",
    })
    staleRaf2?.()
    expect(await analytics.flushAndRead()).toEqual([])

    const viewB = render(<PaintProbe timerKey="quick_switcher.open" ready />)
    raf.flushNext(10)
    raf.flushNext(14)
    const restartedEvents = await analytics.flushAndRead()
    expect(restartedEvents.filter((e) => e.name === "quick_switcher.open")).toHaveLength(1)
    expect(restartedEvents[0]).toMatchObject({
      name: "quick_switcher.open",
      value: 14,
    })
    viewA.unmount()
    viewB.unmount()
  })
})
