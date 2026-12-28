import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ANALYTICS_PUBLIC_MAX_VALUE } from "@alook/shared/analytics"
import { act, renderHook } from "@/test/react-dom-harness"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import {
  beginInboxOpenTelemetry,
  cancelInboxOpenTelemetry,
  completeInboxOpenTelemetry,
  isInboxOpenTelemetryPending,
  markInboxOpenColdMessages,
  useInboxMessagesOpenTelemetry,
  useInboxOpenTelemetryLifecycle,
  useInboxUnreadsOpenTelemetry,
} from "./inbox-open-telemetry"

function installBeaconCapture() {
  const payloads: Array<{ events: Array<Record<string, unknown>> }> = []
  const sendBeacon = vi.fn((_url: string, body: Blob) => {
    void body
    return false
  })
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (typeof init?.body === "string") {
      payloads.push(JSON.parse(init.body) as { events: Array<Record<string, unknown>> })
    }
    return new Response(null, { status: 204 })
  })
  Object.defineProperty(navigator, "sendBeacon", { value: sendBeacon, configurable: true })
  vi.stubGlobal("fetch", fetchMock)
  return { payloads, fetchMock }
}

function flushQueuedRafs(queue: Array<{ id: number; cb: FrameRequestCallback }>, time: number) {
  const batch = queue.splice(0, queue.length)
  for (const item of batch) item.cb(time)
}

beforeEach(() => {
  resetAnalyticsFoundationForTests()
  cancelInboxOpenTelemetry()
})

