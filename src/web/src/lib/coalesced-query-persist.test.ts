import { QueryClient } from "@tanstack/react-query"
import type { PersistedClient, Persister } from "@tanstack/react-query-persist-client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DEHYDRATE_COALESCE_MS, subscribeCoalescedQueryPersist } from "./coalesced-query-persist"

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function createMemoryPersister() {
  const saved: PersistedClient[] = []
  const persister: Persister = {
    persistClient: vi.fn((client: PersistedClient) => {
      saved.push(client)
    }),
    restoreClient: vi.fn(async () => undefined),
    removeClient: vi.fn(async () => undefined),
  }
  return { persister, saved }
}

describe("subscribeCoalescedQueryPersist", () => {
  it("coalesces a burst of cache writes into a single trailing dehydrate + persistClient call", () => {
    vi.useFakeTimers()
    const queryClient = new QueryClient()
    const { persister, saved } = createMemoryPersister()
    const handle = subscribeCoalescedQueryPersist({
      queryClient,
      persister,
      buster: "v3",
      coalesceMs: DEHYDRATE_COALESCE_MS,
    })

    queryClient.setQueryData(["a"], 1)
    queryClient.setQueryData(["b"], 2)
    queryClient.setQueryData(["c"], 3)
    expect(persister.persistClient).not.toHaveBeenCalled()

    vi.advanceTimersByTime(DEHYDRATE_COALESCE_MS - 1)
    expect(persister.persistClient).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(persister.persistClient).toHaveBeenCalledTimes(1)
    expect(saved[0]?.clientState.queries.map((q) => q.queryKey)).toEqual([["a"], ["b"], ["c"]])

    handle.unsubscribe()
  })

  it("flushes pending cache updates synchronously on flush() and clears the timer so no duplicate write fires", () => {
    vi.useFakeTimers()
    const queryClient = new QueryClient()
    const { persister, saved } = createMemoryPersister()
    const handle = subscribeCoalescedQueryPersist({
      queryClient,
      persister,
      buster: "v3",
      coalesceMs: DEHYDRATE_COALESCE_MS,
    })

    queryClient.setQueryData(["flush-key"], { ok: true })
    expect(persister.persistClient).not.toHaveBeenCalled()

    const pending = handle.flush()
    expect(pending).toBeInstanceOf(Promise)
    expect(persister.persistClient).toHaveBeenCalledTimes(1)
    expect(saved[0]?.clientState.queries.map((q) => q.queryKey)).toEqual([["flush-key"]])

    // Second flush with no new writes is a no-op and timer advance does not double-write.
    expect(handle.flush()).toBeUndefined()
    vi.advanceTimersByTime(DEHYDRATE_COALESCE_MS * 2)
    expect(persister.persistClient).toHaveBeenCalledTimes(1)

    handle.unsubscribe()
  })

  it("cancels pending trailing writes on unsubscribe so retired owners never persist late", () => {
    vi.useFakeTimers()
    const queryClient = new QueryClient()
    const { persister } = createMemoryPersister()
    const handle = subscribeCoalescedQueryPersist({
      queryClient,
      persister,
      buster: "v3",
      coalesceMs: DEHYDRATE_COALESCE_MS,
    })

    queryClient.setQueryData(["retired"], true)
    handle.unsubscribe()
    vi.advanceTimersByTime(DEHYDRATE_COALESCE_MS * 2)

    expect(persister.persistClient).not.toHaveBeenCalled()
    expect(handle.flush()).toBeUndefined()
  })

  it("persists immediately on every cache event when coalesceMs is 0", () => {
    const queryClient = new QueryClient()
    const { persister } = createMemoryPersister()
    const handle = subscribeCoalescedQueryPersist({
      queryClient,
      persister,
      buster: "v3",
      coalesceMs: 0,
    })

    queryClient.setQueryData(["immediate-1"], 1)
    queryClient.setQueryData(["immediate-2"], 2)
    // Each new setQueryData emits both "added" and "updated" cache events.
    expect(persister.persistClient).toHaveBeenCalledTimes(4)

    handle.unsubscribe()
  })

  it("defers coalesced dehydrate into requestIdleCallback when available and cancels it on flush/unsubscribe", () => {
    vi.useFakeTimers()
    let nextIdleId = 1
    const idleCallbacks = new Map<number, IdleRequestCallback>()
    const reqIdle = vi.fn((cb: IdleRequestCallback) => {
      const id = nextIdleId++
      idleCallbacks.set(id, cb)
      return id
    })
    const cancelIdle = vi.fn((id: number) => {
      idleCallbacks.delete(id)
    })
    vi.stubGlobal("requestIdleCallback", reqIdle)
    vi.stubGlobal("cancelIdleCallback", cancelIdle)
    try {
      const queryClient = new QueryClient()
      const { persister } = createMemoryPersister()
      const handle = subscribeCoalescedQueryPersist({
        queryClient,
        persister,
        buster: "v3",
        coalesceMs: DEHYDRATE_COALESCE_MS,
      })

      queryClient.setQueryData(["idle-key"], { v: 1 })
      vi.advanceTimersByTime(DEHYDRATE_COALESCE_MS)
      expect(reqIdle).toHaveBeenCalledTimes(1)
      expect(persister.persistClient).not.toHaveBeenCalled()

      // Running the idle callback executes the single coalesced persist.
      const firstCb = idleCallbacks.get(1)!
      idleCallbacks.delete(1)
      firstCb({ didTimeout: false, timeRemaining: () => 12 })
      expect(persister.persistClient).toHaveBeenCalledTimes(1)

      // Synchronous flush() cancels any pending idle callback and writes immediately.
      queryClient.setQueryData(["idle-key-2"], { v: 2 })
      vi.advanceTimersByTime(DEHYDRATE_COALESCE_MS)
      expect(reqIdle).toHaveBeenCalledTimes(2)
      handle.flush()
      expect(cancelIdle).toHaveBeenCalledWith(2)
      expect(persister.persistClient).toHaveBeenCalledTimes(2)

      handle.unsubscribe()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
