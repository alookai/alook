import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import React from "react"
import { QueryClient, useQueryClient } from "@tanstack/react-query"
import { act, render, waitFor } from "@/test/react-dom-harness"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { communityKeys } from "@/lib/query-keys"

let queryClient: QueryClient
const createQueryClient = vi.hoisted(() => vi.fn())
const restoreResult = vi.hoisted(() => ({ current: "success" as "success" | "error" }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }) }))
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ isPending: true, data: null, error: null }), currentSessionViewer: () => undefined }))
vi.mock("@tanstack/react-query-devtools", () => ({ ReactQueryDevtools: () => null }))
vi.mock("@tanstack/react-query-persist-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-query-persist-client")>()
  return {
    ...actual,
    persistQueryClientRestore: vi.fn(async () => {
      if (restoreResult.current === "error") throw new Error("restore failed")
    }),
  }
})
vi.mock("@/lib/query-client", () => ({ createQueryClient }))
const flushPendingPersist = vi.hoisted(() => vi.fn(async () => undefined))
const createIdbPersisterMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/query-persister", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/query-persister")>(),
  createIdbPersister: (...args: unknown[]) => {
    createIdbPersisterMock(...args)
    return {
      persistClient: vi.fn(),
      restoreClient: vi.fn(),
      removeClient: vi.fn(),
      retireAccount: vi.fn(),
      rememberAccountIdentity: vi.fn(),
      isCurrent: async () => true,
      flushPendingPersist,
    }
  },
}))
vi.mock("@/lib/community-db/sync", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/community-db/sync")>(), installCommunityDbSync: () => () => undefined }))
import { QueryProvider } from "./query-provider"
import { getMediaCacheAdapter } from "@/components/remote-image/remote-image-attempt"

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  createQueryClient.mockReset(); createQueryClient.mockReturnValue(queryClient)
  restoreResult.current = "success"
})
afterEach(async () => {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0)); await getCommunityDbRegistry(queryClient)?.cleanup(); queryClient.clear()
  })
})

const QueryProviderHost = QueryProvider as React.ComponentType<{
  userId: string
  children?: React.ReactNode
}>

function mount(userId: string, children: React.ReactNode = "content", strict = false) {
  const tree = React.createElement(QueryProviderHost, { userId }, children)
  return render(strict ? React.createElement(React.StrictMode, null, tree) : tree)
}

