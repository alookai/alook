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
  it("idle-preloads only the Inbox chunk without unsolicited /messages fetches, and warms unread windows on user intent", async () => {
    const owner = await createCommunityQueryOwner("u_me")
    owner.registry.runtime.ws.actions.activateProfileAccount("u_me")
    owner.registry.runtime.ws.actions.grantServerAccess("srv-1")
    ingestReadStateSnapshot(owner.registry, { revision: 1, readStates: [] })

    const msg = messageResourceFixture({ id: "m-5", channelId: "ch-1", seq: 5, content: "warmed body" })
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.startsWith("/api/community/channels/ch-1/messages")) {
        return { messages: [msg], profiles: messageProfilesFixture([msg]), hasMore: false }
      }
      throw new Error(`Unexpected fetch ${path}`)
    })
    const preloadChunk = vi.fn()
    const Wrapper = ({ children }: PropsWithChildren) =>
      createElement(QueryClientProvider, { client: owner.client }, createElement(CommunityDbProvider, { registry: owner.registry }, children))

    const hook = renderHook(
      ({ targets }: { targets: Array<{ channelId: string; throughSeq: number; serverId?: string }> }) =>
        useInboxWarmup(owner.client, targets, preloadChunk),
      { initialProps: { targets: [{ channelId: "ch-1", throughSeq: 5, serverId: "srv-1" }] }, wrapper: Wrapper },
    )
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
      expect(preloadChunk).toHaveBeenCalledTimes(1)
      expect(apiFetchMock).not.toHaveBeenCalled()

      await act(async () => {
        hook.result.current()
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(apiFetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/^\/api\/community\/channels\/ch-1\/messages/),
        expect.anything(),
      )
      expect(owner.registry.collections.messages.get("m-5")?.content).toBe("warmed body")
    } finally {
      hook.unmount()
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
      hook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })
})
