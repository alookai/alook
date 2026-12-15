import { createStore, promisifyRequest } from "idb-keyval"

export const cacheStore = createStore("keyval-store", "keyval")
export const IDB_RESTORE_TIMEOUT_MS = 3_000
export const IDB_RETIRE_TIMEOUT_MS = 10_000

export function withIdbRejectTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const guarded = promise.catch((error) => {
    if (timedOut) return undefined as T
    throw error
  })
  return Promise.race([
    guarded,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        reject(new DOMException("IndexedDB transaction timed out", "TimeoutError"))
      }, timeoutMs)
    }),
  ]).finally(() => {
    clearTimeout(timer)
  })
}

export function withIdbTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
  onTimeout?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const guarded = promise.then(
    (value) => value,
    (error) => {
      if (timedOut) return fallback
      throw error
    },
  )
  return Promise.race([
    guarded,
    new Promise<T>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        onTimeout?.()
        resolve(fallback)
      }, timeoutMs)
    }),
  ]).finally(() => {
    clearTimeout(timer)
  })
}

export async function cacheTransaction<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => Promise<T>,
  options?: { timeoutMs?: number },
): Promise<T> {
  const run = cacheStore(mode, async (store) => {
    const committed = promisifyRequest(store.transaction)
    try {
      const result = await operation(store)
      await committed
      return result
    } catch (error) {
      await committed.catch(() => undefined)
      throw error
    }
  })
  if (options?.timeoutMs === undefined) return run
  return withIdbRejectTimeout(run, options.timeoutMs)
}