describe("QueryProvider profile account lifecycle", () => {
  it("cancels retirement during Strict Mode replay and cleans up the final owner once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    try {
      const renderer = mount("viewer-strict", "content", true)
      const registry = getCommunityDbRegistry(queryClient)!, cleanup = vi.spyOn(registry, "cleanup")
      await act(async () => vi.advanceTimersByTimeAsync(0))
      expect(cleanup).not.toHaveBeenCalled()
      act(() => renderer.unmount())
      expect(cleanup).not.toHaveBeenCalled()
      await act(async () => vi.advanceTimersByTimeAsync(0))
      expect(cleanup).toHaveBeenCalledOnce()
      expect(registry.runtime.lifecycle.get().active).toBe(false)
    } finally { vi.useRealTimers() }
  })
  it("keeps the account owner alive while a revealed Suspense subtree is hidden", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    function Child({ blocked }: { blocked: boolean }) {
      if (blocked) throw pending
      return React.createElement("span", null, "resolved account")
    }
    const tree = (blocked: boolean) =>
      React.createElement(
        React.Suspense,
        {
          fallback: React.createElement("div", { "data-testid": "session-pending" }, "pending"),
        },
        React.createElement(
          QueryProviderHost,
          { userId: "viewer-suspended" },
          React.createElement(Child, { blocked }),
        ),
      )
    const renderer = render(tree(false))
    const registry = getCommunityDbRegistry(queryClient)!
    const cleanup = vi.spyOn(registry, "cleanup")
    const key = communityKeys.bots()
    queryClient.setQueryData(key, { bots: [{ id: "owned-bot" }] })
    try {
      await act(async () => vi.advanceTimersByTimeAsync(0))
      act(() => renderer.rerender(tree(true)))
      expect(renderer.container.querySelector('[data-testid="session-pending"]')).not.toBeNull()
      await act(async () => vi.advanceTimersByTimeAsync(0))
      expect(cleanup).not.toHaveBeenCalled()
      expect(getCommunityDbRegistry(queryClient)).toBe(registry)
      expect(registry.runtime.lifecycle.get().active).toBe(true)
      expect(queryClient.getQueryData(key)).toEqual({ bots: [{ id: "owned-bot" }] })
      await act(async () => { release(); renderer.rerender(tree(false)); await vi.advanceTimersByTimeAsync(300) })
      expect(renderer.container.querySelector('[data-testid="session-pending"]')).toBeNull()
      expect(getCommunityDbRegistry(queryClient)).toBe(registry)
      expect(queryClient.getQueryData(key)).toEqual({ bots: [{ id: "owned-bot" }] })
      expect(cleanup).not.toHaveBeenCalled()
      act(() => renderer.unmount())
      await act(async () => vi.advanceTimersByTimeAsync(0))
      expect(cleanup).toHaveBeenCalledOnce()
      expect(queryClient.getQueryCache().getAll()).toEqual([])
    } finally {
      release()
      act(() => renderer.unmount())
      await act(async () => vi.advanceTimersByTimeAsync(300))
      vi.useRealTimers()
    }
  })
  it("owns the new account before restore while the prior owner remains isolated", async () => {
    const previous = await createCommunityQueryOwner("viewer-a")
    const observed: string[] = []
    function Probe() {
      const runtime = useCommunityRuntime(), client = useQueryClient()
      React.useLayoutEffect(() => { observed.push(runtime.ws.get().profileViewerId!); expect(client).toBe(queryClient) }, [client, runtime])
      return null
    }
    const renderer = mount("viewer-b", React.createElement(Probe))
    await waitFor(() => expect(observed).toContain("viewer-b"))
    expect(previous.registry.runtime.ws.get().profileViewerId).toBe("viewer-a")
    expect(getCommunityDbRegistry(queryClient)?.accountId).toBe("viewer-b")
    act(() => renderer.unmount())
  })
  it("releases restore without invalidating current native resources", async () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")
    const renderer = mount("viewer-b")
    await getCommunityDbRegistry(queryClient)!.ready
    expect(invalidate).not.toHaveBeenCalled()
    act(() => renderer.unmount())
  })
  it("confirms the new viewer and empty canonical baseline after restore failure", async () => {
    restoreResult.current = "error"
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")
    const renderer = mount("viewer-new")
    const registry = getCommunityDbRegistry(queryClient)!
    await registry.ready
    expect(registry.runtime.ws.get().profileViewerId).toBe("viewer-new")
    expect([...registry.collections.friendships.values()]).toEqual([])
    expect(registry.hasRestoredCollection("friendships")).toBe(false)
    expect(invalidate).not.toHaveBeenCalled()
    act(() => renderer.unmount())
  })
  it("releases collections after descendant subscriptions release on real retirement", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    try {
      let descendantReleased = false
      function Child() { React.useLayoutEffect(() => () => { descendantReleased = true }, []); return null }
      const renderer = mount("viewer-d", React.createElement(Child))
      const registry = getCommunityDbRegistry(queryClient)!, cleanup = vi.spyOn(registry, "cleanup")
      act(() => renderer.unmount())
      expect(descendantReleased).toBe(true)
      expect(cleanup).not.toHaveBeenCalled()
      await act(async () => vi.advanceTimersByTimeAsync(0))
      expect(cleanup).toHaveBeenCalledOnce()
      expect(queryClient.getQueryCache().getAll()).toEqual([])
    } finally { vi.useRealTimers() }
  })
  it("configures production persist throttling and flushes pending writes on pagehide and hidden visibilitychange", async () => {
    flushPendingPersist.mockClear()
    createIdbPersisterMock.mockClear()
    const renderer = mount("viewer-flush")
    const origVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    try {
      await getCommunityDbRegistry(queryClient)!.ready
      expect(createIdbPersisterMock).toHaveBeenCalledWith("viewer-flush", "community", { throttleTime: 2_500 })

      window.dispatchEvent(new Event("pagehide"))
      expect(flushPendingPersist).toHaveBeenCalledTimes(1)

      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
      document.dispatchEvent(new Event("visibilitychange"))
      expect(flushPendingPersist).toHaveBeenCalledTimes(2)

      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
      document.dispatchEvent(new Event("visibilitychange"))
      expect(flushPendingPersist).toHaveBeenCalledTimes(2)
    } finally {
      if (origVisibility) Object.defineProperty(document, "visibilityState", origVisibility)
      else delete (document as { visibilityState?: string }).visibilityState
      act(() => renderer.unmount())
    }
  })

  it("registers the media-cache adapter for an authenticated account and cleans up on unmount", async () => {
    expect(getMediaCacheAdapter()).toBeNull()
    const renderer = mount("viewer-media-cache")
    try {
      const adapter = getMediaCacheAdapter()
      expect(adapter).not.toBeNull()
      expect(adapter?.canCacheUrl("/api/community/channels/ch_1/attachments/att_1")).toBe(true)
      expect(adapter?.canCacheUrl("https://external.example/image.png")).toBe(false)
      expect(adapter?.peekObjectUrl("/api/community/channels/ch_1/attachments/att_1")).toBeNull()
      expect(await adapter?.readCachedObjectUrl("/api/community/channels/ch_1/attachments/att_1")).toBeNull()
      adapter?.warmCache("https://external.example/image.png")
    } finally {
      act(() => renderer.unmount())
    }
    expect(getMediaCacheAdapter()).toBeNull()
  })
})
