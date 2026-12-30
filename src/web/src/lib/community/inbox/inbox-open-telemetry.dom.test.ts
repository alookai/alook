import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ANALYTICS_PUBLIC_MAX_VALUE } from "@alook/shared/analytics"
import { act, renderHook } from "@/test/react-dom-harness"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import {
  beginInboxOpenTelemetry,
  cancelInboxOpenTelemetry,
  isInboxOpenTelemetryPending,
  useInboxOpenTelemetryLifecycle,
} from "./inbox-open-telemetry-state"
import {
  completeInboxOpenTelemetry,
  markInboxOpenColdMessages,
  MAX_INBOX_OPEN_SAMPLE_MS,
  useInboxMessagesOpenTelemetry,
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

function setDocumentVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true })
}

beforeEach(() => {
  setDocumentVisibility("visible")
  resetAnalyticsFoundationForTests()
  cancelInboxOpenTelemetry()
})

afterEach(() => {
  setDocumentVisibility("visible")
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

    // 1. Warm desktop open waits 2 consecutive rAFs so post-paint/compositor stalls are captured
    expect(beginInboxOpenTelemetry("desktop", false)).toBeGreaterThan(0)
    expect(isInboxOpenTelemetryPending()).toBe(true)
    now = 1_042
    expect(completeInboxOpenTelemetry("ok")).toBe(true)
    now = 1_076
    flushQueuedRafs(rafQueue, now)
    expect(isInboxOpenTelemetryPending()).toBe(true)
    expect(rafQueue).toHaveLength(1)
    now = 1_196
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
    now = 3_636
    flushQueuedRafs(rafQueue, now)

    // 3. Warm chunk, cold messages desktop open
    now = 4_000
    beginInboxOpenTelemetry("desktop", false)
    markInboxOpenColdMessages()
    now = 4_085
    completeInboxOpenTelemetry("ok")
    now = 4_102
    flushQueuedRafs(rafQueue, now)
    now = 4_118
    flushQueuedRafs(rafQueue, now)

    flushAnalyticsEvents()
    const events = payloads.flatMap((batch) => batch.events)
    const openEvents = events.filter((event) => event.name === "inbox.open")
    expect(openEvents).toHaveLength(3)

    expect(openEvents[0]).toMatchObject({
      kind: "operation",
      name: "inbox.open",
      surface: "desktop",
      target: "warm",
      outcome: "ok",
      durationMs: 196,
      value: 120,
    })
    expect(openEvents[1]).toMatchObject({
      kind: "operation",
      name: "inbox.open",
      surface: "mobile",
      target: "cold_chunk",
      outcome: "error",
      value: ANALYTICS_PUBLIC_MAX_VALUE,
    })
    expect(openEvents[2]).toMatchObject({
      kind: "operation",
      name: "inbox.open",
      surface: "desktop",
      target: "cold_messages",
      outcome: "ok",
      durationMs: 118,
      value: 102,
    })
    // Warm open emits render + paint_gpu; error open emits 0 spans; cold_messages emits fetch + render + paint_gpu.
    expect(events.map((event) => [event.name, event.surface, event.target])).toEqual([
      ["inbox.open", "desktop", "warm"],
      ["ui.span.render", "inbox.open", "render"],
      ["ui.span.paint_gpu", "inbox.open", "paint_gpu"],
      ["inbox.open", "mobile", "cold_chunk"],
      ["inbox.open", "desktop", "cold_messages"],
      ["ui.span.fetch", "inbox.open", "fetch"],
      ["ui.span.render", "inbox.open", "render"],
      ["ui.span.paint_gpu", "inbox.open", "paint_gpu"],
    ])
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
    expect(rafQueue).toHaveLength(0)
    flushQueuedRafs(rafQueue, 50)

    // Close between rAF 1 and rAF 2 cancels the second rAF handle cleanly
    beginInboxOpenTelemetry("desktop", false)
    expect(completeInboxOpenTelemetry("ok")).toBe(true)
    flushQueuedRafs(rafQueue, 16)
    expect(isInboxOpenTelemetryPending()).toBe(true)
    expect(rafQueue).toHaveLength(1)
    cancelInboxOpenTelemetry()
    expect(isInboxOpenTelemetryPending()).toBe(false)
    expect(rafQueue).toHaveLength(0)

    // Visibility hidden before rAF 1 cancels without queuing rAF 2
    beginInboxOpenTelemetry("desktop", false)
    expect(completeInboxOpenTelemetry("ok")).toBe(true)
    setDocumentVisibility("hidden")
    flushQueuedRafs(rafQueue, 32)
    expect(isInboxOpenTelemetryPending()).toBe(false)
    expect(rafQueue).toHaveLength(0)
    setDocumentVisibility("visible")

    flushAnalyticsEvents()
    expect(payloads.flatMap((batch) => batch.events)).toHaveLength(0)
  })

  it("auto-cancels rAF loop on hard TTL ceiling and visibilitychange hidden without leaking", () => {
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

    const disconnectSpy = vi.fn()
    class MockPerformanceObserver {
      static supportedEntryTypes = ["long-animation-frame"]
      observe() {}
      disconnect() {
        disconnectSpy()
      }
    }
    vi.stubGlobal("PerformanceObserver", MockPerformanceObserver)

    // 1. Hard TTL cap stops rAF loop and disconnects observer
    beginInboxOpenTelemetry("desktop", false)
    markInboxOpenColdMessages()
    expect(rafQueue).toHaveLength(1)
    now = 1_000 + MAX_INBOX_OPEN_SAMPLE_MS + 10
    flushQueuedRafs(rafQueue, now)
    expect(isInboxOpenTelemetryPending()).toBe(false)
    expect(rafQueue).toHaveLength(0)
    expect(disconnectSpy).toHaveBeenCalledTimes(1)

    // 2. visibilitychange -> hidden cancels pending telemetry and stops rAF loop
    now = 20_000
    beginInboxOpenTelemetry("desktop", false)
    markInboxOpenColdMessages()
    expect(rafQueue).toHaveLength(1)
    setDocumentVisibility("hidden")
    document.dispatchEvent(new Event("visibilitychange"))
    expect(isInboxOpenTelemetryPending()).toBe(false)
    expect(rafQueue).toHaveLength(0)
    expect(disconnectSpy).toHaveBeenCalledTimes(2)

    flushAnalyticsEvents()
    expect(payloads.flatMap((batch) => batch.events)).toHaveLength(0)
  })

  it("captures buffered long-animation-frame observer entries when supported", () => {
    const { payloads } = installBeaconCapture()
    let now = 500
    vi.spyOn(performance, "now").mockImplementation(() => now)
    vi.stubGlobal("requestAnimationFrame", undefined)

    const loafCallbacks: PerformanceObserverCallback[] = []
    const observeOptions: PerformanceObserverInit[] = []
    const disconnectSpy = vi.fn()
    class MockPerformanceObserver {
      static supportedEntryTypes = ["long-animation-frame"]
      constructor(cb: PerformanceObserverCallback) {
        loafCallbacks.push(cb)
      }
      observe(options: PerformanceObserverInit) {
        observeOptions.push(options)
      }
      disconnect() {
        disconnectSpy()
      }
    }
    vi.stubGlobal("PerformanceObserver", MockPerformanceObserver)

    beginInboxOpenTelemetry("desktop", true)
    markInboxOpenColdMessages()
    expect(observeOptions[0]).toMatchObject({ type: "long-animation-frame", buffered: true })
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
    expect(events.map((e) => [e.name, e.surface, e.target])).toEqual([
      ["inbox.open", "desktop", "cold_chunk"],
      ["ui.span.chunk", "inbox.open", "chunk"],
      ["ui.span.fetch", "inbox.open", "fetch"],
      ["ui.span.render", "inbox.open", "render"],
      ["ui.span.paint_gpu", "inbox.open", "paint_gpu"],
    ])
    expect(events[0]).toMatchObject({
      name: "inbox.open",
      target: "cold_chunk",
      value: 138,
    })

    // pointerdown start is preserved when onOpenChange(true) claims inbox.open shortly afterward.
    payloads.length = 0
    now = 1_000
    const pdToken = beginInboxOpenTelemetry("mobile", false, { pointerDown: true })
    now = 1_045
    const claimedToken = beginInboxOpenTelemetry("mobile", false)
    expect(claimedToken).toBe(pdToken)
    now = 1_090
    expect(completeInboxOpenTelemetry("ok")).toBe(true)
    flushAnalyticsEvents()
    const pdEvents = payloads.flatMap((batch) => batch.events)
    expect(pdEvents[0]).toMatchObject({ name: "inbox.open", surface: "mobile", target: "warm", durationMs: 90 })
  })

  it("drives open completion, terminal incomplete settle, unmount cancel, and cold_messages via hooks", () => {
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

    // 3. Terminal incomplete/abort/anchor window (!loading && !failed && !empty && flattenedCount === 0) settles
    beginInboxOpenTelemetry("desktop", false)
    act(() => {
      msgHook.rerender({
        accessAllowed: true,
        loading: false,
        failed: false,
        empty: false,
        messageCount: 0,
        flattenedCount: 0,
      })
    })
    expect(isInboxOpenTelemetryPending()).toBe(false)

    // 4. Access-denied messages hook completes immediately with ok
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

    // 5. Unreads hook cancels pending open on unmount while loading
    beginInboxOpenTelemetry("desktop", false)
    const unreadsUnmountHook = renderHook(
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
    unreadsUnmountHook.unmount()
    expect(isInboxOpenTelemetryPending()).toBe(false)

    // 6. Unreads hook completes error and friend-request ready states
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
    const events = payloads.flatMap((batch) => batch.events).filter((event) => event.name === "inbox.open")
    expect(events).toHaveLength(5)
    expect(events[0]).toMatchObject({ name: "inbox.open", target: "cold_messages", outcome: "error" })
    expect(events[1]).toMatchObject({ name: "inbox.open", target: "warm", outcome: "cancelled" })
    expect(events[2]).toMatchObject({ name: "inbox.open", surface: "mobile", target: "warm", outcome: "ok" })
    expect(events[3]).toMatchObject({ name: "inbox.open", target: "cold_messages", outcome: "error" })
    expect(events[4]).toMatchObject({ name: "inbox.open", target: "warm", outcome: "ok" })
  })
})
