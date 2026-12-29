import { AsyncLocalStorage } from "node:async_hooks"
import { afterAll, afterEach, beforeAll, vi } from "vitest"

if (typeof globalThis.AsyncLocalStorage === "undefined") {
  globalThis.AsyncLocalStorage = AsyncLocalStorage
}

const nativeTimers = globalThis.__alookNativeTimers ??= {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
}

function ensureNativeTimers() {
  vi.useRealTimers()
  if (globalThis.setTimeout !== nativeTimers.setTimeout) globalThis.setTimeout = nativeTimers.setTimeout
  if (globalThis.clearTimeout !== nativeTimers.clearTimeout) globalThis.clearTimeout = nativeTimers.clearTimeout
  if (globalThis.setInterval !== nativeTimers.setInterval) globalThis.setInterval = nativeTimers.setInterval
  if (globalThis.clearInterval !== nativeTimers.clearInterval) globalThis.clearInterval = nativeTimers.clearInterval
}

beforeAll(() => {
  ensureNativeTimers()
  globalThis.__alookResetAnalytics?.()
})

afterEach(() => {
  globalThis.__alookResetAnalytics?.()
})

afterAll(() => {
  globalThis.__alookResetAnalytics?.()
  vi.restoreAllMocks()
  ensureNativeTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetModules()
})
