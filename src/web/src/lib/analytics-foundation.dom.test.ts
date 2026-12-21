import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  flushAnalyticsEvents,
  measureAnalyticsOperation,
  resetAnalyticsFoundationForTests,
  trackAnalyticsEvent,
} from "./analytics-foundation"

function clearCookies() {
  document.cookie = "alook_analytics_consent=; Max-Age=0; Path=/"
}

async function readBeaconPayload(blobOrBody: unknown): Promise<{ events: Array<Record<string, unknown>> }> {
  if (typeof blobOrBody === "string") {
    return JSON.parse(blobOrBody) as { events: Array<Record<string, unknown>> }
  }
  if (blobOrBody instanceof Blob) {
    const text = typeof blobOrBody.text === "function"
      ? await blobOrBody.text()
      : await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result ?? ""))
          reader.onerror = () => reject(reader.error)
          reader.readAsText(blobOrBody)
        })
    return JSON.parse(text) as { events: Array<Record<string, unknown>> }
  }
  throw new Error("unexpected beacon body")
}

describe("analytics-foundation client SDK", () => {
  let sendBeaconMock: ReturnType<typeof vi.fn>
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers()
    clearCookies()
    window.sessionStorage.clear()
    resetAnalyticsFoundationForTests()

    sendBeaconMock = vi.fn(() => true)
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      writable: true,
      value: sendBeaconMock,
    })

    fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal("fetch", fetchMock)
  })

  afterEach(() => {
    resetAnalyticsFoundationForTests()
    clearCookies()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("queues non-blockingly and flushes via sendBeacon on timer, visibilitychange hidden, and pagehide", async () => {
    trackAnalyticsEvent({
      kind: "interaction",
      name: "ui.click",
      surface: "home",
      target: "hero_download",
    })
    expect(sendBeaconMock).not.toHaveBeenCalled()

    vi.advanceTimersByTime(6_000)
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)
    expect(sendBeaconMock.mock.calls[0]?.[0]).toBe("/api/analytics/events")
    const payload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    expect(payload.events).toHaveLength(1)
    expect(payload.events[0]).toMatchObject({
      kind: "interaction",
      name: "ui.click",
      surface: "home",
      target: "hero_download",
      clientType: "web",
    })
    expect(String(payload.events[0]?.actorId)).toMatch(/^anon_[A-Za-z0-9_-]{4,43}$/)

    trackAnalyticsEvent({ kind: "feature", name: "feature.use", target: "search" })
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    document.dispatchEvent(new Event("visibilitychange"))
    expect(sendBeaconMock).toHaveBeenCalledTimes(2)

    trackAnalyticsEvent({ kind: "activity", name: "session.active" })
    window.dispatchEvent(new Event("pagehide"))
    expect(sendBeaconMock).toHaveBeenCalledTimes(3)
  })

  it("falls back to keepalive fetch when sendBeacon is unavailable or returns false", async () => {
    sendBeaconMock.mockReturnValueOnce(false)
    trackAnalyticsEvent({ kind: "operation", name: "op.boot", outcome: "ok", durationMs: 30 })
    flushAnalyticsEvents()

    expect(sendBeaconMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/analytics/events",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        keepalive: true,
      }),
    )

    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      writable: true,
      value: undefined,
    })
    trackAnalyticsEvent({ kind: "operation", name: "op.boot", outcome: "ok", durationMs: 45 })
    flushAnalyticsEvents()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("drops oldest events when ring buffer exceeds 64", async () => {
    for (let i = 0; i < 70; i += 1) {
      trackAnalyticsEvent({ kind: "interaction", name: "ui.click", target: `item_${i}` })
    }
    flushAnalyticsEvents()

    const allEvents: Array<Record<string, unknown>> = []
    for (const call of sendBeaconMock.mock.calls) {
      const parsed = await readBeaconPayload(call[1])
      allEvents.push(...parsed.events)
    }

    expect(allEvents).toHaveLength(64)
    expect(allEvents[0]?.target).toBe("item_6")
    expect(allEvents[63]?.target).toBe("item_69")
  })

  it("strictly fails open when sendBeacon, fetch, and sessionStorage throw", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage blocked")
    })
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage blocked")
    })
    sendBeaconMock.mockImplementation(() => {
      throw new Error("beacon blocked")
    })
    fetchMock.mockImplementation(() => {
      throw new Error("fetch blocked")
    })

    expect(() => {
      trackAnalyticsEvent({ kind: "operation", name: "op.boot", outcome: "ok" })
      flushAnalyticsEvents()
    }).not.toThrow()
  })

  it("measureAnalyticsOperation preserves sync/async return values and rethrows original errors unchanged", async () => {
    const syncVal = measureAnalyticsOperation("op.parse", () => ({ ok: 1 }), { surface: "channel" })
    expect(syncVal).toEqual({ ok: 1 })

    const asyncVal = await measureAnalyticsOperation("op.load", async () => "loaded", { target: "feed" })
    expect(asyncVal).toBe("loaded")

    const syncErr = new TypeError("sensitive user@example.com details")
    expect(() =>
      measureAnalyticsOperation("op.sync_fail", () => {
        throw syncErr
      }),
    ).toThrow(syncErr)

    const asyncErr = new Error("secret token sk_live_123")
    await expect(
      measureAnalyticsOperation(
        "op.async_fail",
        async () => {
          throw asyncErr
        },
        { errorCode: () => "network_failed" },
      ),
    ).rejects.toBe(asyncErr)

    flushAnalyticsEvents()
    const payload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    expect(payload.events.map((e) => [e.name, e.outcome, e.errorCode])).toEqual([
      ["op.parse", "ok", ""],
      ["op.load", "ok", ""],
      ["op.sync_fail", "error", "unknown_error"],
      ["op.async_fail", "error", "network_failed"],
    ])
    for (const event of payload.events) {
      expect(typeof event.durationMs).toBe("number")
      expect(Number(event.durationMs)).toBeGreaterThanOrEqual(0)
    }
  })

  it("respects Privacy opt-out for activity/interaction/feature while keeping operation and lifecycle enabled", async () => {
    document.cookie = "alook_analytics_consent=v1.denied; Path=/"

    trackAnalyticsEvent({ kind: "activity", name: "session.active" })
    trackAnalyticsEvent({ kind: "interaction", name: "ui.click", target: "btn" })
    trackAnalyticsEvent({ kind: "feature", name: "feature.use", target: "search" })
    trackAnalyticsEvent({ kind: "operation", name: "op.boot", outcome: "ok", durationMs: 20 })
    trackAnalyticsEvent({ kind: "lifecycle", name: "app.error", outcome: "error", errorCode: "chunk_load" })

    flushAnalyticsEvents()
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)
    const payload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    expect(payload.events.map((e) => e.kind)).toEqual(["operation", "lifecycle"])
  })
})
