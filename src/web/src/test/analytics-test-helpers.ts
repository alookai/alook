import { vi } from "vitest"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"

export function stubFakeRafQueue() {
  const rafQueue = new Map<number, () => void>()
  let nextRafId = 1
  const rafMock = vi.fn((cb: () => void) => {
    const id = nextRafId++
    rafQueue.set(id, cb)
    return id
  })
  const cancelRafMock = vi.fn((id: number) => {
    rafQueue.delete(id)
  })
  vi.stubGlobal("requestAnimationFrame", rafMock)
  vi.stubGlobal("cancelAnimationFrame", cancelRafMock)

  return {
    rafQueue,
    rafMock,
    cancelRafMock,
    flushNext(advanceMs: number) {
      vi.advanceTimersByTime(advanceMs)
      const entries = [...rafQueue.entries()]
      rafQueue.clear()
      for (const [, cb] of entries) cb()
    },
  }
}

export function captureAnalyticsBeaconEvents() {
  resetAnalyticsFoundationForTests()
  document.cookie = "alook_analytics_consent=; Max-Age=0; Path=/"
  const original = Object.getOwnPropertyDescriptor(navigator, "sendBeacon")
  const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
  Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })

  return {
    sendBeacon,
    async flushAndRead(): Promise<Array<Record<string, unknown>>> {
      flushAnalyticsEvents()
      const events: Array<Record<string, unknown>> = []
      for (const [url, body] of sendBeacon.mock.calls) {
        if (url !== "/api/analytics/events" || !body) continue
        const text = typeof body === "string" ? body : await (body as Blob).text()
        events.push(...(JSON.parse(text) as { events: Array<Record<string, unknown>> }).events)
      }
      sendBeacon.mockClear()
      return events
    },
    restore() {
      document.cookie = "alook_analytics_consent=; Max-Age=0; Path=/"
      resetAnalyticsFoundationForTests()
      if (original) Object.defineProperty(navigator, "sendBeacon", original)
      else Reflect.deleteProperty(navigator, "sendBeacon")
    },
  }
}
