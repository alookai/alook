import "fake-indexeddb/auto"
import { get, set } from "idb-keyval"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { dehydrate, QueryClient } from "@tanstack/react-query"
import type { PersistedClient } from "@tanstack/react-query-persist-client"
import {
  cacheStore,
  cacheTransaction,
  isRecoverableIdbConnectionError,
  resetCacheStoreConnectionForTests,
} from "./query-cache-store"
import {
  createIdbPersister,
  PERSIST_BUSTER,
  PERSIST_CACHE_PREFIX,
} from "./query-persister"
import * as cacheStoreModule from "./query-cache-store"
import { canonicalChannelRow } from "./community-db/schema"
import { communityKeys } from "./query-keys"
import { channelResourceFixture, messageResourceFixture } from "@/test/community-resource-fixtures"

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { visibilityState: state },
  })
}

function makeSnapshot(userId: string, content: string): PersistedClient {
  const client = new QueryClient()
  client.setQueryData(communityKeys.communityDbCollection(userId, "channels"), [
    canonicalChannelRow({
      ...channelResourceFixture({ id: "c-1", type: "dm", serverId: null, name: "c-1" }),
      preview: content,
    }),
  ])
  client.setQueryData(communityKeys.communityDbCollection(userId, "messages"), [
    messageResourceFixture({ id: "m-1", channelId: "c-1", authorId: userId, seq: 1, content }),
  ])
  const result: PersistedClient = {
    timestamp: Date.now(),
    buster: PERSIST_BUSTER,
    clientState: dehydrate(client),
  }
  client.clear()
  return result
}

