export type RuntimeHygieneResult = {
  pageErrors: string[]
  unhandledRejections: string[]
  consoleErrors: string[]
  failedAssetResponses: Array<{ url: string; status: number }>
}

export type PerformanceMetricsResult = {
  cls: number
  longTaskCount: number
  maxLongTaskMs: number
  mountDurationMs: number
  perturbationDurationMs: number
  domNodeCount: number
  domNodeDeltaAfterUnmount: number | null
}

export type RuntimeHygieneCollector = {
  snapshot: () => RuntimeHygieneResult
  dispose: () => void
}

function isExpectedMockApiUrl(url: string): boolean {
  try {
    const parsed = new URL(url, window.location.origin)
    return parsed.pathname.startsWith("/api/")
  } catch {
    return false
  }
}

function formatConsoleArg(arg: unknown): string {
  if (typeof arg === "string") return arg
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`
  try {
    return JSON.stringify(arg)
  } catch {
    return String(arg)
  }
}

const BENIGN_BROWSER_RESIZE_OBSERVER_RE =
  /ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)/

export function isBenignBrowserResizeObserverError(error: unknown): boolean {
  if (typeof error === "string") return BENIGN_BROWSER_RESIZE_OBSERVER_RE.test(error)
  if (!error || typeof error !== "object" || !("message" in error)) return false
  const { message } = error as { message?: unknown }
  return typeof message === "string" && BENIGN_BROWSER_RESIZE_OBSERVER_RE.test(message)
}

export function createRuntimeHygieneCollector(): RuntimeHygieneCollector {
  const pageErrors: string[] = []
  const unhandledRejections: string[] = []
  const consoleErrors: string[] = []
  const failedAssetResponses: Array<{ url: string; status: number }> = []
  const seenFailedUrls = new Set<string>()
  const resourceStartIndex = performance.getEntriesByType("resource").length

  const onError = (event: ErrorEvent) => {
    const msg = event.error instanceof Error
      ? `${event.error.name}: ${event.error.message}`
      : event.message || "Uncaught error"
    if (BENIGN_BROWSER_RESIZE_OBSERVER_RE.test(msg)) return
    pageErrors.push(msg)
  }

  const onRejection = (event: PromiseRejectionEvent) => {
    const reason = event.reason instanceof Error
      ? `${event.reason.name}: ${event.reason.message}`
      : String(event.reason)
    unhandledRejections.push(reason)
  }

  const originalConsoleError = console.error
  console.error = (...args: unknown[]) => {
    const rendered = args.map(formatConsoleArg).join(" ")
    if (!BENIGN_BROWSER_RESIZE_OBSERVER_RE.test(rendered)) {
      consoleErrors.push(rendered)
    }
    originalConsoleError.apply(console, args)
  }

  const originalFetch = window.fetch.bind(window)
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await originalFetch(input, init)
    const url = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url
    if (response.status >= 400) {
      const isApi = isExpectedMockApiUrl(url)
      if (!isApi || response.status === 501) {
        const key = `${response.status}:${url}`
        if (!seenFailedUrls.has(key)) {
          seenFailedUrls.add(key)
          failedAssetResponses.push({ url, status: response.status })
        }
      }
    }
    return response
  }

  window.addEventListener("error", onError)
  window.addEventListener("unhandledrejection", onRejection)

  return {
    snapshot() {
      const resources = performance.getEntriesByType("resource").slice(resourceStartIndex)
      for (const entry of resources) {
        const timing = entry as PerformanceResourceTiming & { responseStatus?: number }
        const status = timing.responseStatus
        if (typeof status === "number" && status >= 400) {
          const isApi = isExpectedMockApiUrl(timing.name)
          if (!isApi || status === 501) {
            const key = `${status}:${timing.name}`
            if (!seenFailedUrls.has(key)) {
              seenFailedUrls.add(key)
              failedAssetResponses.push({ url: timing.name, status })
            }
          }
        }
      }
      return {
        pageErrors: [...pageErrors],
        unhandledRejections: [...unhandledRejections],
        consoleErrors: [...consoleErrors],
        failedAssetResponses: [...failedAssetResponses],
      }
    },
    dispose() {
      window.removeEventListener("error", onError)
      window.removeEventListener("unhandledrejection", onRejection)
      console.error = originalConsoleError
      window.fetch = originalFetch
    },
  }
}

export type PerformanceMetricsCollector = {
  snapshot: (mountDurationMs: number, perturbationDurationMs: number, domNodeCount: number, domNodeDeltaAfterUnmount?: number | null) => PerformanceMetricsResult
  dispose: () => void
}

export function createPerformanceMetricsCollector(): PerformanceMetricsCollector {
  let cls = 0
  let longTaskCount = 0
  let maxLongTaskMs = 0
  const observers: PerformanceObserver[] = []

  if (typeof PerformanceObserver !== "undefined") {
    try {
      const clsObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const shift = entry as PerformanceEntry & { hadRecentInput?: boolean; value?: number }
          if (!shift.hadRecentInput && typeof shift.value === "number") {
            cls += shift.value
          }
        }
      })
      clsObserver.observe({ type: "layout-shift", buffered: false })
      observers.push(clsObserver)
    } catch {
      // Browser may not support layout-shift observer in all contexts.
    }

    try {
      const longTaskObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.duration > 50) {
            longTaskCount += 1
            if (entry.duration > maxLongTaskMs) {
              maxLongTaskMs = entry.duration
            }
          }
        }
      })
      longTaskObserver.observe({ type: "longtask", buffered: false })
      observers.push(longTaskObserver)
    } catch {
      // Browser may not support longtask observer in all contexts.
    }
  }

  return {
    snapshot(mountDurationMs, perturbationDurationMs, domNodeCount, domNodeDeltaAfterUnmount = null) {
      return {
        cls: Math.round(cls * 10000) / 10000,
        longTaskCount,
        maxLongTaskMs: Math.round(maxLongTaskMs * 10) / 10,
        mountDurationMs: Math.round(mountDurationMs * 10) / 10,
        perturbationDurationMs: Math.round(perturbationDurationMs * 10) / 10,
        domNodeCount,
        domNodeDeltaAfterUnmount,
      }
    },
    dispose() {
      for (const observer of observers) {
        observer.disconnect()
      }
    },
  }
}
