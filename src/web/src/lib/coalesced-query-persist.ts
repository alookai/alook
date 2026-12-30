import { persistQueryClientSave, type PersistQueryClientOptions } from "@tanstack/react-query-persist-client"

const CACHE_EVENT_TYPES = new Set(["added", "removed", "updated"])

export const DEHYDRATE_COALESCE_MS = 200
const DEHYDRATE_IDLE_TIMEOUT_MS = 1_500

export interface CoalescedQueryPersistHandle {
  flush: () => Promise<void> | undefined
  unsubscribe: () => void
}

/**
 * Subscribes to QueryCache and MutationCache mutations and coalesces `dehydrate(queryClient)`
 * behind a short trailing timer (and `requestIdleCallback` when available) so bursts of cache
 * writes during navigation or network hydration do not synchronously block interactive frames.
 *
 * Callers must invoke `flush()` synchronously before `persister.flushPendingPersist()` (e.g. on
 * `pagehide` or `visibilitychange(hidden)`) so pending cache updates are dehydrated and queued
 * before the persister flushes to IndexedDB. Passing `coalesceMs <= 0` saves synchronously on
 * every cache event to preserve unthrottled test semantics.
 */
export function subscribeCoalescedQueryPersist(
  options: PersistQueryClientOptions & { coalesceMs: number },
): CoalescedQueryPersistHandle {
  const { coalesceMs, ...saveOptions } = options
  let timer: ReturnType<typeof setTimeout> | null = null
  let idleId: number | null = null
  let dirty = false
  let unsubscribed = false

  const runSave = (): Promise<void> =>
    persistQueryClientSave(saveOptions).catch((error: unknown) => {
      if (process.env.NODE_ENV !== "production") {
        console.error(error)
        console.warn("Encountered an error attempting to persist client cache to persisted location.")
      }
    })

  const clearScheduled = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (idleId !== null) {
      if (typeof globalThis.cancelIdleCallback === "function") {
        globalThis.cancelIdleCallback(idleId)
      }
      idleId = null
    }
  }

  const flush = (): Promise<void> | undefined => {
    clearScheduled()
    if (unsubscribed || !dirty) return undefined
    dirty = false
    return runSave()
  }

  const schedule = () => {
    if (unsubscribed) return
    if (coalesceMs <= 0) {
      void runSave()
      return
    }
    dirty = true
    if (timer !== null || idleId !== null) return
    timer = setTimeout(() => {
      timer = null
      if (unsubscribed || !dirty) return
      if (typeof globalThis.requestIdleCallback === "function") {
        idleId = globalThis.requestIdleCallback(
          () => {
            idleId = null
            void flush()
          },
          { timeout: DEHYDRATE_IDLE_TIMEOUT_MS },
        )
        return
      }
      void flush()
    }, coalesceMs)
  }

  const unsubscribeQueryCache = saveOptions.queryClient.getQueryCache().subscribe((event) => {
    if (CACHE_EVENT_TYPES.has(event.type)) schedule()
  })
  const unsubscribeMutationCache = saveOptions.queryClient.getMutationCache().subscribe((event) => {
    if (CACHE_EVENT_TYPES.has(event.type)) schedule()
  })

  return {
    flush,
    unsubscribe: () => {
      unsubscribed = true
      dirty = false
      clearScheduled()
      unsubscribeQueryCache()
      unsubscribeMutationCache()
    },
  }
}
