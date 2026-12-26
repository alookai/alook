import { notifyManager, QueryClient } from "@tanstack/react-query"

export const PERSIST_MAX_AGE_MS = 24 * 60 * 60 * 1000

let microtaskSchedulerConfigured = false

function ensureMicrotaskNotifyScheduler(): void {
  if (microtaskSchedulerConfigured) return
  if (typeof window === "undefined" || typeof queueMicrotask !== "function") return
  microtaskSchedulerConfigured = true
  notifyManager.setScheduler((callback) => {
    queueMicrotask(callback)
  })
}

/**
 * Factory for a QueryClient with app defaults.
 *
 * Exported as a factory (not a singleton) so the provider component can hold
 * the instance in `useState(() => createQueryClient())`. That keeps queries
 * from being reset by React strict-mode double-invocation in dev, keeps SSR
 * safe (no module-scoped client shared across requests), and gives tests a
 * fresh client per render.
 *
 * Default `gcTime` is `Infinity` so TanStack Query never schedules/clears 24h
 * `setTimeout` GC timers whenever views unmount/remount across channel switches,
 * while still satisfying TanStack's `gcTime >= maxAge` requirement for persistence.
 * Persisted cache retention remains bounded by `PERSIST_MAX_AGE_MS` in the
 * persister `maxAge` and staleness checks, and queries that intentionally opt into
 * bounded retention override `gcTime` explicitly.
 */
export function createQueryClient(): QueryClient {
  ensureMicrotaskNotifyScheduler()
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 5_000,
        gcTime: Infinity,
        refetchOnWindowFocus: false,
        retry: 1,
      },
    },
  })
}
