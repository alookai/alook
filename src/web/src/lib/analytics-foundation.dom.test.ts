import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import {
  cancelAnalyticsTimer,
  claimAccountSwitchTimer,
  clearAnalyticsAccountState,
  failAnalyticsTimer,
  finishAnalyticsTimer,
  flushAnalyticsEvents,
  markAccountSwitchPending,
  markAnalyticsTimerPhase,
  measureAnalyticsOperation,
  peekAnalyticsTimerToken,
  readInitialBootPreMountMs,
  resetAnalyticsFoundationForTests,
  startAnalyticsTimer,
  trackAnalyticsEvent,
  trackDailyActivePing,
} from "./analytics-foundation"
import { stubFakeRafQueue } from "@/test/analytics-test-helpers"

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
    window.localStorage.clear()
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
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
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    Reflect.deleteProperty(window, "__TAURI__")
    Reflect.deleteProperty(window, "__ALOOK_NATIVE_RUNTIME__")
    Reflect.deleteProperty(window, "requestIdleCallback")
    Reflect.deleteProperty(window, "cancelIdleCallback")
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

  it("uses requestIdleCallback when available and cancels pending idle handles on immediate flush or reset", () => {
    let idleCb: (() => void) | null = null
    const requestIdleMock = vi.fn((cb: () => void) => {
      idleCb = cb
      return 77
    })
    const cancelIdleMock = vi.fn()
    Object.defineProperty(window, "requestIdleCallback", { configurable: true, value: requestIdleMock })
    Object.defineProperty(window, "cancelIdleCallback", { configurable: true, value: cancelIdleMock })

    trackAnalyticsEvent({ kind: "operation", name: "op.boot", outcome: "ok" })
    vi.advanceTimersByTime(5_000)
    expect(requestIdleMock).toHaveBeenCalledTimes(1)
    expect(sendBeaconMock).not.toHaveBeenCalled()

    flushAnalyticsEvents()
    expect(cancelIdleMock).toHaveBeenCalledWith(77)
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)

    trackAnalyticsEvent({ kind: "operation", name: "op.boot", outcome: "ok" })
    vi.advanceTimersByTime(5_000)
    expect(idleCb).not.toBeNull()
    idleCb!()
    expect(sendBeaconMock).toHaveBeenCalledTimes(2)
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

  it("measureAnalyticsOperation preserves return values/errors, maps Abort/Timeout outcomes, and sanitizes invalid custom errorCode", async () => {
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

    const abortErr = new DOMException("aborted", "AbortError")
    expect(() =>
      measureAnalyticsOperation("op.aborted", () => {
        throw abortErr
      }),
    ).toThrow(abortErr)

    const timeoutErr = new DOMException("timed out", "TimeoutError")
    await expect(
      measureAnalyticsOperation("op.timed_out", async () => {
        throw timeoutErr
      }),
    ).rejects.toBe(timeoutErr)

    const badSlugErr = new Error("boom")
    expect(() =>
      measureAnalyticsOperation(
        "op.bad_slug",
        () => {
          throw badSlugErr
        },
        { errorCode: () => "contains spaces and alice@example.com" },
      ),
    ).toThrow(badSlugErr)

    flushAnalyticsEvents()
    const payload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    expect(payload.events.map((e) => [e.name, e.outcome, e.errorCode])).toEqual([
      ["op.parse", "ok", ""],
      ["op.load", "ok", ""],
      ["op.sync_fail", "error", "unknown_error"],
      ["op.async_fail", "error", "network_failed"],
      ["op.aborted", "cancelled", "aborted"],
      ["op.timed_out", "timeout", "timeout"],
      ["op.bad_slug", "error", "unknown_error"],
    ])
    for (const event of payload.events) {
      expect(typeof event.durationMs).toBe("number")
      expect(Number(event.durationMs)).toBeGreaterThanOrEqual(0)
    }
  })

  it("enriches Tauri Desktop/Mobile and iPadOS touch contexts accurately", async () => {
    ;(window as unknown as Record<string, unknown>).__TAURI__ = {}
    ;(window as unknown as Record<string, unknown>).__ALOOK_NATIVE_RUNTIME__ = {
      formFactor: "desktop",
      platform: "macos",
    }
    trackAnalyticsEvent({ kind: "operation", name: "op.boot", outcome: "ok" })
    flushAnalyticsEvents()
    const desktopPayload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    expect(desktopPayload.events[0]).toMatchObject({
      clientType: "desktop",
      platform: "macos",
      entrySource: "desktop",
    })

    resetAnalyticsFoundationForTests()
    ;(window as unknown as Record<string, unknown>).__ALOOK_NATIVE_RUNTIME__ = {
      formFactor: "mobile",
      platform: "ios",
    }
    trackAnalyticsEvent({ kind: "operation", name: "op.boot", outcome: "ok" })
    flushAnalyticsEvents()
    const mobilePayload = await readBeaconPayload(sendBeaconMock.mock.calls[1]?.[1])
    expect(mobilePayload.events[0]).toMatchObject({
      clientType: "mobile",
      platform: "ios",
      entrySource: "mobile",
    })

    resetAnalyticsFoundationForTests()
    Reflect.deleteProperty(window, "__TAURI__")
    Reflect.deleteProperty(window, "__ALOOK_NATIVE_RUNTIME__")
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)")
    const prevTouchPoints = Object.getOwnPropertyDescriptor(navigator, "maxTouchPoints")
    Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: 5 })
    try {
      trackAnalyticsEvent({ kind: "operation", name: "op.boot", outcome: "ok" })
      flushAnalyticsEvents()
    } finally {
      if (prevTouchPoints) Object.defineProperty(navigator, "maxTouchPoints", prevTouchPoints)
      else Reflect.deleteProperty(navigator, "maxTouchPoints")
    }
    const ipadPayload = await readBeaconPayload(sendBeaconMock.mock.calls[2]?.[1])
    expect(ipadPayload.events[0]).toMatchObject({
      clientType: "web",
      platform: "ios",
    })
  })

  it("respects Privacy opt-out both at enqueue and retroactively at flush time", async () => {
    trackAnalyticsEvent({ kind: "interaction", name: "ui.click", target: "queued_before_optout" })
    trackAnalyticsEvent({ kind: "operation", name: "op.boot", outcome: "ok", durationMs: 20 })

    document.cookie = "alook_analytics_consent=v1.denied; Path=/"

    trackAnalyticsEvent({ kind: "activity", name: "session.active" })
    trackAnalyticsEvent({ kind: "feature", name: "feature.use", target: "search" })
    trackAnalyticsEvent({ kind: "lifecycle", name: "app.error", outcome: "error", errorCode: "chunk_load" })

    flushAnalyticsEvents()
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)
    const payload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    expect(payload.events.map((e) => e.kind)).toEqual(["operation", "lifecycle"])
  })

  it("emits dau.ping once per UTC+8 calendar day per account/client and respects Privacy opt-out", async () => {
    const beforeMidnight = Date.parse("2026-12-20T15:59:59.000Z")
    const afterMidnight = Date.parse("2026-12-20T16:00:01.000Z")

    trackDailyActivePing("usr_a", beforeMidnight)
    trackDailyActivePing("usr_a", beforeMidnight)
    trackDailyActivePing("usr_b", beforeMidnight)
    trackDailyActivePing("usr_a", afterMidnight)
    flushAnalyticsEvents()

    expect(sendBeaconMock).toHaveBeenCalledTimes(1)
    const payload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    expect(payload.events).toHaveLength(3)
    expect(payload.events.every((e) => e.kind === "activity" && e.name === "dau.ping")).toBe(true)
    expect(window.localStorage.getItem("alook:wae-dau:usr_a:web")).toBe("2026-12-21")
    expect(window.localStorage.getItem("alook:wae-dau:usr_b:web")).toBe("2026-12-20")

    document.cookie = "alook_analytics_consent=v1.denied; Path=/"
    trackDailyActivePing("usr_c", afterMidnight)
    flushAnalyticsEvents()
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)
    expect(window.localStorage.getItem("alook:wae-dau:usr_c:web")).toBeNull()
  })

  it("extracts sanitized .code or http_<status> error codes in measureAnalyticsOperation", async () => {
    const statusErr = Object.assign(new Error("unavailable"), { status: 503 })
    const codedErr = Object.assign(new Error("limited"), { code: "RATE_LIMITED" })
    await expect(measureAnalyticsOperation("message.send", () => Promise.reject(statusErr))).rejects.toBe(statusErr)
    await expect(measureAnalyticsOperation("message.send", () => Promise.reject(codedErr))).rejects.toBe(codedErr)
    flushAnalyticsEvents()

    const payload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    expect(payload.events.map((e) => e.errorCode)).toEqual(["http_503", "rate_limited"])
  })

  it("exposes synchronous globalThis.__alookResetAnalytics to clear queued timers without extra module imports", () => {
    trackAnalyticsEvent({ kind: "operation", name: "app.boot", outcome: "ok" })
    const hook = (globalThis as { __alookResetAnalytics?: () => void }).__alookResetAnalytics
    expect(typeof hook).toBe("function")
    hook?.()
    vi.advanceTimersByTime(10_000)
    expect(sendBeaconMock).not.toHaveBeenCalled()
  })

  it("tracks slow-path timers through rAF, supports cancel/preserve/overwrite/eviction/TTL, and fails open", async () => {
    const rafQueue: Array<() => void> = []
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: () => void) => { rafQueue.push(cb); return rafQueue.length }))

    startAnalyticsTimer("nav", "channel.switch", { surface: "channel" })
    vi.advanceTimersByTime(42)
    expect(finishAnalyticsTimer("nav", { afterPaint: true })).toBe(true)
    expect(finishAnalyticsTimer("nav")).toBe(false)
    vi.advanceTimersByTime(16)
    rafQueue.shift()?.()
    expect(rafQueue).toHaveLength(1)
    vi.advanceTimersByTime(18)
    rafQueue.shift()?.()

    startAnalyticsTimer("nav", "thread.open", { surface: "create" })
    startAnalyticsTimer("nav", "thread.open", { surface: "open", preserve: "create" })
    vi.advanceTimersByTime(25)
    expect(finishAnalyticsTimer("nav")).toBe(true)

    startAnalyticsTimer("cancelled", "inbox.jump", { surface: "inbox" })
    cancelAnalyticsTimer("cancelled")
    expect(finishAnalyticsTimer("cancelled")).toBe(false)

    startAnalyticsTimer("expired", "page.open", { surface: "docs" })
    vi.advanceTimersByTime(61_000)
    expect(finishAnalyticsTimer("expired")).toBe(false)

    for (let i = 0; i < 20; i += 1) startAnalyticsTimer(`k_${i}`, "channel.switch", { surface: "dm" })
    expect(finishAnalyticsTimer("k_0")).toBe(false)
    expect(finishAnalyticsTimer("k_19")).toBe(true)

    vi.stubGlobal("requestAnimationFrame", vi.fn(() => { throw new Error("raf blocked") }))
    startAnalyticsTimer("fail_open", "page.open", { surface: "page" })
    expect(() => finishAnalyticsTimer("fail_open", { afterPaint: true })).not.toThrow()

    flushAnalyticsEvents()
    const batches = await Promise.all(sendBeaconMock.mock.calls.map((c) => readBeaconPayload(c[1])))
    const events = batches.flatMap((b) => b.events)
    const primaryEvents = events.filter((e) => !String(e.name).startsWith("ui.span."))
    expect(primaryEvents.map((e) => [e.kind, e.name, e.surface, e.outcome])).toEqual([
      ["operation", "channel.switch", "channel", "ok"],
      ["operation", "thread.open", "create", "ok"],
      ["operation", "channel.switch", "dm", "ok"],
    ])
    expect(events.filter((e) => String(e.name).startsWith("ui.span.")).map((e) => e.name)).toEqual([
      "ui.span.render",
      "ui.span.paint_gpu",
    ])
    expect(Number(primaryEvents[0]?.durationMs)).toBeGreaterThanOrEqual(76)
    expect(primaryEvents[0]?.value).toBe(18)
    expect(Number(primaryEvents[1]?.durationMs)).toBeGreaterThanOrEqual(25)
  })

  it("cancels double-rAF between frame 1 and frame 2, guards hidden rAF1/rAF2 + throw fallback, and emits cold phase spans", async () => {
    const raf = stubFakeRafQueue()

    // Cancel between rAF 1 and rAF 2 -> cancels rAF 2 and emits nothing.
    startAnalyticsTimer("page.open", "page.open", { surface: "page" })
    expect(finishAnalyticsTimer("page.open", { afterPaint: true })).toBe(true)
    raf.flushNext(16)
    expect(raf.rafQueue.size).toBe(1)
    cancelAnalyticsTimer("page.open")
    expect(raf.cancelRafMock).toHaveBeenCalledTimes(1)
    expect(raf.rafQueue.size).toBe(0)
    flushAnalyticsEvents()
    expect(sendBeaconMock).not.toHaveBeenCalled()

    // Hidden during rAF1 and hidden during rAF2 both abort cleanly without emitting.
    startAnalyticsTimer("page.open", "page.open", { surface: "page" })
    expect(finishAnalyticsTimer("page.open", { afterPaint: true })).toBe(true)
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    raf.flushNext(16)
    expect(raf.rafQueue.size).toBe(0)
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })

    startAnalyticsTimer("page.open", "page.open", { surface: "page" })
    expect(finishAnalyticsTimer("page.open", { afterPaint: true })).toBe(true)
    raf.flushNext(16)
    expect(raf.rafQueue.size).toBe(1)
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    raf.flushNext(20)
    expect(raf.rafQueue.size).toBe(0)
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    flushAnalyticsEvents()
    expect(sendBeaconMock).not.toHaveBeenCalled()

    // Full cold multi-phase E2E + chunk/fetch/ui_paint spans + matchId peek/phase guards.
    expect(peekAnalyticsTimerToken("page.open")).toBe(0)
    markAnalyticsTimerPhase("page.open", "chunk_ready")
    const t1 = startAnalyticsTimer("page.open", "page.open", {
      surface: "doc",
      target: "cold",
      matchId: "pg_1",
    })
    expect(peekAnalyticsTimerToken("page.open", "pg_other")).toBe(0)
    expect(peekAnalyticsTimerToken("page.open", "pg_1")).toBe(t1)
    markAnalyticsTimerPhase("page.open", "chunk_ready", "pg_other")
    vi.advanceTimersByTime(40)
    markAnalyticsTimerPhase("page.open", "chunk_ready", "pg_1")
    markAnalyticsTimerPhase("page.open", "fetch_start", "pg_1")
    vi.advanceTimersByTime(110)
    markAnalyticsTimerPhase("page.open", "fetch_ready", "pg_1")
    expect(finishAnalyticsTimer("page.open", { afterPaint: true, matchId: "pg_1" })).toBe(true)
    raf.flushNext(15)
    raf.flushNext(27)
    flushAnalyticsEvents()

    const payload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    expect(payload.events.map((e) => [e.name, e.surface, e.target])).toEqual([
      ["page.open", "doc", "cold"],
      ["ui.span.chunk", "page.open", "chunk"],
      ["ui.span.fetch", "page.open", "fetch"],
      ["ui.span.render", "page.open", "render"],
      ["ui.span.paint_gpu", "page.open", "paint_gpu"],
    ])
    for (const evt of payload.events) {
      expect(parseAnalyticsEvent(evt)).not.toBeNull()
    }
    expect(Number(payload.events[0]?.durationMs)).toBeGreaterThanOrEqual(192)
    expect(payload.events[0]?.value).toBe(27)
    expect(Number(payload.events[1]?.durationMs)).toBeGreaterThanOrEqual(40)
    expect(Number(payload.events[2]?.durationMs)).toBeGreaterThanOrEqual(110)
    expect(Number(payload.events[3]?.durationMs)).toBeGreaterThanOrEqual(0)
    expect(Number(payload.events[4]?.durationMs)).toBeGreaterThanOrEqual(42)
    expect(payload.events[4]?.value).toBe(27)

    // Warm open (no cold chunk/fetch) also emits render + paint_gpu spans.
    sendBeaconMock.mockClear()
    startAnalyticsTimer("channel.switch", "channel.switch", { surface: "channel", target: "warm", matchId: "ch_warm" })
    vi.advanceTimersByTime(12)
    expect(finishAnalyticsTimer("channel.switch", { afterPaint: true, matchId: "ch_warm" })).toBe(true)
    raf.flushNext(14)
    raf.flushNext(19)
    flushAnalyticsEvents()
    const warmPayload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    expect(warmPayload.events.map((e) => [e.name, e.surface, e.target])).toEqual([
      ["channel.switch", "channel", "warm"],
      ["ui.span.render", "channel.switch", "render"],
      ["ui.span.paint_gpu", "channel.switch", "paint_gpu"],
    ])
    expect(Number(warmPayload.events[1]?.durationMs)).toBeGreaterThanOrEqual(12)
    expect(Number(warmPayload.events[2]?.durationMs)).toBeGreaterThanOrEqual(33)
    expect(warmPayload.events[2]?.value).toBe(19)

    // emitPhaseSpans: false emits only the primary operation event (no render/paint_gpu amplification).
    sendBeaconMock.mockClear()
    startAnalyticsTimer("search.query", "search.query", {
      surface: "quick_switcher",
      target: "warm",
      emitPhaseSpans: false,
    })
    vi.advanceTimersByTime(10)
    expect(finishAnalyticsTimer("search.query", { afterPaint: true })).toBe(true)
    raf.flushNext(14)
    raf.flushNext(16)
    flushAnalyticsEvents()
    const noSpanPayload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    expect(noSpanPayload.events.map((e) => e.name)).toEqual(["search.query"])

    // WebKit/Safari UA sends plain UTF-8 string via sendBeacon (never Blob) to avoid unload 0-byte 400s.
    sendBeaconMock.mockClear()
    const prevUa = Object.getOwnPropertyDescriptor(navigator, "userAgent")
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
    })
    try {
      trackAnalyticsEvent({ kind: "interaction", name: "ui.click", surface: "webkit", target: "save" })
      flushAnalyticsEvents()
      expect(typeof sendBeaconMock.mock.calls[0]?.[1]).toBe("string")
      const wkPayload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
      expect(wkPayload.events[0]).toMatchObject({ name: "ui.click", surface: "webkit" })

      // EdgiOS also runs on iOS WebKit and must use plain string sendBeacon.
      sendBeaconMock.mockClear()
      Object.defineProperty(navigator, "userAgent", {
        configurable: true,
        value: [
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
          "AppleWebKit/605.1.15 EdgiOS/120.0.0.0 Mobile/15E148",
        ].join(" "),
      })
      trackAnalyticsEvent({ kind: "interaction", name: "ui.click", surface: "edgios", target: "save" })
      flushAnalyticsEvents()
      expect(typeof sendBeaconMock.mock.calls[0]?.[1]).toBe("string")
    } finally {
      if (prevUa) Object.defineProperty(navigator, "userAgent", prevUa)
    }

    // rAF 2 throw falls back to frame1At without losing the event.
    sendBeaconMock.mockClear()
    let calls = 0
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: () => void) => {
      calls += 1
      if (calls === 1) {
        raf.rafQueue.set(1, cb)
        return 1
      }
      throw new Error("raf2 boom")
    }))
    startAnalyticsTimer("page.open", "page.open", { surface: "page" })
    expect(finishAnalyticsTimer("page.open", { afterPaint: true })).toBe(true)
    raf.flushNext(19)
    flushAnalyticsEvents()
    const fallbackPayload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    expect(fallbackPayload.events[0]).toMatchObject({ name: "page.open", outcome: "ok", value: 19 })
  })

  it("catches up cross-midnight dau.ping on visibilitychange visible and clears remembered account on account reset", async () => {
    vi.setSystemTime(new Date("2026-12-20T15:59:50.000Z"))
    trackDailyActivePing("usr_long_tab")
    flushAnalyticsEvents()
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    document.dispatchEvent(new Event("visibilitychange"))
    flushAnalyticsEvents()
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)

    vi.setSystemTime(new Date("2026-12-20T16:00:05.000Z"))
    document.dispatchEvent(new Event("visibilitychange"))
    flushAnalyticsEvents()
    expect(sendBeaconMock).toHaveBeenCalledTimes(2)
    const day2Payload = await readBeaconPayload(sendBeaconMock.mock.calls[1]?.[1])
    expect(day2Payload.events).toEqual([expect.objectContaining({ kind: "activity", name: "dau.ping" })])

    clearAnalyticsAccountState()
    vi.setSystemTime(new Date("2026-12-21T16:00:05.000Z"))
    document.dispatchEvent(new Event("visibilitychange"))
    flushAnalyticsEvents()
    expect(sendBeaconMock).toHaveBeenCalledTimes(2)
  })

  it("drops afterPaint rAF past 60s TTL, cancels queued rAF on cancel/account-reset, and guards token-scoped cancel", async () => {
    const rafCallbacks = new Map<number, () => void>()
    let nextRafId = 1
    const cancelRafMock = vi.fn((id: number) => { rafCallbacks.delete(id) })
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: () => void) => { const id = nextRafId++; rafCallbacks.set(id, cb); return id }))
    vi.stubGlobal("cancelAnimationFrame", cancelRafMock)

    startAnalyticsTimer("page.open", "page.open", { surface: "page" })
    vi.advanceTimersByTime(50)
    expect(finishAnalyticsTimer("page.open", { afterPaint: true })).toBe(true)
    vi.advanceTimersByTime(61_000)
    while (rafCallbacks.size > 0) {
      const pending = [...rafCallbacks.values()]
      rafCallbacks.clear()
      for (const cb of pending) cb()
    }
    flushAnalyticsEvents()
    expect(sendBeaconMock).not.toHaveBeenCalled()

    startAnalyticsTimer("page.open", "page.open", { surface: "page" })
    expect(finishAnalyticsTimer("page.open", { afterPaint: true })).toBe(true)
    cancelAnalyticsTimer("page.open")
    expect(cancelRafMock).toHaveBeenCalledTimes(1)
    for (const cb of [...rafCallbacks.values()]) cb()
    flushAnalyticsEvents()
    expect(sendBeaconMock).not.toHaveBeenCalled()

    startAnalyticsTimer("page.open", "page.open", { surface: "page" })
    expect(finishAnalyticsTimer("page.open", { afterPaint: true })).toBe(true)
    clearAnalyticsAccountState()
    expect(cancelRafMock).toHaveBeenCalledTimes(2)
    for (const cb of [...rafCallbacks.values()]) cb()
    flushAnalyticsEvents()
    expect(sendBeaconMock).not.toHaveBeenCalled()

    const staleToken = startAnalyticsTimer("nav", "thread.open", { surface: "create" })
    startAnalyticsTimer("nav", "channel.switch", { surface: "channel" })
    cancelAnalyticsTimer("nav", staleToken)
    expect(finishAnalyticsTimer("nav")).toBe(true)
    flushAnalyticsEvents()
    const payload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    expect(payload.events).toEqual([expect.objectContaining({ name: "channel.switch", surface: "channel", outcome: "ok" })])
  })

  it("enforces matchId anti-theft without consuming the timer and propagates matchId on preserve", async () => {
    startAnalyticsTimer("nav", "inbox.jump", { surface: "inbox", matchId: "th_target" })
    vi.advanceTimersByTime(15)
    expect(finishAnalyticsTimer("nav", { matchId: "ch_other" })).toBe(false)
    expect(finishAnalyticsTimer("nav")).toBe(false)
    expect(finishAnalyticsTimer("nav", { matchId: "th_target" })).toBe(true)
    expect(finishAnalyticsTimer("nav", { matchId: "th_target" })).toBe(false)

    startAnalyticsTimer("nav", "thread.open", { surface: "create" })
    vi.advanceTimersByTime(30)
    startAnalyticsTimer("nav", "thread.open", { surface: "open", preserve: "create", matchId: "th_new" })
    expect(finishAnalyticsTimer("nav", { matchId: "ch_parent" })).toBe(false)
    expect(finishAnalyticsTimer("nav", { matchId: "th_new" })).toBe(true)

    flushAnalyticsEvents()
    const batches = await Promise.all(sendBeaconMock.mock.calls.map((c) => readBeaconPayload(c[1])))
    const events = batches.flatMap((b) => b.events)
    expect(events.map((e) => [e.name, e.surface, e.outcome])).toEqual([
      ["inbox.jump", "inbox", "ok"],
      ["thread.open", "create", "ok"],
    ])
  })

  it("binds lifecycle on startAnalyticsTimer, skips arming while hidden, clears timers/rAFs on hide, and classifies *TimeoutError as timeout", async () => {
    const rafCallbacks = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextRafId++
      rafCallbacks.set(id, cb)
      return id
    })
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafCallbacks.delete(id)
    })

    // startAnalyticsTimer alone binds visibilitychange (no prior trackAnalyticsEvent needed)
    startAnalyticsTimer("nav", "channel.switch", { surface: "channel", matchId: "ch_bg" })
    startAnalyticsTimer("page.open", "page.open", { surface: "page" })
    expect(finishAnalyticsTimer("page.open", { afterPaint: true })).toBe(true)

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    document.dispatchEvent(new Event("visibilitychange"))
    // Arming a new timer while hidden returns 0 and leaves no pending timer
    expect(startAnalyticsTimer("nav", "channel.switch", { surface: "channel", matchId: "ch_hidden" })).toBe(0)
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })

    expect(cancelRafSpy).toHaveBeenCalledTimes(1)
    expect(finishAnalyticsTimer("nav", { matchId: "ch_bg" })).toBe(false)
    expect(finishAnalyticsTimer("nav", { matchId: "ch_hidden" })).toBe(false)
    for (const cb of [...rafCallbacks.values()]) cb(0)
    flushAnalyticsEvents()
    expect(sendBeaconMock).not.toHaveBeenCalled()

    const customTimeout = Object.assign(new Error("Conversation read timed out"), { name: "ConversationReadTimeoutError" })
    await expect(measureAnalyticsOperation("conversation.load", () => Promise.reject(customTimeout), { surface: "older" })).rejects.toBe(customTimeout)
    flushAnalyticsEvents()
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)
    const payload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    expect(payload.events).toEqual([
      expect.objectContaining({ name: "conversation.load", surface: "older", outcome: "timeout", errorCode: "timeout" }),
    ])
  })

  it("failAnalyticsTimer classifies errors/abort/timeout, preserves matchId, honors token guard, and fails open", async () => {
    expect(failAnalyticsTimer("missing", new Error("boom"))).toBe(false)

    const t1 = startAnalyticsTimer("nav", "thread.open", { surface: "create" })
    vi.advanceTimersByTime(18)
    expect(failAnalyticsTimer("nav", Object.assign(new Error("fail"), { status: 502 }), t1)).toBe(true)
    expect(failAnalyticsTimer("nav", new Error("already finished"), t1)).toBe(false)

    const t2 = startAnalyticsTimer("nav", "thread.open", { surface: "create", matchId: "th_1" })
    vi.advanceTimersByTime(12)
    expect(failAnalyticsTimer("nav", new DOMException("aborted", "AbortError"), t2)).toBe(true)

    const t3 = startAnalyticsTimer("nav", "thread.open", { surface: "create" })
    vi.advanceTimersByTime(9)
    expect(failAnalyticsTimer("nav", new DOMException("timed out", "TimeoutError"), t3)).toBe(true)

    const staleToken = startAnalyticsTimer("nav", "thread.open", { surface: "create" })
    const newerToken = startAnalyticsTimer("nav", "channel.switch", { surface: "channel", matchId: "ch_2" })
    expect(failAnalyticsTimer("nav", new Error("stale failure"), staleToken)).toBe(false)
    expect(failAnalyticsTimer("nav", Object.assign(new Error("limited"), { code: "RATE_LIMITED" }), newerToken)).toBe(true)

    const throwingToken = startAnalyticsTimer("nav", "thread.open", { surface: "create" })
    const throwingError = { get name() { throw new Error("boom") } }
    expect(failAnalyticsTimer("nav", throwingError, throwingToken)).toBe(false)

    flushAnalyticsEvents()
    const payload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    expect(payload.events.map((e) => [e.name, e.surface, e.outcome, e.errorCode])).toEqual([
      ["thread.open", "create", "error", "http_502"],
      ["thread.open", "create", "cancelled", "aborted"],
      ["thread.open", "create", "timeout", "timeout"],
      ["channel.switch", "channel", "error", "rate_limited"],
    ])
  })

  it("drops WAE events, DAU pings, and skips anon/DAU storage writes in embedded mode", () => {
    const previousHref = window.location.href
    const previousWindow = window
    window.history.replaceState({}, "", "/tools/codex-config-generator?embed=1")
    sessionStorage.clear()
    localStorage.clear()
    try {
      trackAnalyticsEvent({ kind: "interaction", name: "cta.click", surface: "tools", target: "copy" })
      trackDailyActivePing("acc_embed_query")
      flushAnalyticsEvents()
      expect(sendBeaconMock).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(sessionStorage.getItem("alook:analytics-anon-id")).toBeNull()
      expect(localStorage.length).toBe(0)

      window.history.replaceState({}, "", "/tools/codex-config-generator")
      vi.stubGlobal("window", new Proxy(previousWindow, {
        get: (target, key) => (key === "top" ? {} : Reflect.get(target, key, target)),
      }))
      trackDailyActivePing("acc_embed_iframe")
      flushAnalyticsEvents()
      expect(sendBeaconMock).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(localStorage.length).toBe(0)
    } finally {
      vi.stubGlobal("window", previousWindow)
      window.history.replaceState({}, "", previousHref)
    }
  })

  it("emits app.boot ui.span.pre_mount anchored to navigationStart once without altering duration", async () => {
    const perfNowSpy = vi.spyOn(performance, "now")
    perfNowSpy.mockReturnValue(420)
    const firstPreMount = readInitialBootPreMountMs()
    expect(firstPreMount).toBe(420)
    expect(readInitialBootPreMountMs()).toBeUndefined()

    const raf = stubFakeRafQueue()
    try {
      perfNowSpy.mockReturnValue(430)
      startAnalyticsTimer("app.boot", "app.boot", {
        surface: "channel",
        target: "cold",
        preMountMs: firstPreMount,
      })
      perfNowSpy.mockReturnValue(490)
      markAnalyticsTimerPhase("app.boot", "fetch_start")
      perfNowSpy.mockReturnValue(550)
      markAnalyticsTimerPhase("app.boot", "fetch_ready")
      perfNowSpy.mockReturnValue(580)
      expect(finishAnalyticsTimer("app.boot", { afterPaint: true, paintStartAt: 565 })).toBe(true)
      perfNowSpy.mockReturnValue(596)
      raf.flushNext(0)
      perfNowSpy.mockReturnValue(612)
      raf.flushNext(0)

      flushAnalyticsEvents()
      const payload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
      for (const ev of payload.events) {
        expect(parseAnalyticsEvent(ev)).not.toBeNull()
      }
      const boot = payload.events.find((e) => e.name === "app.boot")
      const preMount = payload.events.find((e) => e.name === "ui.span.pre_mount")
      expect(boot).toMatchObject({ name: "app.boot", surface: "channel", target: "cold", outcome: "ok" })
      expect(Number(boot?.durationMs)).toBeGreaterThanOrEqual(150)
      expect(Number(boot?.durationMs)).toBeLessThan(300)
      expect(preMount).toMatchObject({
        name: "ui.span.pre_mount",
        surface: "app.boot",
        target: "pre_mount",
        outcome: "ok",
        durationMs: 420,
      })
    } finally {
      vi.unstubAllGlobals()
      perfNowSpy.mockRestore()
    }
  })

  it("measures account_switch.converge across in-app and reload handoffs with 0-PII", async () => {
    sessionStorage.clear()
    const raf = stubFakeRafQueue()
    try {
      // 1. In-app account switch handoff
      markAccountSwitchPending("in_app")
      const inAppToken = claimAccountSwitchTimer("user_b")
      expect(inAppToken).toBeGreaterThan(0)
      expect(claimAccountSwitchTimer("user_b")).toBe(0)
      vi.advanceTimersByTime(15)
      markAnalyticsTimerPhase("account_switch.converge", "fetch_start", "user_b")
      vi.advanceTimersByTime(40)
      markAnalyticsTimerPhase("account_switch.converge", "fetch_ready", "user_b")
      vi.advanceTimersByTime(10)
      expect(finishAnalyticsTimer("account_switch.converge", { matchId: "user_b", afterPaint: true })).toBe(true)
      raf.flushNext(16)
      raf.flushNext(16)
      flushAnalyticsEvents()
      const inAppPayload = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])

      // 2. Reload handoff stores strictly numeric timestamp in sessionStorage (zero PII)
      markAccountSwitchPending("reload")
      const rawStored = sessionStorage.getItem("alook:account-switch-started-at")
      expect(rawStored).toMatch(/^\d+$/)
      resetAnalyticsFoundationForTests()
      sessionStorage.setItem("alook:account-switch-started-at", rawStored!)
      const reloadToken = claimAccountSwitchTimer("user_c")
      expect(reloadToken).toBeGreaterThan(0)
      expect(sessionStorage.getItem("alook:account-switch-started-at")).toBeNull()
      vi.advanceTimersByTime(25)
      expect(finishAnalyticsTimer("account_switch.converge", { matchId: "user_c", afterPaint: true })).toBe(true)
      raf.flushNext(16)
      raf.flushNext(16)

      flushAnalyticsEvents()
      const reloadPayload = await readBeaconPayload(sendBeaconMock.mock.calls[1]?.[1])
      const allEvents = [...inAppPayload.events, ...reloadPayload.events]
      for (const ev of allEvents) {
        expect(parseAnalyticsEvent(ev)).not.toBeNull()
        expect(JSON.stringify(ev)).not.toContain("user_b")
        expect(JSON.stringify(ev)).not.toContain("user_c")
      }
      const switches = allEvents.filter((e) => e.name === "account_switch.converge")
      expect(switches.map((e) => [e.surface, e.target])).toEqual([
        ["community", "in_app"],
        ["community", "reload"],
      ])
      expect(allEvents.some((e) => e.name === "ui.span.fetch" && e.surface === "account_switch.converge")).toBe(true)
      expect(allEvents.some((e) => (
        e.name === "ui.span.paint_gpu" && e.surface === "account_switch.converge"
      ))).toBe(true)

      // 3. In-memory reload handoff cleans sessionStorage immediately on claim
      markAccountSwitchPending("reload")
      expect(sessionStorage.getItem("alook:account-switch-started-at")).toMatch(/^\d+$/)
      expect(claimAccountSwitchTimer("user_d")).toBeGreaterThan(0)
      expect(sessionStorage.getItem("alook:account-switch-started-at")).toBeNull()
      cancelAnalyticsTimer("account_switch.converge")

      // 4. P1-3(a): Reload handoff preserves full elapsedMs even when elapsedMs > performance.now()
      const perfNowSpy = vi.spyOn(performance, "now").mockReturnValue(300)
      try {
        resetAnalyticsFoundationForTests()
        markAccountSwitchPending("reload")
        const reloadStarted = sessionStorage.getItem("alook:account-switch-started-at")!
        vi.advanceTimersByTime(1_200)
        resetAnalyticsFoundationForTests()
        sessionStorage.setItem("alook:account-switch-started-at", reloadStarted)
        expect(claimAccountSwitchTimer("user_reload_long")).toBeGreaterThan(0)
        perfNowSpy.mockReturnValue(340)
        expect(finishAnalyticsTimer("account_switch.converge", {
          matchId: "user_reload_long",
          afterPaint: true,
          paintStartAt: 330,
        })).toBe(true)
        perfNowSpy.mockReturnValue(356)
        raf.flushNext(0)
        perfNowSpy.mockReturnValue(372)
        raf.flushNext(0)
        flushAnalyticsEvents()
        const longReloadPayload = await readBeaconPayload(sendBeaconMock.mock.calls.at(-1)?.[1])
        const longSwitch = longReloadPayload.events.find((e) => e.name === "account_switch.converge")
        expect(longSwitch?.target).toBe("reload")
        expect(Number(longSwitch?.durationMs)).toBeGreaterThanOrEqual(1_250)

        // 5. P1-3(b): Repeated markAccountSwitchPending("in_app") preserves the earlier t0 timestamp
        resetAnalyticsFoundationForTests()
        perfNowSpy.mockReturnValue(500)
        markAccountSwitchPending("in_app")
        vi.advanceTimersByTime(260)
        markAccountSwitchPending("in_app")
        expect(claimAccountSwitchTimer("user_preserve_t0")).toBeGreaterThan(0)
        perfNowSpy.mockReturnValue(520)
        expect(finishAnalyticsTimer("account_switch.converge", {
          matchId: "user_preserve_t0",
          afterPaint: false,
        })).toBe(true)
        flushAnalyticsEvents()
        const preservedPayload = await readBeaconPayload(sendBeaconMock.mock.calls.at(-1)?.[1])
        const preservedSwitch = preservedPayload.events.find((e) => e.name === "account_switch.converge")
        expect(Number(preservedSwitch?.durationMs)).toBeGreaterThanOrEqual(270)
      } finally {
        perfNowSpy.mockRestore()
      }
    } finally {
      vi.unstubAllGlobals()
      sessionStorage.clear()
    }
  })

  it("P2-2: skips ui.span.pre_mount for non-/c SPA entries and consumes initial hidden-tab loads", () => {
    const perfNowSpy = vi.spyOn(performance, "now").mockReturnValue(5_000)
    const getEntriesSpy = vi.spyOn(performance, "getEntriesByType")
    const origVis = Object.getOwnPropertyDescriptor(document, "visibilityState")
    try {
      // Non-/c landing or /sign-in SPA entry returns undefined and consumes once
      resetAnalyticsFoundationForTests()
      getEntriesSpy.mockReturnValue([{ name: "https://alook.ai/sign-in", startTime: 0 } as PerformanceEntry])
      expect(readInitialBootPreMountMs()).toBeUndefined()

      // /contact must NOT falsely match /c prefix
      resetAnalyticsFoundationForTests()
      getEntriesSpy.mockReturnValue([{ name: "https://alook.ai/contact", startTime: 0 } as PerformanceEntry])
      expect(readInitialBootPreMountMs()).toBeUndefined()

      // Real /c/channels/... entry reports pre_mount ms once
      resetAnalyticsFoundationForTests()
      getEntriesSpy.mockReturnValue([{ name: "https://alook.ai/c/channels/c1", startTime: 0 } as PerformanceEntry])
      expect(readInitialBootPreMountMs()).toBe(5_000)
      expect(readInitialBootPreMountMs()).toBeUndefined()

      // Initial hidden tab consumes bootPreMountConsumed so later visibility does not log dwell time
      resetAnalyticsFoundationForTests()
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
      expect(readInitialBootPreMountMs()).toBeUndefined()
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
      expect(readInitialBootPreMountMs()).toBeUndefined()
    } finally {
      if (origVis) Object.defineProperty(document, "visibilityState", origVis)
      else Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
      getEntriesSpy.mockRestore()
      perfNowSpy.mockRestore()
    }
  })

  it("P2-1: clears pending account-switch handoff and sessionStorage when claimed in a hidden tab", () => {
    sessionStorage.clear()
    const origVis = Object.getOwnPropertyDescriptor(document, "visibilityState")
    try {
      resetAnalyticsFoundationForTests()
      markAccountSwitchPending("reload")
      expect(sessionStorage.getItem("alook:account-switch-started-at")).toMatch(/^\d+$/)
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
      expect(claimAccountSwitchTimer("user_hidden")).toBe(0)
      expect(sessionStorage.getItem("alook:account-switch-started-at")).toBeNull()

      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
      expect(claimAccountSwitchTimer("user_after_hidden")).toBe(0)
    } finally {
      if (origVis) Object.defineProperty(document, "visibilityState", origVis)
      else Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
      sessionStorage.clear()
    }
  })

  it("P2-2: startTaskDetailOpen without surface disarms pointerdown fallback cancel on direct store open", async () => {
    const { startTaskDetailOpen } = await import("@/lib/community/analytics/overlay-open-spans")
    resetAnalyticsFoundationForTests()
    const ptrToken = startTaskDetailOpen("msg_pd_direct", { surface: "tasks_card", pointerDown: true })
    expect(ptrToken).toBeGreaterThan(0)
    window.dispatchEvent(new Event("pointerup"))
    expect(startTaskDetailOpen("msg_pd_direct")).toBe(ptrToken)
    vi.advanceTimersByTime(500)
    expect(peekAnalyticsTimerToken("task_detail.load", "msg_pd_direct")).toBe(ptrToken)
    expect(finishAnalyticsTimer("task_detail.load", { matchId: "msg_pd_direct", afterPaint: false })).toBe(true)
    flushAnalyticsEvents()
    const payload = await readBeaconPayload(sendBeaconMock.mock.calls.at(-1)?.[1])
    expect(payload.events.some((e) => (
      e.name === "task_detail.load"
      && e.surface === "tasks_card"
      && e.outcome === "ok"
    ))).toBe(true)
  })

  it("emits ui.span.runtime_boot and anchors ui.span.render to max(fetchReadyAt, runtimeBootReadyAt) while keeping app.boot total intact", async () => {
    const raf = stubFakeRafQueue()
    // Case 1: Desktop runtime boot finishes AFTER profile fetch (4,000ms wait).
    resetAnalyticsFoundationForTests()
    sendBeaconMock.mockClear()
    startAnalyticsTimer("app.boot", "app.boot", {
      surface: "community",
      target: "cold",
      matchId: "u_desk",
    })
    markAnalyticsTimerPhase("app.boot", "fetch_start", "u_desk")
    vi.advanceTimersByTime(300)
    markAnalyticsTimerPhase("app.boot", "fetch_ready", "u_desk")
    // Wrong matchId must be ignored.
    markAnalyticsTimerPhase("app.boot", "runtime_boot_ready", "u_other")
    vi.advanceTimersByTime(3_700)
    markAnalyticsTimerPhase("app.boot", "runtime_boot_ready", "u_desk")
    // Duplicate mark is idempotent (preserves first runtimeBootReadyAt).
    vi.advanceTimersByTime(45)
    markAnalyticsTimerPhase("app.boot", "runtime_boot_ready", "u_desk")
    expect(finishAnalyticsTimer("app.boot", {
      afterPaint: true,
      matchId: "u_desk",
      paintStartAt: performance.now(),
    })).toBe(true)
    raf.flushNext(16)
    raf.flushNext(20)
    flushAnalyticsEvents()

    const payload1 = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    expect(payload1.events.map((e) => [e.name, e.surface, e.target])).toEqual([
      ["app.boot", "community", "cold"],
      ["ui.span.fetch", "app.boot", "fetch"],
      ["ui.span.runtime_boot", "app.boot", "runtime_boot"],
      ["ui.span.render", "app.boot", "render"],
      ["ui.span.paint_gpu", "app.boot", "paint_gpu"],
    ])
    for (const evt of payload1.events) {
      expect(parseAnalyticsEvent(evt)).not.toBeNull()
    }
    const byName1 = Object.fromEntries(payload1.events.map((e) => [e.name, Number(e.durationMs)]))
    expect(byName1["app.boot"]).toBeGreaterThanOrEqual(4_081)
    expect(byName1["ui.span.fetch"]).toBe(300)
    expect(byName1["ui.span.runtime_boot"]).toBe(4_000)
    expect(byName1["ui.span.render"]).toBe(45)
    expect(byName1["ui.span.paint_gpu"]).toBe(36)

    // Case 2: Desktop runtime boot finishes BEFORE profile fetch -> ui.span.render anchors to fetchReadyAt.
    resetAnalyticsFoundationForTests()
    sendBeaconMock.mockClear()
    startAnalyticsTimer("app.boot", "app.boot", {
      surface: "community",
      target: "cold",
      matchId: "u_desk2",
    })
    markAnalyticsTimerPhase("app.boot", "fetch_start", "u_desk2")
    vi.advanceTimersByTime(200)
    markAnalyticsTimerPhase("app.boot", "runtime_boot_ready", "u_desk2")
    vi.advanceTimersByTime(500)
    markAnalyticsTimerPhase("app.boot", "fetch_ready", "u_desk2")
    vi.advanceTimersByTime(30)
    expect(finishAnalyticsTimer("app.boot", {
      afterPaint: true,
      matchId: "u_desk2",
      paintStartAt: performance.now(),
    })).toBe(true)
    raf.flushNext(12)
    raf.flushNext(14)
    flushAnalyticsEvents()

    const payload2 = await readBeaconPayload(sendBeaconMock.mock.calls[0]?.[1])
    const byName2 = Object.fromEntries(payload2.events.map((e) => [e.name, Number(e.durationMs)]))
    expect(byName2["app.boot"]).toBeGreaterThanOrEqual(756)
    expect(byName2["ui.span.runtime_boot"]).toBe(200)
    expect(byName2["ui.span.fetch"]).toBe(700)
    expect(byName2["ui.span.render"]).toBe(30)
  })
})
