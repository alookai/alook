import { createElement, type PropsWithChildren } from "react"
import { QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { createCommunityQueryOwner, seedCommunityMessageWindow } from "@/test/community-query-owner"
import { messageProfilesFixture, messageResourceFixture } from "@/test/community-resource-fixtures"
import { communityKeys } from "@/lib/query-keys"
import { ingestReadStateSnapshot } from "@/lib/community-db/sync"
import { useInboxWarmup } from "./use-inbox-warmup"

const apiFetchMock = vi.fn()
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

beforeEach(() => {
  apiFetchMock.mockReset()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Object.defineProperty(navigator, "connection", { value: undefined, configurable: true })
})

describe("useInboxWarmup", () => {
  it("idle-preloads Inbox chunk + top-1 unread target after cold boot, then warms remaining on intent", async () => {
    const owner = await createCommunityQueryOwner("u_me")
    owner.registry.runtime.ws.actions.activateProfileAccount("u_me")
    owner.registry.runtime.ws.actions.grantServerAccess("srv-1")
    ingestReadStateSnapshot(owner.registry, { revision: 1, readStates: [] })

    const msg1 = messageResourceFixture({ id: "m-5", channelId: "ch-1", seq: 5, content: "warmed top-1 body" })
    const msg2 = messageResourceFixture({ id: "m-9", channelId: "ch-2", seq: 9, content: "warmed second body" })
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/community/channels/ch-1/messages")) {
        return { messages: [msg1], profiles: messageProfilesFixture([msg1]), hasMore: false }
      }
      if (path.startsWith("/api/community/channels/ch-2/messages")) {
        return { messages: [msg2], profiles: messageProfilesFixture([msg2]), hasMore: false }
      }
      throw new Error(`Unexpected fetch ${path}`)
    })
    const preloadChunk = vi.fn()
    const Wrapper = ({ children }: PropsWithChildren) =>
      createElement(QueryClientProvider, { client: owner.client }, createElement(CommunityDbProvider, { registry: owner.registry }, children))

    const hook = renderHook(
      ({ targets }: { targets: Array<{ channelId: string; throughSeq: number; serverId?: string }> }) =>
        useInboxWarmup(owner.client, targets, preloadChunk),
      {
        initialProps: {
          targets: [
            { channelId: "ch-1", throughSeq: 5, serverId: "srv-1" },
            { channelId: "ch-2", throughSeq: 9, serverId: "srv-1" },
          ],
        },
        wrapper: Wrapper,
      },
    )
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(750) })
      expect(preloadChunk).not.toHaveBeenCalled()
      expect(apiFetchMock).not.toHaveBeenCalled()

      // JS chunk preloads after 1s + idle without prematurely fetching unread /messages
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
      expect(preloadChunk).toHaveBeenCalledTimes(1)
      expect(apiFetchMock).not.toHaveBeenCalled()

      // Top-1 unread /messages prefetches after 4s + idle
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      expect(preloadChunk).toHaveBeenCalledTimes(1)
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
      expect(apiFetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/^\/api\/community\/channels\/ch-1\/messages/),
        expect.anything(),
      )
      expect(owner.registry.collections.messages.get("m-5")?.content).toBe("warmed top-1 body")
      expect(owner.registry.collections.messages.get("m-9")).toBeUndefined()

      await act(async () => {
        hook.result.current()
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(apiFetchMock).toHaveBeenCalledTimes(2)
      expect(apiFetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/^\/api\/community\/channels\/ch-2\/messages/),
        expect.anything(),
      )
      expect(owner.registry.collections.messages.get("m-9")?.content).toBe("warmed second body")
    } finally {
      hook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("does not trigger idle chunk preload during cold boot even when requestIdleCallback runs immediately, cancels on unmount, and still preloads immediately on hover/focus intent", async () => {
    const owner = await createCommunityQueryOwner("u_me")
    const idleCallbacks = new Map<number, () => void>()
    let nextIdleHandle = 1
    const requestIdleCallbackSpy = vi.fn((callback: () => void) => {
      const handle = nextIdleHandle++
      idleCallbacks.set(handle, callback)
      return handle
    })
    const cancelIdleCallbackSpy = vi.fn((handle: number) => {
      idleCallbacks.delete(handle)
    })
    vi.stubGlobal("requestIdleCallback", requestIdleCallbackSpy)
    vi.stubGlobal("cancelIdleCallback", cancelIdleCallbackSpy)

    const preloadChunk = vi.fn()
    const Wrapper = ({ children }: PropsWithChildren) =>
      createElement(QueryClientProvider, { client: owner.client }, createElement(CommunityDbProvider, { registry: owner.registry }, children))

    const earlyHook = renderHook(() => useInboxWarmup(owner.client, [], preloadChunk), { wrapper: Wrapper })
    await act(async () => { await vi.advanceTimersByTimeAsync(750) })
    expect(requestIdleCallbackSpy).not.toHaveBeenCalled()
    expect(preloadChunk).not.toHaveBeenCalled()
    earlyHook.unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(requestIdleCallbackSpy).not.toHaveBeenCalled()
    expect(preloadChunk).not.toHaveBeenCalled()

    const midHook = renderHook(() => useInboxWarmup(owner.client, [], preloadChunk), { wrapper: Wrapper })
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(requestIdleCallbackSpy).toHaveBeenCalledTimes(1)
    expect(preloadChunk).not.toHaveBeenCalled()
    midHook.unmount()
    expect(cancelIdleCallbackSpy).toHaveBeenCalledTimes(1)
    expect(idleCallbacks.size).toBe(0)

    const liveHook = renderHook(() => useInboxWarmup(owner.client, [], preloadChunk), { wrapper: Wrapper })
    try {
      await act(async () => { liveHook.result.current() })
      expect(preloadChunk).toHaveBeenCalledTimes(1)

      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      expect(requestIdleCallbackSpy).toHaveBeenCalledTimes(2)
      for (const cb of [...idleCallbacks.values()]) cb()
      expect(preloadChunk).toHaveBeenCalledTimes(2)
    } finally {
      liveHook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("gates warmup before authentication, honors Data Saver, and skips covered/multi-page/evicted/active windows", async () => {
    const owner = await createCommunityQueryOwner("u_me")
    let sessionViewer: string | null | undefined = undefined
    owner.registry.bindAuthentication(() => sessionViewer, () => Promise.resolve())
    owner.registry.runtime.ws.actions.activateProfileAccount("u_me")
    owner.registry.runtime.ws.actions.grantServerAccess("srv-1")
    ingestReadStateSnapshot(owner.registry, { revision: 2, readStates: [] })

    const m8 = messageResourceFixture({ id: "m-8", channelId: "ch-covered", seq: 8, content: "covered" })
    seedCommunityMessageWindow(owner.client, communityKeys.channelMessages("ch-covered"), {
      pages: [{ messages: [m8], hasMore: false }],
      pageParams: [{ mode: "newest" }],
    })

    const m2 = messageResourceFixture({ id: "m-2", channelId: "ch-multi", seq: 2, content: "p2" })
    const m3 = messageResourceFixture({ id: "m-3", channelId: "ch-multi", seq: 3, content: "p1" })
    seedCommunityMessageWindow(owner.client, communityKeys.channelMessages("ch-multi"), {
      pages: [{ messages: [m3], hasMore: true }, { messages: [m2], hasMore: false }],
      pageParams: [{ mode: "newest" }, { mode: "older", cursor: "c" }],
    })

    const m1 = messageResourceFixture({ id: "m-1", channelId: "ch-evicted", seq: 1, content: "old" })
    seedCommunityMessageWindow(owner.client, communityKeys.channelMessages("ch-evicted"), {
      pages: [{ messages: [m1], hasMore: false, hasMoreNewer: true, newerCursor: "n" }],
      pageParams: [{ mode: "older", cursor: "old-c" }],
    })

    const m4 = messageResourceFixture({ id: "m-4", channelId: "ch-active", seq: 4, content: "active" })
    seedCommunityMessageWindow(owner.client, communityKeys.channelMessages("ch-active"), {
      pages: [{ messages: [m4], hasMore: false }],
      pageParams: [{ mode: "newest" }],
    })
    const activeQuery = owner.client.getQueryCache().find({ queryKey: communityKeys.channelMessages("ch-active"), exact: true })!
    const isActiveSpy = vi.spyOn(activeQuery, "isActive").mockReturnValue(true)

    const anchoredKey = communityKeys.channelMessagesWindow("ch-active-anchored", { mode: "anchorSeq", anchorSeq: 1 })
    owner.client.setQueryData(anchoredKey, {
      pages: [{ messages: [{ id: "m-1", seq: 1 }], hasMore: false, hasMoreNewer: true, newerCursor: "n" }],
      pageParams: [{ mode: "anchorSeq", anchorSeq: 1 }],
    })
    const activeAnchoredQuery = owner.client.getQueryCache().find({ queryKey: anchoredKey, exact: true })!
    const isActiveAnchoredSpy = vi.spyOn(activeAnchoredQuery, "isActive").mockReturnValue(true)

    const mStaleOld = messageResourceFixture({ id: "m-10", channelId: "ch-stale-single", seq: 10, content: "old" })
    const mStaleNew = messageResourceFixture({ id: "m-12", channelId: "ch-stale-single", seq: 12, content: "fresh" })
    seedCommunityMessageWindow(owner.client, communityKeys.channelMessages("ch-stale-single"), {
      pages: [{ messages: [mStaleOld], hasMore: false }],
      pageParams: [{ mode: "newest" }],
    })
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/community/channels/ch-stale-single/messages")) {
        return { messages: [mStaleOld, mStaleNew], profiles: messageProfilesFixture([mStaleOld, mStaleNew]), hasMore: false }
      }
      throw new Error(`Unexpected fetch ${path}`)
    })

    const targets = [
      { channelId: "ch-covered", throughSeq: 8, serverId: "srv-1" },
      { channelId: "ch-multi", throughSeq: 10, serverId: "srv-1" },
      { channelId: "ch-evicted", throughSeq: 10, serverId: "srv-1" },
      { channelId: "ch-active", throughSeq: 10, serverId: "srv-1" },
      { channelId: "ch-active-anchored", throughSeq: 120, serverId: "srv-1" },
      { channelId: "ch-stale-single", throughSeq: 12, serverId: "srv-1" },
    ]
    const preloadChunk = vi.fn()
    const Wrapper = ({ children }: PropsWithChildren) =>
      createElement(QueryClientProvider, { client: owner.client }, createElement(CommunityDbProvider, { registry: owner.registry }, children))

    const hook = renderHook(() => useInboxWarmup(owner.client, targets, preloadChunk), { wrapper: Wrapper })
    try {
      // Pre-auth: skips all HTTP
      await act(async () => { hook.result.current(); await vi.advanceTimersByTimeAsync(0) })
      expect(apiFetchMock).not.toHaveBeenCalled()

      // Authenticated + Data Saver enabled: still skips all HTTP
      sessionViewer = "u_me"
      Object.defineProperty(navigator, "connection", { value: { saveData: true }, configurable: true })
      await act(async () => {
        owner.registry.confirmAuthentication()
        hook.result.current()
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(apiFetchMock).not.toHaveBeenCalled()

      // Data Saver disabled: warms ONLY the inactive single-page newest stale window
      Object.defineProperty(navigator, "connection", { value: { saveData: false }, configurable: true })
      await act(async () => { hook.result.current(); await vi.advanceTimersByTimeAsync(0) })
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
      expect(apiFetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/^\/api\/community\/channels\/ch-stale-single\/messages/),
        expect.anything(),
      )
      expect(owner.registry.collections.messages.get("m-12")?.content).toBe("fresh")
    } finally {
      isActiveSpy.mockRestore()
      isActiveAnchoredSpy.mockRestore()
      hook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("skips unread message prefetch for the active currentChannelId or any in-flight conversation entry query", async () => {
    const owner = await createCommunityQueryOwner("u_me")
    owner.registry.runtime.ws.actions.activateProfileAccount("u_me")
    owner.registry.runtime.ws.actions.grantServerAccess("srv-1")
    ingestReadStateSnapshot(owner.registry, { revision: 3, readStates: [] })

    owner.registry.runtime.ui.actions.setCurrentChannelId("ch-current")

    let resolveEntry!: (value: unknown) => void
    const entryPromise = new Promise((resolve) => { resolveEntry = resolve })
    void owner.client.query({
      queryKey: communityKeys.conversationEntry("ch-entry-fetching", { preferTail: true }),
      queryFn: () => entryPromise,
    }).catch(() => undefined)

    const freshMsg = messageResourceFixture({ id: "m-20", channelId: "ch-other", seq: 20, content: "ok" })
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/community/channels/ch-other/messages")) {
        return { messages: [freshMsg], profiles: messageProfilesFixture([freshMsg]), hasMore: false }
      }
      throw new Error(`Unexpected fetch ${path}`)
    })

    const targets = [
      { channelId: "ch-current", throughSeq: 10, serverId: "srv-1" },
      { channelId: "ch-entry-fetching", throughSeq: 10, serverId: "srv-1" },
      { channelId: "ch-other", throughSeq: 20, serverId: "srv-1" },
    ]
    const Wrapper = ({ children }: PropsWithChildren) =>
      createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )
    const hook = renderHook(() => useInboxWarmup(owner.client, targets, vi.fn()), { wrapper: Wrapper })
    try {
      await act(async () => {
        hook.result.current()
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
      expect(apiFetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/^\/api\/community\/channels\/ch-other\/messages/),
        expect.anything(),
      )
    } finally {
      resolveEntry({})
      hook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("warms Inbox chunk and top-1 unread target on idle right after the first post-boot channel switch settles, without double-warming", async () => {
    const owner = await createCommunityQueryOwner("u_me")
    owner.registry.runtime.ws.actions.activateProfileAccount("u_me")
    owner.registry.runtime.ws.actions.grantServerAccess("srv-1")
    ingestReadStateSnapshot(owner.registry, { revision: 4, readStates: [] })

    const unreadMsg = messageResourceFixture({ id: "m-42", channelId: "ch-unread", seq: 42, content: "inbox unread" })
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/community/channels/ch-unread/messages")) {
        return { messages: [unreadMsg], profiles: messageProfilesFixture([unreadMsg]), hasMore: false }
      }
      throw new Error(`Unexpected fetch ${path}`)
    })

    const preloadChunk = vi.fn()
    const Wrapper = ({ children }: PropsWithChildren) =>
      createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )
    const hook = renderHook(
      () => useInboxWarmup(owner.client, [{ channelId: "ch-unread", throughSeq: 42, serverId: "srv-1" }], preloadChunk),
      { wrapper: Wrapper },
    )
    try {
      // Cold boot records initial channel without firing warmup
      await act(async () => {
        owner.registry.runtime.ui.actions.setCurrentChannelId("ch-boot")
        await vi.advanceTimersByTimeAsync(100)
      })
      expect(preloadChunk).not.toHaveBeenCalled()
      expect(apiFetchMock).not.toHaveBeenCalled()

      // Switch to destination channel while its message window is still fetching: wait until settled
      let resolveDest!: (value: unknown) => void
      const destPromise = new Promise((resolve) => { resolveDest = resolve })
      void owner.client.query({
        queryKey: communityKeys.conversationEntry("ch-dest", { preferTail: true }),
        queryFn: () => destPromise,
      }).catch(() => undefined)
      await act(async () => {
        owner.registry.runtime.ui.actions.setCurrentChannelId("ch-dest")
        await vi.advanceTimersByTimeAsync(100)
      })
      expect(preloadChunk).not.toHaveBeenCalled()
      expect(apiFetchMock).not.toHaveBeenCalled()

      // Once destination channel settles, idle warmup fires promptly (< 1s fallback)
      await act(async () => {
        resolveDest({ messages: [messageResourceFixture({ id: "m-dest", channelId: "ch-dest", seq: 1 })] })
        await Promise.resolve()
        await vi.advanceTimersByTimeAsync(300)
      })
      expect(preloadChunk).toHaveBeenCalledTimes(1)
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
      expect(apiFetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/^\/api\/community\/channels\/ch-unread\/messages/),
        expect.anything(),
      )

      // Advancing past original 1s / 4s fallback timers must not double-preload
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(preloadChunk).toHaveBeenCalledTimes(1)
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
    } finally {
      hook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("cleans up post-switch watchers after the 4s fallback completes so later channel switches never double-warm", async () => {
    const owner = await createCommunityQueryOwner("u_me")
    owner.registry.runtime.ws.actions.activateProfileAccount("u_me")
    owner.registry.runtime.ws.actions.grantServerAccess("srv-1")
    ingestReadStateSnapshot(owner.registry, { revision: 5, readStates: [] })

    const unreadMsg = messageResourceFixture({ id: "m-51", channelId: "ch-unread-4s", seq: 51, content: "4s unread" })
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/community/channels/ch-unread-4s/messages")) {
        return { messages: [unreadMsg], profiles: messageProfilesFixture([unreadMsg]), hasMore: false }
      }
      throw new Error(`Unexpected fetch ${path}`)
    })

    const preloadChunk = vi.fn()
    const Wrapper = ({ children }: PropsWithChildren) =>
      createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )
    const hook = renderHook(
      () => useInboxWarmup(
        owner.client,
        [{ channelId: "ch-unread-4s", throughSeq: 51, serverId: "srv-1" }],
        preloadChunk,
      ),
      { wrapper: Wrapper },
    )
    try {
      await act(async () => {
        owner.registry.runtime.ui.actions.setCurrentChannelId("ch-boot-stay")
        await vi.advanceTimersByTimeAsync(6_000)
      })
      expect(preloadChunk).toHaveBeenCalledTimes(1)
      expect(apiFetchMock).toHaveBeenCalledTimes(1)

      // Later channel switch after 4s fallback must not double-preload or keep QueryCache watcher firing
      seedCommunityMessageWindow(owner.client, communityKeys.channelMessages("ch-later"), {
        pages: [{
          messages: [messageResourceFixture({ id: "m-later", channelId: "ch-later", seq: 1 })],
          hasMore: false,
        }],
        pageParams: [{ mode: "newest" }],
      })
      await act(async () => {
        owner.registry.runtime.ui.actions.setCurrentChannelId("ch-later")
        await vi.advanceTimersByTimeAsync(1_000)
      })
      expect(preloadChunk).toHaveBeenCalledTimes(1)
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
    } finally {
      hook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("keeps unread prefetch armed when an early switch settles before attention targets load", async () => {
    const owner = await createCommunityQueryOwner("u_me")
    owner.registry.runtime.ws.actions.activateProfileAccount("u_me")
    owner.registry.runtime.ws.actions.grantServerAccess("srv-1")
    ingestReadStateSnapshot(owner.registry, { revision: 6, readStates: [] })

    const unreadMsg = messageResourceFixture({
      id: "m-62",
      channelId: "ch-unread-late",
      seq: 62,
      content: "late attention unread",
    })
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/community/channels/ch-unread-late/messages")) {
        return { messages: [unreadMsg], profiles: messageProfilesFixture([unreadMsg]), hasMore: false }
      }
      throw new Error(`Unexpected fetch ${path}`)
    })

    const preloadChunk = vi.fn()
    const Wrapper = ({ children }: PropsWithChildren) =>
      createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )
    type WarmupTarget = { channelId: string; throughSeq: number; serverId?: string }
    const hook = renderHook(
      ({ targets }: { targets: WarmupTarget[] }) => useInboxWarmup(owner.client, targets, preloadChunk),
      { initialProps: { targets: [] as WarmupTarget[] }, wrapper: Wrapper },
    )
    try {
      await act(async () => {
        owner.registry.runtime.ui.actions.setCurrentChannelId("ch-boot-early")
        await vi.advanceTimersByTimeAsync(50)
      })
      // Destination channel is already settled in cache, while attention targets are still empty
      seedCommunityMessageWindow(owner.client, communityKeys.channelMessages("ch-dest-early"), {
        pages: [{
          messages: [messageResourceFixture({ id: "m-dest-early", channelId: "ch-dest-early", seq: 1 })],
          hasMore: false,
        }],
        pageParams: [{ mode: "newest" }],
      })
      await act(async () => {
        owner.registry.runtime.ui.actions.setCurrentChannelId("ch-dest-early")
        await vi.advanceTimersByTimeAsync(300)
      })
      // Chunk warms immediately on idle, while unread prefetch waits for targets instead of being dropped
      expect(preloadChunk).toHaveBeenCalledTimes(1)
      expect(apiFetchMock).not.toHaveBeenCalled()

      // Attention targets arrive before the 4s fallback and QueryCache notifies -> unread prefetch fires
      hook.rerender({ targets: [{ channelId: "ch-unread-late", throughSeq: 62, serverId: "srv-1" }] })
      await act(async () => {
        owner.client.setQueryData(["community", "attention"], { unread: 1 })
        await Promise.resolve()
        await vi.advanceTimersByTimeAsync(300)
      })
      expect(preloadChunk).toHaveBeenCalledTimes(1)
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
      expect(apiFetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/^\/api\/community\/channels\/ch-unread-late\/messages/),
        expect.anything(),
      )

      // Advancing past 4s fallback must not double-prefetch
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
    } finally {
      hook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })

  it("supersedes a slow pending idle chunk warmup immediately when first channel switch settles", async () => {
    const idleCallbacks = new Map<number, () => void>()
    let nextIdleId = 1
    vi.stubGlobal("requestIdleCallback", vi.fn((cb: () => void) => {
      const id = nextIdleId++
      idleCallbacks.set(id, cb)
      return id
    }))
    vi.stubGlobal("cancelIdleCallback", vi.fn((id: number) => {
      idleCallbacks.delete(id)
    }))

    const owner = await createCommunityQueryOwner()
    const preloadChunk = vi.fn()
    const Wrapper = ({ children }: PropsWithChildren) =>
      createElement(
        QueryClientProvider,
        { client: owner.client },
        createElement(CommunityDbProvider, { registry: owner.registry }, children),
      )
    const hook = renderHook(
      () => useInboxWarmup(
        owner.client,
        [{ channelId: "ch-unread-sup", throughSeq: 12, serverId: "srv-1" }],
        preloadChunk,
      ),
      { wrapper: Wrapper },
    )
    try {
      await act(async () => {
        owner.registry.runtime.ui.actions.setCurrentChannelId("ch-boot-sup")
        // 1_000ms timer fires and queues a slow idle callback that has not run yet
        await vi.advanceTimersByTimeAsync(1_050)
      })
      expect(preloadChunk).not.toHaveBeenCalled()
      expect(idleCallbacks.size).toBe(1)

      seedCommunityMessageWindow(owner.client, communityKeys.channelMessages("ch-dest-sup"), {
        pages: [{
          messages: [messageResourceFixture({ id: "m-dest-sup", channelId: "ch-dest-sup", seq: 1 })],
          hasMore: false,
        }],
        pageParams: [{ mode: "newest" }],
      })
      await act(async () => {
        owner.registry.runtime.ui.actions.setCurrentChannelId("ch-dest-sup")
      })
      // Post-switch settle supersedes the stalled idle callback immediately (0 extra wait)
      expect(preloadChunk).toHaveBeenCalledTimes(1)

      // Flushing any remaining idle callbacks must never double-invoke preloadChunk
      await act(async () => {
        for (const cb of [...idleCallbacks.values()]) cb()
        await vi.advanceTimersByTimeAsync(5_000)
      })
      expect(preloadChunk).toHaveBeenCalledTimes(1)
    } finally {
      hook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })
})
