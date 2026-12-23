import { promisifyRequest, type UseStore } from "idb-keyval"
import { recordClientErrorBreadcrumb } from "@alook/shared/client-errors/collector"

const CACHE_DB_NAME = "keyval-store"
const CACHE_STORE_NAME = "keyval"

const RECOVERABLE_IDB_ERROR_NAMES = new Set([
  "InvalidStateError",
  "TransactionInactiveError",
  "AbortError",
])

const RECOVERABLE_IDB_MESSAGE_PATTERNS = [
  /without an in-progress transaction/i,
  /connection to indexed database server lost/i,
  /database connection is closing/i,
  /database has been closed/i,
  /backing store.*closed|connection.*closed/i,
]

export function isRecoverableIdbConnectionError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const name = "name" in error && typeof error.name === "string" ? error.name : ""
  if (RECOVERABLE_IDB_ERROR_NAMES.has(name)) return true
  const message = "message" in error && typeof error.message === "string" ? error.message : ""
  return RECOVERABLE_IDB_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden"
}

function createManagedIdbStore(dbName: string, storeName: string) {
  let dbPromise: Promise<IDBDatabase> | undefined

  const clearIfCurrent = (expected: Promise<IDBDatabase>) => {
    if (dbPromise === expected) {
      dbPromise = undefined
    }
  }

  const getDb = (): Promise<IDBDatabase> => {
    if (dbPromise) return dbPromise
    let opened: Promise<IDBDatabase>
    try {
      const request = indexedDB.open(dbName)
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(storeName)) {
          request.result.createObjectStore(storeName)
        }
      }
      opened = promisifyRequest(request)
    } catch (error) {
      return Promise.reject(error)
    }
    dbPromise = opened
    void opened.then(
      (db) => {
        db.onclose = () => {
          clearIfCurrent(opened)
        }
        db.onversionchange = () => {
          clearIfCurrent(opened)
          try {
            db.close()
          } catch {}
        }
      },
      () => {
        clearIfCurrent(opened)
      },
    )
    return opened
  }

  const runOnDb = async <T>(
    db: IDBDatabase,
    txMode: IDBTransactionMode,
    callback: (store: IDBObjectStore) => T | PromiseLike<T>,
  ): Promise<T> => {
    const store = db.transaction(storeName, txMode).objectStore(storeName)
    return await callback(store)
  }

  const useStore: UseStore = async <T>(
    txMode: IDBTransactionMode,
    callback: (store: IDBObjectStore) => T | PromiseLike<T>,
  ): Promise<T> => {
    const opened = getDb()
    const db = await opened
    try {
      return await runOnDb(db, txMode, callback)
    } catch (error) {
      recordClientErrorBreadcrumb("idb:err")
      const handleInvalidated = dbPromise !== opened
      if (!handleInvalidated && !isRecoverableIdbConnectionError(error)) throw error
      clearIfCurrent(opened)
      if (isDocumentHidden()) throw error
      const freshDb = await getDb()
      return await runOnDb(freshDb, txMode, callback)
    }
  }

  const resetForTests = () => {
    const current = dbPromise
    dbPromise = undefined
    if (current) {
      void current.then((db) => {
        try {
          db.close()
        } catch {}
      }).catch(() => undefined)
    }
  }

  return { useStore, resetForTests }
}

const managedCacheStore = createManagedIdbStore(CACHE_DB_NAME, CACHE_STORE_NAME)

export const cacheStore: UseStore = managedCacheStore.useStore

export function resetCacheStoreConnectionForTests(): void {
  managedCacheStore.resetForTests()
}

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