describe("query-cache-store WebKit background IDB recovery", () => {
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document")

  beforeEach(() => {
    resetCacheStoreConnectionForTests()
    setVisibility("visible")
  })

  afterEach(() => {
    vi.restoreAllMocks()
    resetCacheStoreConnectionForTests()
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument)
    else delete (globalThis as { document?: unknown }).document
  })

  it("classifies WebKit suspension and closed-connection errors accurately", () => {
    expect(
      isRecoverableIdbConnectionError(
        new DOMException("Attempt to get a record from database without an in-progress transaction", "UnknownError"),
      ),
    ).toBe(true)
    expect(isRecoverableIdbConnectionError(new DOMException("Closing", "InvalidStateError"))).toBe(true)
    expect(isRecoverableIdbConnectionError(new DOMException("Inactive", "TransactionInactiveError"))).toBe(true)
    expect(isRecoverableIdbConnectionError(new DOMException("Aborted", "AbortError"))).toBe(true)
    expect(isRecoverableIdbConnectionError(new Error("Connection to Indexed Database server lost"))).toBe(true)
    expect(isRecoverableIdbConnectionError(new DOMException("Optional read qualification unavailable", "UnknownError"))).toBe(false)
    expect(isRecoverableIdbConnectionError(new DOMException("Account capture unavailable", "UnknownError"))).toBe(false)
    expect(isRecoverableIdbConnectionError(new DOMException("Full", "QuotaExceededError"))).toBe(false)
    expect(isRecoverableIdbConnectionError(new TypeError("bad arg"))).toBe(false)
    expect(isRecoverableIdbConnectionError(null)).toBe(false)
  })

  it.each([
    ["UnknownError", "Attempt to get a record from database without an in-progress transaction"],
    ["InvalidStateError", "The database connection is closing"],
    ["TransactionInactiveError", "Transaction is not active"],
    ["AbortError", "Transaction aborted"],
  ] as const)("evicts stale DB handle and retries once when visible after %s (covering both cacheTransaction and idb-keyval)", async (errorName, message) => {
    await set("recovery-key", "saved-value", cacheStore)
    let openCalls = 0
    const realOpen = indexedDB.open.bind(indexedDB)
    vi.spyOn(indexedDB, "open").mockImplementation((...args) => {
      openCalls += 1
      return realOpen(...args)
    })

    // First, test direct idb-keyval get(..., cacheStore) recovery
    resetCacheStoreConnectionForTests()
    let failFirstGet = true
    const originalTx = IDBDatabase.prototype.transaction
    vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (this: IDBDatabase, ...args) {
      if (failFirstGet) {
        failFirstGet = false
        if (errorName === "InvalidStateError") {
          throw new DOMException(message, errorName)
        }
        const fakeStore = {
          get: () => {
            const req = {} as IDBRequest
            queueMicrotask(() => {
              Object.defineProperty(req, "error", { value: new DOMException(message, errorName) })
              req.onerror?.(new Event("error"))
            })
            return req
          },
          transaction: {
            oncomplete: null,
            onerror: null,
            onabort: null,
            error: new DOMException(message, errorName),
          },
        } as unknown as IDBObjectStore
        return { objectStore: () => fakeStore } as unknown as IDBTransaction
      }
      return originalTx.apply(this, args)
    })

    const value = await get("recovery-key", cacheStore)
    expect(value).toBe("saved-value")
    expect(openCalls).toBe(2)

    // Second, test cacheTransaction recovery
    let failFirstTx = true
    vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (this: IDBDatabase, ...args) {
      if (failFirstTx) {
        failFirstTx = false
        throw new DOMException(message, errorName)
      }
      return originalTx.apply(this, args)
    })

    const txValue = await cacheTransaction("readonly", async (store) => {
      return await new Promise<unknown>((resolve, reject) => {
        const req = store.get("recovery-key")
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
    })
    expect(txValue).toBe("saved-value")
    expect(openCalls).toBe(3)
  })

  it("evicts stale DB handle without retrying while document is hidden, then recovers once visible", async () => {
    await set("hidden-key", "preserved", cacheStore)
    resetCacheStoreConnectionForTests()
    setVisibility("hidden")

    let openCalls = 0
    const realOpen = indexedDB.open.bind(indexedDB)
    vi.spyOn(indexedDB, "open").mockImplementation((...args) => {
      openCalls += 1
      return realOpen(...args)
    })

    let failHidden = true
    const originalTx = IDBDatabase.prototype.transaction
    vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (this: IDBDatabase, ...args) {
      if (failHidden) {
        failHidden = false
        throw new DOMException("Attempt to get a record from database without an in-progress transaction", "UnknownError")
      }
      return originalTx.apply(this, args)
    })

    await expect(get("hidden-key", cacheStore)).rejects.toMatchObject({ name: "UnknownError" })
    expect(openCalls).toBe(1)

    setVisibility("visible")
    expect(await get("hidden-key", cacheStore)).toBe("preserved")
    expect(openCalls).toBe(2)
  })

  it("evicts cached DB handle on onclose and closes+evicts on onversionchange", async () => {
    const openedDbs: IDBDatabase[] = []
    const realOpen = indexedDB.open.bind(indexedDB)
    vi.spyOn(indexedDB, "open").mockImplementation((...args) => {
      const req = realOpen(...args)
      req.addEventListener("success", () => {
        openedDbs.push(req.result)
      })
      return req
    })

    await set("event-key", "v1", cacheStore)
    expect(openedDbs).toHaveLength(1)

    const firstDb = openedDbs[0]!
    firstDb.onclose?.(new Event("close"))
    await Promise.resolve()
    await Promise.resolve()

    expect(await get("event-key", cacheStore)).toBe("v1")
    expect(openedDbs).toHaveLength(2)

    const secondDb = openedDbs[1]!
    const closeSpy = vi.spyOn(secondDb, "close")
    secondDb.onversionchange?.(new Event("versionchange") as IDBVersionChangeEvent)
    await Promise.resolve()
    await Promise.resolve()
    expect(closeSpy).toHaveBeenCalledOnce()

    expect(await get("event-key", cacheStore)).toBe("v1")
    expect(openedDbs).toHaveLength(3)
  })

  it("retries once when db.onclose invalidates the active handle mid-operation even for an unclassified error", async () => {
    const openedDbs: IDBDatabase[] = []
    const realOpen = indexedDB.open.bind(indexedDB)
    vi.spyOn(indexedDB, "open").mockImplementation((...args) => {
      const req = realOpen(...args)
      req.addEventListener("success", () => {
        openedDbs.push(req.result)
      })
      return req
    })

    await set("mid-close-key", "alive", cacheStore)
    expect(openedDbs).toHaveLength(1)

    let failedOnce = false
    const originalTx = IDBDatabase.prototype.transaction
    vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (this: IDBDatabase, ...args) {
      if (!failedOnce) {
        failedOnce = true
        this.onclose?.(new Event("close"))
        throw new DOMException("Generic mid-close fault", "UnknownError")
      }
      return originalTx.apply(this, args)
    })

    expect(await get("mid-close-key", cacheStore)).toBe("alive")
    expect(openedDbs).toHaveLength(2)
  })

  it("does not silently retry generic UnknownError faults on a healthy handle or fresh indexedDB.open failures", async () => {
    await set("healthy-key", "value", cacheStore)
    let txCalls = 0
    const originalTx = IDBDatabase.prototype.transaction
    vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (this: IDBDatabase, ...args) {
      if (txCalls++ === 0) {
        throw new DOMException("Optional read qualification unavailable", "UnknownError")
      }
      return originalTx.apply(this, args)
    })

    await expect(get("healthy-key", cacheStore)).rejects.toThrow("Optional read qualification unavailable")
    expect(txCalls).toBe(1)

    vi.restoreAllMocks()
    resetCacheStoreConnectionForTests()
    const openSpy = vi.spyOn(indexedDB, "open").mockImplementationOnce(() => {
      const request = new IDBOpenDBRequest()
      Object.defineProperty(request, "error", {
        value: new DOMException("Account capture unavailable", "UnknownError"),
      })
      queueMicrotask(() => request.onerror?.call(request, new Event("error")))
      return request
    })

    await expect(get("healthy-key", cacheStore)).rejects.toThrow("Account capture unavailable")
    expect(openSpy).toHaveBeenCalledTimes(1)
  })

  it("defers completedVersion until commit succeeds so an aborted background persist re-persists on foreground", async () => {
    const user = "webkit-defer-commit"
    const persister = createIdbPersister(user)
    await persister.persistClient(makeSnapshot(user, "Initial"))

    setVisibility("hidden")
    const originalTx = cacheStoreModule.cacheTransaction
    let failWrite = true
    vi.spyOn(cacheStoreModule, "cacheTransaction").mockImplementation((mode, operation, options) => {
      if (failWrite && mode === "readwrite") {
        failWrite = false
        return Promise.reject(
          new DOMException("Attempt to get a record from database without an in-progress transaction", "UnknownError"),
        )
      }
      return originalTx(mode, operation, options)
    })

    await persister.persistClient(makeSnapshot(user, "Updated Draft"))
    // Previous persisted snapshot must remain intact (never wiped on transient IDB error)
    const rawBeforeForeground = await get<string>(`${PERSIST_CACHE_PREFIX}:${user}:client`, cacheStore)
    expect(rawBeforeForeground).toContain("Initial")

    // On foreground flush, queued snapshot MUST re-persist because completedVersion was not bumped
    setVisibility("visible")
    await persister.flushPendingPersist!()
    const restored = await createIdbPersister(user).restoreClient()
    const messages = restored?.clientState.queries.find((q) => q.queryKey[3] === "messages")?.state.data as Array<{ content: string }>
    expect(messages?.[0]?.content).toBe("Updated Draft")
  })

  it("fails closed on cold restore isCurrent()/getRetirementStatus() while preserving hidden lifecycle tolerance", async () => {
    const user = "webkit-fail-closed"
    const writer = createIdbPersister(user)
    await writer.persistClient(makeSnapshot(user, "Private Data"))

    setVisibility("hidden")
    vi.spyOn(cacheStoreModule, "cacheTransaction").mockRejectedValue(
      new DOMException("Attempt to get a record from database without an in-progress transaction", "UnknownError"),
    )

    const reader = createIdbPersister(user)
    // Cold-restore default (fallbackOnTimeout: false) MUST fail closed without throwing
    expect(await reader.isCurrent()).toBe(false)
    expect(await reader.getRetirementStatus?.()).toBe("device")
    expect(await reader.restoreClient()).toBeUndefined()
    // Active-tab hidden lifecycle (fallbackOnTimeout: true) MUST tolerate transient suspension
    expect(await reader.isCurrent({ fallbackOnTimeout: true })).toBe(true)
    expect(await reader.getRetirementStatus?.({ fallbackOnTimeout: true })).toBe("current")
    // flushPendingPersist must settle cleanly without unhandled rejection
    await expect(reader.flushPendingPersist!()).resolves.toBeUndefined()

    vi.restoreAllMocks()
    setVisibility("visible")
    // Stored bytes must NOT have been deleted by the failed hidden read
    const raw = await get<string>(`${PERSIST_CACHE_PREFIX}:${user}:client`, cacheStore)
    expect(raw).toContain("Private Data")
  })
})
