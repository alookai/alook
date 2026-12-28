// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import * as analyticsFoundation from "@/lib/analytics-foundation"
import { measurePosterPaint } from "./video-telemetry"

afterEach(() => {
  vi.restoreAllMocks()
})

const perfEntry = (fields: {
  startTime: number
  duration: number
  transferSize: number
  decodedBodySize: number
}) => ({ responseEnd: fields.startTime + fields.duration, ...fields }) as unknown as PerformanceEntry

describe("measurePosterPaint", () => {
  it("uses fresh PerformanceResourceTiming entries including 0ms cache hits", () => {
    const getEntries = vi.spyOn(performance, "getEntriesByName")
    getEntries.mockReturnValueOnce([
      perfEntry({ startTime: 59_000, duration: 140, transferSize: 18_432, decodedBodySize: 18_432 }),
    ])
    expect(measurePosterPaint("https://alook.example/p1.jpg", 1_000)).toEqual({
      target: "cold",
      durationMs: 140,
    })

    getEntries.mockReturnValueOnce([
      perfEntry({ startTime: 1_010, duration: 8, transferSize: 0, decodedBodySize: 18_432 }),
    ])
    expect(measurePosterPaint("https://alook.example/p2.jpg", 1_000)).toEqual({
      target: "warm",
      durationMs: 8,
    })

    // 0ms coarsened WebKit / memory / SW cache hit must classify as warm 0ms.
    getEntries.mockReturnValueOnce([
      perfEntry({ startTime: 1_010, duration: 0, transferSize: 0, decodedBodySize: 0 }),
    ])
    expect(measurePosterPaint("https://alook.example/p3.jpg", 1_000)).toEqual({
      target: "warm",
      durationMs: 0,
    })
  })

  it("rejects stale 59,089ms ResourceTiming entries on remount and guards missing performance.now clock", () => {
    vi.spyOn(analyticsFoundation, "analyticsNowMs").mockReturnValue(120_004)
    vi.spyOn(performance, "getEntriesByName").mockReturnValue([
      perfEntry({ startTime: 1_000, duration: 59_089, transferSize: 15_000, decodedBodySize: 15_000 }),
    ])

    expect(measurePosterPaint("https://alook.example/stale.jpg", 120_000)).toEqual({
      target: "warm",
      durationMs: 4,
    })
    expect(
      measurePosterPaint("https://alook.example/stale.jpg", 10_000, { wasOffscreen: true, visibleAtMs: null }),
    ).toEqual({
      target: "warm",
      durationMs: 0,
    })

    // Without performance.now(), fallbackStartMs is epoch Date.now() so monotonic entries are skipped safely.
    const origNow = performance.now
    Object.defineProperty(performance, "now", { configurable: true, value: undefined })
    try {
      vi.spyOn(analyticsFoundation, "analyticsNowMs").mockReturnValue(1_700_000_000_060)
      expect(measurePosterPaint("https://alook.example/stale.jpg", 1_700_000_000_000)).toEqual({
        target: "cold",
        durationMs: 60,
      })
    } finally {
      Object.defineProperty(performance, "now", { configurable: true, value: origNow })
    }
  })

  it("anchors fallback duration to visibleAtMs for lazy offscreen images and drops unmeasured offscreen loads", () => {
    vi.spyOn(performance, "getEntriesByName").mockReturnValue([])
    vi.spyOn(analyticsFoundation, "analyticsNowMs").mockReturnValue(59_040)

    expect(
      measurePosterPaint("https://alook.example/lazy.jpg", 0, { wasOffscreen: true, visibleAtMs: 59_000 }),
    ).toEqual({
      target: "cold",
      durationMs: 40,
    })
    expect(
      measurePosterPaint("https://alook.example/lazy.jpg", 0, { wasOffscreen: true, visibleAtMs: null }),
    ).toBeNull()

    vi.spyOn(analyticsFoundation, "analyticsNowMs").mockReturnValue(1_008)
    expect(measurePosterPaint("https://alook.example/fast.jpg", 1_000)).toEqual({
      target: "warm",
      durationMs: 8,
    })
  })

  it("resolves relative poster paths against document.baseURI / location.href and handles empty src", () => {
    const resolvedUrl = new URL("/media/v1/c/c1/a/v1/thumb/tok.sig", document.baseURI).href
    const entry = perfEntry({ startTime: 2_000, duration: 12, transferSize: 0, decodedBodySize: 4096 })
    vi.spyOn(performance, "getEntriesByName").mockImplementation((name) => (name === resolvedUrl ? [entry] : []))
    expect(measurePosterPaint("/media/v1/c/c1/a/v1/thumb/tok.sig", 2_000)).toEqual({
      target: "warm",
      durationMs: 12,
    })

    vi.spyOn(analyticsFoundation, "analyticsNowMs").mockReturnValue(505)
    expect(measurePosterPaint("", 500)).toEqual({ target: "warm", durationMs: 5 })
  })
})