afterEach(() => {
  cancelInboxOpenTelemetry()
  resetAnalyticsFoundationForTests()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("inbox-open-telemetry", () => {
  it("records warm, cold_chunk, and cold_messages opens with worst frame value and zero PII", () => {
    const { payloads } = installBeaconCapture()
    let now = 1_000
    vi.spyOn(performance, "now").mockImplementation(() => now)

    const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = []
    let nextRafId = 1
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafQueue.push({ id, cb })
      return id
    })
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      const idx = rafQueue.findIndex((item) => item.id === id)
      if (idx !== -1) rafQueue.splice(idx, 1)
    })

    // 1. Warm desktop open
    expect(beginInboxOpenTelemetry("desktop", false)).toBeGreaterThan(0)
    expect(isInboxOpenTelemetryPending()).toBe(true)
    now = 1_042
    flushQueuedRafs(rafQueue, now)
    now = 1_060
    expect(completeInboxOpenTelemetry("ok")).toBe(true)
    now = 1_076
    flushQueuedRafs(rafQueue, now)
    expect(isInboxOpenTelemetryPending()).toBe(false)

    // 2. Cold chunk mobile open with worst frame clamped to ANALYTICS_PUBLIC_MAX_VALUE
    now = 2_000
    beginInboxOpenTelemetry("mobile", true)
    markInboxOpenColdMessages()
    now = 3_600
    flushQueuedRafs(rafQueue, now)
    completeInboxOpenTelemetry("error")
    now = 3_620
    flushQueuedRafs(rafQueue, now)

    // 3. Warm chunk, cold messages desktop open
    now = 4_000
    beginInboxOpenTelemetry("desktop", false)
    markInboxOpenColdMessages()
    now = 4_085
    completeInboxOpenTelemetry("ok")
    now = 4_102
    flushQueuedRafs(rafQueue, now)

    flushAnalyticsEvents()
    const events = payloads.flatMap((batch) => batch.events)
    expect(events).toHaveLength(3)

    expect(events[0]).toMatchObject({
      kind: "operation",
      name: "inbox.open",
      surface: "desktop",
      target: "warm",
      outcome: "ok",
      durationMs: 76,
      value: 42,
    })
    expect(events[1]).toMatchObject({
      kind: "operation",
      name: "inbox.open",
      surface: "mobile",
      target: "cold_chunk",
      outcome: "error",
      value: ANALYTICS_PUBLIC_MAX_VALUE,
    })
    expect(events[2]).toMatchObject({
      kind: "operation",
      name: "inbox.open",
      surface: "desktop",
      target: "cold_messages",
      outcome: "ok",
      value: 102,
    })
    for (const event of events) {
      expect(Object.keys(event).sort()).not.toContain("channelId")
      expect(Object.keys(event).sort()).not.toContain("serverId")
      expect(Number.isInteger(event.value)).toBe(true)
    }
  })

  it("cancels cleanly on early close before completion or during afterPaint frame without emitting", () => {
    const { payloads } = installBeaconCapture()
    const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = []
    let nextRafId = 1
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafQueue.push({ id, cb })
      return id
    })
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      const idx = rafQueue.findIndex((item) => item.id === id)
      if (idx !== -1) rafQueue.splice(idx, 1)
    })

    // Close before ready
    beginInboxOpenTelemetry("desktop", false)
    cancelInboxOpenTelemetry()
    expect(isInboxOpenTelemetryPending()).toBe(false)
    expect(completeInboxOpenTelemetry("ok")).toBe(false)

    // Close after completeInboxOpenTelemetry queued its finish rAF
    beginInboxOpenTelemetry("mobile", true)
    expect(completeInboxOpenTelemetry("ok")).toBe(true)
    cancelInboxOpenTelemetry()
    flushQueuedRafs(rafQueue, 50)

    flushAnalyticsEvents()
    expect(payloads.flatMap((batch) => batch.events)).toHaveLength(0)
  })

  it("captures long-animation-frame observer entries when supported", () => {
    const { payloads } = installBeaconCapture()
    let now = 500
    vi.spyOn(performance, "now").mockImplementation(() => now)
    vi.stubGlobal("requestAnimationFrame", undefined)

    const loafCallbacks: PerformanceObserverCallback[] = []
    const disconnectSpy = vi.fn()
    class MockPerformanceObserver {
      static supportedEntryTypes = ["long-animation-frame"]
      constructor(cb: PerformanceObserverCallback) {
        loafCallbacks.push(cb)
      }
      observe() {}
      disconnect() {
        disconnectSpy()
      }
    }
    vi.stubGlobal("PerformanceObserver", MockPerformanceObserver)

    beginInboxOpenTelemetry("desktop", false)
    loafCallbacks[0]?.({
      getEntries: () => [{ startTime: 490, duration: 137.6 } as PerformanceEntry],
      getEntriesByName: () => [],
      getEntriesByType: () => [],
    }, {} as PerformanceObserver)
    now = 540
    completeInboxOpenTelemetry("ok")

    expect(disconnectSpy).toHaveBeenCalledTimes(1)
    flushAnalyticsEvents()
    const events = payloads.flatMap((batch) => batch.events)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      name: "inbox.open",
      target: "warm",
      value: 138,
    })
  })

  it("drives open completion, cold_messages marking, error outcome, and unmount cancel via hooks", () => {
    const { payloads } = installBeaconCapture()
    vi.stubGlobal("requestAnimationFrame", undefined)

    // 1. Lifecycle hook cancels pending timer on unmount
    beginInboxOpenTelemetry("desktop", false)
    const lifecycle = renderHook(() => useInboxOpenTelemetryLifecycle())
    expect(isInboxOpenTelemetryPending()).toBe(true)
    lifecycle.unmount()
    expect(isInboxOpenTelemetryPending()).toBe(false)

    // 2. Messages hook marks cold_messages while loading, then completes with error on failure
    beginInboxOpenTelemetry("desktop", false)
    const msgHook = renderHook(
      (props: Parameters<typeof useInboxMessagesOpenTelemetry>[0]) => useInboxMessagesOpenTelemetry(props),
      {
        initialProps: {
          accessAllowed: true,
          loading: true,
          failed: false,
          empty: false,
          messageCount: 0,
          flattenedCount: 0,
        },
      },
    )
    expect(isInboxOpenTelemetryPending()).toBe(true)
    act(() => {
      msgHook.rerender({
        accessAllowed: true,
        loading: false,
        failed: true,
        empty: false,
        messageCount: 0,
        flattenedCount: 0,
      })
    })
    expect(isInboxOpenTelemetryPending()).toBe(false)

    // 3. Access-denied messages hook completes immediately with ok
    beginInboxOpenTelemetry("mobile", false)
    act(() => {
      msgHook.rerender({
        accessAllowed: false,
        loading: false,
        failed: false,
        empty: false,
        messageCount: 0,
        flattenedCount: 0,
      })
    })
    expect(isInboxOpenTelemetryPending()).toBe(false)
    msgHook.unmount()

    // 4. Unreads hook marks cold_messages while loading, then completes with error/ok
    beginInboxOpenTelemetry("desktop", false)
    const unreadsHook = renderHook(
      (props: Parameters<typeof useInboxUnreadsOpenTelemetry>[0]) => useInboxUnreadsOpenTelemetry(props),
      {
        initialProps: {
          hasEntries: false,
          activeEntryKind: null as string | null,
          liveUnreadMessages: true,
          hasCustomRenderer: false,
          hasFriendRequests: false,
          loading: true,
          error: false,
        },
      },
    )
    expect(isInboxOpenTelemetryPending()).toBe(true)
    act(() => {
      unreadsHook.rerender({
        hasEntries: false,
        activeEntryKind: null,
        liveUnreadMessages: true,
        hasCustomRenderer: false,
        hasFriendRequests: false,
        loading: false,
        error: true,
      })
    })
    expect(isInboxOpenTelemetryPending()).toBe(false)

    beginInboxOpenTelemetry("desktop", false)
    act(() => {
      unreadsHook.rerender({
        hasEntries: false,
        activeEntryKind: null,
        liveUnreadMessages: true,
        hasCustomRenderer: false,
        hasFriendRequests: true,
        loading: false,
        error: false,
      })
    })
    expect(isInboxOpenTelemetryPending()).toBe(false)
    unreadsHook.unmount()

    flushAnalyticsEvents()
    const events = payloads.flatMap((batch) => batch.events)
    expect(events).toHaveLength(4)
    expect(events[0]).toMatchObject({ name: "inbox.open", target: "cold_messages", outcome: "error" })
    expect(events[1]).toMatchObject({ name: "inbox.open", surface: "mobile", target: "warm", outcome: "ok" })
    expect(events[2]).toMatchObject({ name: "inbox.open", target: "cold_messages", outcome: "error" })
    expect(events[3]).toMatchObject({ name: "inbox.open", target: "warm", outcome: "ok" })
  })
})
