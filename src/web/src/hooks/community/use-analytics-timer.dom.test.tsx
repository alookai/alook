import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import {
  flushAnalyticsEvents,
  resetAnalyticsFoundationForTests,
  startAnalyticsTimer,
} from "@/lib/analytics-foundation"
import { act, render } from "@/test/react-dom-harness"
import {
  useAnalyticsOpenTimer,
  useFinishAnalyticsTimerOnPaint,
} from "./use-analytics-timer"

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

function PaintProbe({
  timerKey,
  ready,
  waiting,
  chunkReady,
  matchId,
  depKey,
}: {
  timerKey: string
  ready: boolean
  waiting?: boolean
  chunkReady?: boolean
  matchId?: string
  depKey?: string
}) {
  useFinishAnalyticsTimerOnPaint(timerKey, ready, depKey, {
    matchId,
    waiting,
    chunkReady,
  })
  return null
}

function OpenTimerProbe({
  timerKey,
  open,
  surface,
  target,
}: {
  timerKey: string
  open: boolean
  surface: string
  target: "warm" | "cold"
}) {
  useAnalyticsOpenTimer(timerKey, open, { surface, target })
  return null
}

describe("use-analytics-timer double-rAF post-paint & phase spans", () => {
  let sendBeacon: ReturnType<typeof vi.fn>
  let rafQueue: Map<number, () => void>
  let nextRafId: number
  let cancelRafMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers()
    document.cookie = "alook_analytics_consent=; Max-Age=0; Path=/"
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })
    resetAnalyticsFoundationForTests()

    sendBeacon = vi.fn(() => true)
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      writable: true,
      value: sendBeacon,
    })

    rafQueue = new Map()
    nextRafId = 1
    cancelRafMock = vi.fn((id: number) => {
      rafQueue.delete(id)
    })
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((cb: () => void) => {
        const id = nextRafId++
        rafQueue.set(id, cb)
        return id
      }),
    )
    vi.stubGlobal("cancelAnimationFrame", cancelRafMock)
  })

  afterEach(() => {
    resetAnalyticsFoundationForTests()
    document.cookie = "alook_analytics_consent=; Max-Age=0; Path=/"
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const flushNextRaf = (advanceMs: number) => {
    vi.advanceTimersByTime(advanceMs)
    const entries = [...rafQueue.entries()]
    rafQueue.clear()
    for (const [, cb] of entries) cb()
  }

  it("waits 2 consecutive rAFs and cancels rAF 2 cleanly on unmount between frames", async () => {
    startAnalyticsTimer("nav", "channel.switch", {
      surface: "channel",
      target: "warm",
      matchId: "ch_1",
    })
    const view = render(<PaintProbe timerKey="nav" ready matchId="ch_1" />)

    // rAF 1 runs -> MUST NOT emit yet (browser hasn't painted/composited frame 1).
    flushNextRaf(18)
    flushAnalyticsEvents()
    expect(sendBeacon).not.toHaveBeenCalled()
    expect(rafQueue.size).toBe(1)

    // rAF 2 runs -> emits primary E2E with worstFrameMs = max(18, 29) = 29.
    flushNextRaf(29)
    flushAnalyticsEvents()
    const events = await readBeaconEvents(sendBeacon)
    expect(events).toHaveLength(1)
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
    sendBeacon.mockClear()
    startAnalyticsTimer("nav", "channel.switch", {
      surface: "channel",
      target: "warm",
      matchId: "ch_2",
    })
    const view2 = render(<PaintProbe timerKey="nav" ready matchId="ch_2" />)
    flushNextRaf(16)
    expect(rafQueue.size).toBe(1)
    view2.unmount()
    expect(cancelRafMock).toHaveBeenCalledTimes(1)
    expect(rafQueue.size).toBe(0)
    flushAnalyticsEvents()
    expect(sendBeacon).not.toHaveBeenCalled()
  })

  it("emits cold E2E + ui.span.fetch + ui.span.ui_paint and honors consent opt-out", async () => {
    startAnalyticsTimer("nav", "channel.switch", {
      surface: "channel",
      target: "cold",
      matchId: "ch_cold",
    })
    const view = render(<PaintProbe timerKey="nav" ready={false} waiting matchId="ch_cold" />)

    // Simulate 180ms backend/network fetch wait before data arrives.
    vi.advanceTimersByTime(180)
    view.rerender(<PaintProbe timerKey="nav" ready waiting={false} matchId="ch_cold" />)

    flushNextRaf(14)
    flushNextRaf(22)
    flushAnalyticsEvents()

    const events = await readBeaconEvents(sendBeacon)
    expect(events.map((e) => e.name)).toEqual([
      "channel.switch",
      "ui.span.fetch",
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
    expect(Number(events[0]?.durationMs)).toBeGreaterThanOrEqual(216)
    expect(events[1]).toMatchObject({
      name: "ui.span.fetch",
      surface: "channel.switch",
      target: "fetch",
      value: 1,
    })
    expect(Number(events[1]?.durationMs)).toBeGreaterThanOrEqual(180)
    expect(events[2]).toMatchObject({
      name: "ui.span.ui_paint",
      surface: "channel.switch",
      target: "ui_paint",
      value: 22,
    })
    expect(Number(events[2]?.durationMs)).toBeGreaterThanOrEqual(36)
    expect(Number(events[2]?.durationMs)).toBeLessThan(100)
    view.unmount()

    // Consent denied -> phase sub-spans are suppressed cleanly.
    sendBeacon.mockClear()
    document.cookie = "alook_analytics_consent=v1.denied; Path=/"
    startAnalyticsTimer("nav", "channel.switch", {
      surface: "channel",
      target: "cold",
      matchId: "ch_denied",
    })
    const deniedView = render(<PaintProbe timerKey="nav" ready={false} waiting matchId="ch_denied" />)
    vi.advanceTimersByTime(120)
    deniedView.rerender(<PaintProbe timerKey="nav" ready waiting={false} matchId="ch_denied" />)
    flushNextRaf(16)
    flushNextRaf(16)
    flushAnalyticsEvents()
    const deniedEvents = await readBeaconEvents(sendBeacon)
    expect(deniedEvents.filter((e) => String(e.name).startsWith("ui.span."))).toEqual([])
    deniedView.unmount()
  })

  it("preserves trigger-time startAnalyticsTimer in useAnalyticsOpenTimer and splits cold chunk spans", async () => {
    // Trigger starts timer BEFORE React renders OpenTimerProbe.
    startAnalyticsTimer("quick_switcher.open", "quick_switcher.open", {
      surface: "palette",
      target: "cold",
    })
    vi.advanceTimersByTime(65)

    const view = render(
      <>
        <OpenTimerProbe
          timerKey="quick_switcher.open"
          open
          surface="palette"
          target="cold"
        />
        <PaintProbe timerKey="quick_switcher.open" ready chunkReady />
      </>,
    )
    act(() => {
      flushNextRaf(12)
      flushNextRaf(24)
    })
    flushAnalyticsEvents()

    const events = await readBeaconEvents(sendBeacon)
    expect(events.map((e) => e.name)).toEqual([
      "quick_switcher.open",
      "ui.span.chunk",
      "ui.span.ui_paint",
    ])
    for (const evt of events) {
      expect(parseAnalyticsEvent(evt)).not.toBeNull()
    }
    expect(Number(events[0]?.durationMs)).toBeGreaterThanOrEqual(101)
    expect(Number(events[1]?.durationMs)).toBeGreaterThanOrEqual(65)
    expect(Number(events[2]?.durationMs)).toBeGreaterThanOrEqual(36)
    view.unmount()
  })
})
