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
      // Idle preloads only the JS chunk — zero unsolicited background /messages fetches
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
      expect(preloadChunk).toHaveBeenCalledTimes(1)
      expect(apiFetchMock).not.toHaveBeenCalled()

      // Explicit user intent (hover/focus) warms the top unread channel into existing MessageWindowData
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

  it("gates warmup before authentication and skips channels whose cached window already covers throughSeq", async () => {
    const owner = await createCommunityQueryOwner("u_me")
    let sessionViewer: string | null | undefined = undefined
    owner.registry.bindAuthentication(() => sessionViewer, () => Promise.resolve())
    owner.registry.runtime.ws.actions.activateProfileAccount("u_me")
    owner.registry.runtime.ws.actions.grantServerAccess("srv-1")
    ingestReadStateSnapshot(owner.registry, { revision: 2, readStates: [] })

    const cachedMsg = messageResourceFixture({ id: "m-8", channelId: "ch-cached", seq: 8, content: "cached" })
    seedCommunityMessageWindow(owner.client, communityKeys.channelMessages("ch-cached"), {
      pages: [{ messages: [cachedMsg], hasMore: false }],
      pageParams: [undefined],
    })

    const preloadChunk = vi.fn()
    const Wrapper = ({ children }: PropsWithChildren) =>
      createElement(QueryClientProvider, { client: owner.client }, createElement(CommunityDbProvider, { registry: owner.registry }, children))

    const hook = renderHook(
      () => useInboxWarmup(owner.client, [{ channelId: "ch-cached", throughSeq: 8, serverId: "srv-1" }], preloadChunk),
      { wrapper: Wrapper },
    )
    try {
      await act(async () => {
        hook.result.current()
        await vi.advanceTimersByTimeAsync(2_000)
      })
      expect(apiFetchMock).not.toHaveBeenCalled()

      // Even after confirming online + hover prefetch, already-covered channel skips HTTP
      sessionViewer = "u_me"
      act(() => {
        owner.registry.confirmAuthentication()
        hook.result.current()
      })
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(apiFetchMock).not.toHaveBeenCalled()
    } finally {
      hook.unmount()
      await owner.client.cancelQueries()
      await owner.registry.cleanup()
      owner.client.clear()
    }
  })
})
