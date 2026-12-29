import { currentCommunityEventFixture, dmListRowFixture, messageResourceFixture, forumSidebarEnvelopeFixture, serverDirectoryFixture } from "@/test/community-resource-fixtures"
import { seedCanonicalFocusedChannel } from "../../../test/community-ws/test-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { ingestMessages, ingestServerDetail } from "@/lib/community-db/sync"
import { ApiError, CommunityApiError, CommunityResourceError } from "@/lib/errors"
import { getCapturedRuntime } from "../../../test/community-ws/test-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createCommunityDbRegistry, getCommunityDbRegistry } from "@/lib/community-db/collections"
import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { communityKeys } from "@/lib/query-keys"
import {
  capturedOnMessage,
  capturedOnReconnect,
  capturedQueryClient,
  cleanupCommunityWsHarness,
  flushEffects,
  getCommunityApiFetchMock,
  forumSidebarFixture,
  messageCreate,
  mountHook,
  resetHookMemoization,
  resetCommunityWsHarness,
  unmountHook,
} from "../../../test/community-ws/test-harness"





beforeEach(resetCommunityWsHarness)
afterEach(cleanupCommunityWsHarness)

async function flushMicrotasks(iterations = 12) {
  for (let index = 0; index < iterations; index += 1) await Promise.resolve()
}

describe("useCommunityWs — resyncs machines on WS reconnect", () => {
  it.each(["channelId", "secondaryChannelId"] as const)("keeps a captured %s in its own server when navigation switches servers before repair", async (field) => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const { communityWsReconnectPolicies } = await import("./registry")
    const { client, registry, runtime } = await createCommunityQueryOwner("scope-viewer")
    const subscriptions: Array<() => void> = []
    for (const serverId of ["server-A", "server-B"]) {
      const id = serverId === "server-A" ? "channel-A" : "channel-B"
      ingestServerDetail(registry, serverDirectoryFixture({ id: serverId, name: serverId, discriminator: "0001", description: "", icon: null, ownerId: "scope-viewer",
        categories: [{ id: "category-" + serverId, name: "Chats", channels: [{ id, name: id, active: false, unread: false }] }] }))
      ingestMessages(registry, id, [messageResourceFixture({ id: "message-" + id, channelId: id, content: id })])
      const queryKey = communityKeys.channelMessages(id)
      client.setQueryData(queryKey, { pages: [{ messages: [{ id: "message-" + id, seq: 1 }], latestSeq: 1, hasMore: false }], pageParams: [{ mode: "newest" }] })
      subscriptions.push(new QueryObserver(client, { queryKey, queryFn: async () => null, staleTime: Infinity }).subscribe(() => {}))
    }
    runtime.ui.actions.setCurrentServerId("server-A")
    if (field === "channelId") runtime.ui.actions.subscribe({ channelId: "channel-A" })
    else runtime.ui.actions.claimSecondaryChannel(Symbol("old-pane"), "channel-A")
    const revoke = vi.spyOn(runtime.ws.actions, "revokeChannelAccess")
    getCommunityApiFetchMock().mockRejectedValueOnce(new ApiError("forbidden", 403))
    try {
      const repairing = reconcileCommunityWsReconnect(client, 0, { excludePolicies: communityWsReconnectPolicies.filter((policy) => policy !== "focused-messages") })
      runtime.ui.actions.setCurrentServerId("server-B")
      runtime.ui.actions.subscribe({ channelId: "channel-B" })
      await repairing
      expect(getCommunityApiFetchMock()).toHaveBeenCalledExactlyOnceWith("/api/community/channels/channel-A/messages?includeRefs=1", expect.anything())
      expect(revoke).toHaveBeenCalledWith("server-A", "channel-A")
      expect(revoke).not.toHaveBeenCalledWith("server-B", "channel-A")
      expect(client.getQueryData(communityKeys.channelMessages("channel-A"))).toBeUndefined()
      expect(registry.collections.messages.has("message-channel-A")).toBe(false)
      expect(client.getQueryData(communityKeys.channelMessages("channel-B"))).toBeDefined()
      expect(registry.collections.messages.get("message-channel-B")?.content).toBe("channel-B")
      expect(runtime.ws.actions.isChannelAccessRevoked("channel-B", "server-B")).toBe(false)
      expect(runtime.ui.get().subscription.channelId).toBe("channel-B")
    } finally { revoke.mockRestore(); for (const unsubscribe of subscriptions) unsubscribe() }
  })

  it("re-reads the authoritative self identity after a reconnect gap", async () => {
    const apiFetch = getCommunityApiFetchMock()
    apiFetch.mockImplementation(async (url: unknown) => {
      if (url === "/api/community/users/me/read-state") {
        return { revision: 0, readStates: [] }
      }
      if (url === "/api/community/users/me/notifications") {
        return []
      }
      if (url === "/api/community/users/self/profile") {
        return {
          id: "self",
          name: "Self",
          discriminator: "0001",
          image: "/api/community/users/self/avatar?v=7",
          avatar: "/api/community/users/self/avatar?v=7",
          avatarVersion: 7,
          aboutMe: "",
          bannerColor: null,
          mutualServers: 0,
          statusEmoji: null,
          statusText: null,
          kind: "human",
        }
      }
      throw new Error(`unexpected API fetch: ${String(url)}`)
    })
    await mountHook({ viewerUserId: "self" })
    flushEffects()

    await capturedOnReconnect!({ reconnectDurationMs: 1_000 })

    expect(apiFetch).toHaveBeenCalledWith("/api/community/users/self/profile", expect.objectContaining({ assertActive: expect.any(Function) }))
  })

  it("invalidates cached identity surfaces after a reconnect gap", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    capturedQueryClient.setQueryData(communityKeys.bots(), { bots: [] })

    await reconcileCommunityWsReconnect(capturedQueryClient)

    expect(capturedQueryClient.getQueryState(communityKeys.bots())?.isInvalidated).toBe(true)
  })

  it("keeps the authenticated viewer and peer values while reconnect refreshes", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const profiles = getCapturedRuntime().ws.get()
    getCapturedRuntime().ws.actions.setPresence("self", "online")
    getCapturedRuntime().ws.actions.setPresence("peer", "online")

    await reconcileCommunityWsReconnect(capturedQueryClient, 0, {
      viewerUserId: "self",
    })

    expect(getCapturedRuntime().ws.get().presenceByUserId.get("self"))
      .toBe("online")
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("peer"))
      .toBe("online")
  })

  it("reports identity reconciliation failure when an active identity invalidation rejects", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    capturedQueryClient.setQueryData(communityKeys.bots(), { bots: [] })
    const originalInvalidate = capturedQueryClient.invalidateQueries.bind(capturedQueryClient)
    vi.spyOn(capturedQueryClient, "invalidateQueries").mockImplementation((filters, options) => {
      if (filters?.predicate) return Promise.reject(new Error("identity cache unavailable"))
      return originalInvalidate(filters, options)
    })

    const summary = await reconcileCommunityWsReconnect(capturedQueryClient)

    expect(summary.failureCount).toBeGreaterThan(0)

  })

  it("reactivates the attention owner after a Strict Effects cleanup/setup replay", async () => {
    vi.useFakeTimers()
    await mountHook({ viewerUserId: "u_me" })
    flushEffects()
    unmountHook()

    resetHookMemoization()
    await mountHook({ viewerUserId: "u_me" })
    flushEffects()
    await capturedOnMessage?.(currentCommunityEventFixture({ type: "community:unread.bump", channelId: "dm_effect_replay", userId: "u_me", isMention: false }))
    await vi.advanceTimersByTimeAsync(500)

    expect(getCommunityApiFetchMock().mock.calls.filter(([path]) => (
      path === "/api/community/users/me/attention"
    ))).toHaveLength(1)
  })

  it("does not re-arm the Inbox owner when reconnect repair settles after unmount", async () => {
    vi.useFakeTimers()
    await mountHook()
    flushEffects()
    let releaseRepair!: () => void
    const repairGate = new Promise<void>((resolve) => {
      releaseRepair = resolve
    })
    const invalidate = vi.spyOn(capturedQueryClient, "invalidateQueries")
      .mockReturnValue(repairGate)

    const reconnect = capturedOnReconnect!({ reconnectDurationMs: 0 })
    await flushMicrotasks()
    expect(invalidate).toHaveBeenCalled()
    unmountHook()
    const callsAtUnmount = invalidate.mock.calls.length

    releaseRepair()
    await reconnect
    await vi.advanceTimersByTimeAsync(500)

    const lateKeys = invalidate.mock.calls.slice(callsAtUnmount).map(
      (call) => JSON.stringify(call[0]?.queryKey),
    )
    expect(lateKeys).not.toContain(JSON.stringify(communityKeys.inboxMarked()))
    expect(lateKeys).not.toContain(JSON.stringify(communityKeys.dms()))
  })

  it("invalidates communityKeys.machines() when the captured onReconnect fires", async () => {
    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    expect(capturedOnReconnect).not.toBeNull()
    await capturedOnReconnect!({ reconnectDurationMs: 0 })

    expect(
      spy.mock.calls.some((c) => {
        const key = c[0]?.queryKey as unknown[] | undefined
        return Array.isArray(key) && key.includes("machines")
      }),
    ).toBe(true)
    expect(spy).toHaveBeenCalledWith({
      queryKey: [...communityKeys.all, "bot"],
      exact: false,
      refetchType: "active",
    })
  })

  it("reconciles focused messages + canonical attention on reconnect, but not the read snapshot", async () => {
    vi.useFakeTimers()
    getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_focus" })

    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    expect(capturedOnReconnect).not.toBeNull()
    await capturedOnReconnect!({ reconnectDurationMs: 0 })

    const invalidatedKeys = spy.mock.calls.map(
      (c) => c[0]?.queryKey as unknown[] | undefined,
    )
    // Focused channel messages use the bounded catch-up path instead of a
    // TanStack invalidation that would refetch every cached infinite page.
    expect(
      invalidatedKeys.some(
        (k) =>
          Array.isArray(k) &&
          k[0] === "community" &&
          k[1] === "channel" &&
          k[2] === "ch_focus" &&
          k[3] === "messages",
      ),
    ).toBe(false)
    expect(
      invalidatedKeys.some(
        (k) => JSON.stringify(k) === JSON.stringify(communityKeys.channelMembers("ch_focus")),
      ),
    ).toBe(true)
    expect(
      invalidatedKeys.some(
        (k) => JSON.stringify(k) === JSON.stringify(communityKeys.channelAddableMembers("ch_focus")),
      ),
    ).toBe(true)
    // Read-state snapshot MUST NOT be invalidated: the snapshot hook latches
    // its first value (gcTime: 0, frozen ref) so a refetch can't move the
    // "New" divider — it only flips `isFetching` back to true, which the
    // channel page reads as loading and flashes a second skeleton mid-mount
    // (the "skeleton → content → skeleton → top hero" refresh bug). See
    // `handleReconnect`'s comment in use-community-ws.ts.
    expect(
      invalidatedKeys.some(
        (k) =>
          Array.isArray(k) &&
          k[0] === "community" &&
          k[1] === "channel" &&
          k[2] === "ch_focus" &&
          k[3] === "read-state-snapshot",
      ),
    ).toBe(false)
    // Reconnect owns focused repair first; only after it completes does it
    // schedule the single account owner generation.
    expect(
      invalidatedKeys.some(
        (k) => JSON.stringify(k) === JSON.stringify(communityKeys.inboxMarked()),
      ),
    ).toBe(true)
    await vi.waitFor(() => expect(getCommunityApiFetchMock().mock.calls.filter(([path]) => (
      path === "/api/community/users/me/attention"
    ))).toHaveLength(1))
  })

  it("reconciles both visible split panes and drops the hidden parent after owner cleanup", async () => {
    const store = getCapturedRuntime().ui.get()
    const owner = Symbol("split")
    getCapturedRuntime().ui.actions.subscribe({ channelId: "thread_focus" })
    getCapturedRuntime().ui.actions.claimSecondaryChannel(owner, "parent_focus")
    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    await capturedOnReconnect!({ reconnectDurationMs: 0 })
    const firstKeys = spy.mock.calls.map((call) => JSON.stringify(call[0]?.queryKey))
    for (const channelId of ["thread_focus", "parent_focus"]) {
      expect(firstKeys).toContain(JSON.stringify(communityKeys.channelMembers(channelId)))
      expect(firstKeys).toContain(JSON.stringify(communityKeys.channelAddableMembers(channelId)))
      expect(firstKeys).toContain(JSON.stringify(communityKeys.pins(channelId)))
      expect(firstKeys).toContain(JSON.stringify(communityKeys.threads(channelId)))
      expect(firstKeys).toContain(JSON.stringify(communityKeys.threadParticipants(channelId)))
    }

    getCapturedRuntime().ui.actions.releaseSecondaryChannel(owner)
    spy.mockClear()
    await capturedOnReconnect!({ reconnectDurationMs: 0 })
    const hiddenParentKeys = spy.mock.calls
      .map((call) => JSON.stringify(call[0]?.queryKey))
      .filter((key) => key.includes("parent_focus"))
    expect(hiddenParentKeys).toEqual([])
  })

  it("invalidates the focused thread opener's single-message query on reconnect", async () => {
    getCapturedRuntime().ui.actions.setCurrentChannelId("thread_focus")
    await seedCanonicalFocusedChannel({
      name: "thread",
      parentChannelId: "ch_parent",
      parentMessageId: "m_opener",
    })
    capturedQueryClient.setQueryData(communityKeys.message("m_opener"), { id: "m_opener" })
    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    await capturedOnReconnect!({ reconnectDurationMs: 0 })

    expect(spy).toHaveBeenCalledWith({
      queryKey: communityKeys.message("m_opener"),
      exact: true,
      refetchType: "active",
    })
  })

  it("re-seeds the rail list + open server's detail on reconnect (inbox-dot-ws-driven ②)", async () => {
    // Sidebar dots + rail mention badges are now driven by the live
    // `unread.bump` patch, with no switch-refetch backing them. A bump dropped
    // during the socket gap would leave them stale, so reconnect must re-seed
    // both — else the cross-server dot fix silently rots after any disconnect.
    await mountHook()
    getCapturedRuntime().ui.actions.setCurrentServerId("srv_open")
    capturedQueryClient.setQueryData(communityKeys.server("srv_open"), { id: "srv_open" })
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    // handleReconnect reads currentServerId via getState() at call time.
    expect(capturedOnReconnect).not.toBeNull()
    await capturedOnReconnect!({ reconnectDurationMs: 0 })

    const invalidatedKeys = spy.mock.calls.map(
      (c) => c[0]?.queryKey as unknown[] | undefined,
    )
    // Rail LIST = communityKeys.servers() = ["community","servers"] (length 2).
    expect(
      invalidatedKeys.some(
        (k) => Array.isArray(k) && k.length === 2 && k[0] === "community" && k[1] === "servers",
      ),
    ).toBe(true)
    // Open server's DETAIL = communityKeys.server(id) = ["community","servers",id].
    expect(
      invalidatedKeys.some(
        (k) =>
          Array.isArray(k) &&
          k[0] === "community" &&
          k[1] === "servers" &&
          k[2] === "srv_open",
      ),
    ).toBe(true)
    expect(
      invalidatedKeys.some(
        (k) => JSON.stringify(k) === JSON.stringify(communityKeys.members("srv_open")),
      ),
    ).toBe(true)
  })

  it("keeps inactive retained/meta/hint data painted while marking it stale", async () => {
    await mountHook()
    getCapturedRuntime().ui.actions.setCurrentServerId("srv_open")
    capturedQueryClient.setQueryData(
      communityKeys.forumSidebarRetained("srv_open", "post-a"),
      { id: "post-a" },
    )
    capturedQueryClient.setQueryData(
      communityKeys.forumSidebarRetained("srv_open", "post-b"),
      null,
    )

    await capturedOnReconnect!({ reconnectDurationMs: 0 })

    expect(capturedQueryClient.getQueryData(
      communityKeys.forumSidebarRetained("srv_open", "post-a"),
    )).toEqual({ id: "post-a" })
    expect(capturedQueryClient.getQueryState(
      communityKeys.forumSidebarRetained("srv_open", "post-a"),
    )?.isInvalidated).toBe(true)
  })

  it("reconciles the focused DM's messages on reconnect, without invalidating its entry resource", async () => {
    getCapturedRuntime().ui.actions.subscribe({ dmConversationId: "dm_focus" })

    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    expect(capturedOnReconnect).not.toBeNull()
    await capturedOnReconnect!({ reconnectDurationMs: 0 })

    const invalidatedKeys = spy.mock.calls.map(
      (c) => c[0]?.queryKey as unknown[] | undefined,
    )
    expect(invalidatedKeys).toContainEqual(communityKeys.channelMembers("dm_focus"))
    expect(invalidatedKeys).not.toContainEqual(communityKeys.conversationEntry("dm_focus"))
    expect(
      invalidatedKeys.some(
        (k) =>
          Array.isArray(k) &&
          k[0] === "community" &&
          k[1] === "dm" &&
          k[2] === "dm_focus" &&
          k[3] === "messages",
      ),
    ).toBe(false)
    // Read-state snapshot MUST NOT be invalidated — same rationale as the
    // channel case (mirrors `useChannelReadStateSnapshot`'s freeze contract).
    expect(
      invalidatedKeys.some(
        (k) =>
          Array.isArray(k) &&
          k[0] === "community" &&
          k[1] === "dm" &&
          k[2] === "dm_focus" &&
          k[3] === "read-state-snapshot",
      ),
    ).toBe(false)
  })

  it("only invalidates the focused scope — no channel invalidation when only a DM is focused", async () => {
    getCapturedRuntime().ui.actions.subscribe({ dmConversationId: "dm_focus" })

    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    expect(capturedOnReconnect).not.toBeNull()
    await capturedOnReconnect!({ reconnectDurationMs: 0 })

    const invalidatedKeys = spy.mock.calls.map(
      (c) => c[0]?.queryKey as unknown[] | undefined,
    )
    // No channel-scoped message invalidation should have fired.
    expect(
      invalidatedKeys.some(
        (k) => Array.isArray(k) && k[1] === "channel" && k[3] === "messages",
      ),
    ).toBe(false)
  })

  it("reconciles every recognized cached server snapshot and ignores sentinel or unknown tuples", async () => {
    await mountHook()
    let directoryFetches = 0
    const directoryObserver = new QueryObserver(capturedQueryClient, {
      queryKey: communityKeys.channelRefDirectory(),
      queryFn: async () => {
        directoryFetches += 1
        return { servers: [] }
      },
      staleTime: Infinity,
    })
    const unsubscribeDirectory = directoryObserver.subscribe(() => {})
    await vi.waitFor(() => expect(directoryFetches).toBe(1))
    capturedQueryClient.setQueryData(communityKeys.server("srv_a"), { id: "srv_a" })
    capturedQueryClient.setQueryData(communityKeys.members("srv_b"), { pages: [] })
    capturedQueryClient.setQueryData(communityKeys.server("__none__"), { id: "__none__" })
    capturedQueryClient.setQueryData(communityKeys.server("__pending__"), { id: "__pending__" })
    capturedQueryClient.setQueryData(["community", "servers", "srv_ghost", "unknown-family"], {})
    capturedQueryClient.setQueryData(["community", "servers", "srv_ghost", "members", "unexpected"], {})
    const invalidDerivedTuples = [
      [...communityKeys.forumSidebarRetained("srv_a", "child"), "unexpected"],
    ] as const
    for (const queryKey of invalidDerivedTuples) {
      capturedQueryClient.setQueryData(queryKey, { sentinel: true })
    }
    for (const serverId of ["srv_a", "srv_b"]) {
      capturedQueryClient.setQueryData(communityKeys.forumSidebarRetained(serverId, "child"), {})
    }
    getCapturedRuntime().ui.actions.setCurrentServerId("srv_a")
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    await capturedOnReconnect!({ reconnectDurationMs: 0 })

    expect(directoryFetches).toBe(2)
    expect(capturedQueryClient.getQueryState(communityKeys.channelRefDirectory())?.isInvalidated).toBe(false)
    const calls = spy.mock.calls.map(([filters]) => filters)
    for (const serverId of ["srv_a", "srv_b"]) {
      const expectedRefetchType = serverId === "srv_a" ? "active" : "none"
      for (const queryKey of [
        communityKeys.server(serverId),
        communityKeys.presence(serverId),
        communityKeys.invites(serverId),
        communityKeys.invitableFriends(serverId),
      ]) {
        expect(calls).toContainEqual({ queryKey, exact: true, refetchType: expectedRefetchType })
      }
      expect(calls).toContainEqual({
        queryKey: communityKeys.members(serverId),
        exact: false,
        refetchType: expectedRefetchType,
      })
      expect(calls).toContainEqual({
        queryKey: communityKeys.forumSidebarThreads(serverId),
        exact: true,
        refetchType: "none",
      })
      for (const queryKey of [
        communityKeys.forumSidebarRetained(serverId, "child"),
      ]) {
        expect(capturedQueryClient.getQueryData(queryKey)).toEqual({})
        expect(capturedQueryClient.getQueryState(queryKey)?.isInvalidated).toBe(true)
      }
    }
    expect(calls.some((call) => call?.queryKey?.includes("__none__"))).toBe(false)
    expect(calls.some((call) => call?.queryKey?.includes("__pending__"))).toBe(false)
    expect(calls.some((call) => call?.queryKey?.includes("channel-ref-directory"))).toBe(true)
    expect(calls.some((call) => call?.queryKey?.includes("srv_ghost"))).toBe(false)
    for (const queryKey of invalidDerivedTuples) {
      expect(capturedQueryClient.getQueryData(queryKey)).toEqual({ sentinel: true })
    }
    expect(calls.filter((call) => (
      call?.exact === true && JSON.stringify(call?.queryKey) === JSON.stringify(communityKeys.servers())
    ))).toHaveLength(1)
    unsubscribeDirectory()
  })

  it("isolates one cached-server rejection while completing every other policy", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    capturedQueryClient.setQueryData(communityKeys.server("srv_a"), { id: "srv_a" })
    capturedQueryClient.setQueryData(communityKeys.server("srv_b"), { id: "srv_b" })
    const original = capturedQueryClient.invalidateQueries.bind(capturedQueryClient)
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries").mockImplementation((filters, options) => {
      if (JSON.stringify(filters?.queryKey) === JSON.stringify(communityKeys.members("srv_a"))) {
        return Promise.reject(new Error("private backend detail"))
      }
      return original(filters, options)
    })

    const summary = await reconcileCommunityWsReconnect(capturedQueryClient, 900, { jitterMs: 0 })

    expect(summary).toMatchObject({
      policyCount: 18,
      successCount: 17,
      failureCount: 1,
      reconnectDurationMs: 900,
    })
    expect(spy).toHaveBeenCalledWith({
      queryKey: communityKeys.server("srv_b"),
      exact: true,
      refetchType: "none",
    })





  })

  it("waits for forum notify reconciliation and reports its reconnect failure", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    getCapturedRuntime().ui.actions.setCurrentServerId("srv_notify")
    capturedQueryClient.setQueryData(communityKeys.server("srv_notify"), { id: "srv_notify" })
    let rejectSidebar!: (error: Error) => void
    getCommunityApiFetchMock().mockImplementation(async (url: unknown) => {
      if (url === "/api/community/users/me/read-state") {
        return { revision: 0, readStates: [] }
      }
      if (url === "/api/community/users/me/notifications") {
        return []
      }
      if (String(url).startsWith("/api/community/servers/srv_notify/channels?")) {
        return await new Promise((_resolve, reject) => { rejectSidebar = reject })
      }
      throw new Error(`unexpected API fetch: ${String(url)}`)
    })

    let settled = false
    const pending = reconcileCommunityWsReconnect(capturedQueryClient, 25, { jitterMs: 0 })
      .finally(() => { settled = true })
    await vi.waitFor(() => expect(rejectSidebar).toBeTypeOf("function"))
    expect(settled).toBe(false)
    rejectSidebar(new Error("private sidebar transport detail"))
    const summary = await pending

    expect(summary).toMatchObject({ failureCount: 1, reconnectDurationMs: 25 })


  })

  it("isolates a policy rejection and reports only the stable policy key", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const originalInvalidate = capturedQueryClient.invalidateQueries.bind(capturedQueryClient)
    const invalidate = vi.spyOn(capturedQueryClient, "invalidateQueries").mockImplementation((filters, options) =>
      JSON.stringify(filters?.queryKey) === JSON.stringify(communityKeys.friends())
        ? Promise.reject(new Error("private sync detail")) : originalInvalidate(filters, options))
    const summary = await reconcileCommunityWsReconnect(capturedQueryClient, 10)
    invalidate.mockRestore()

    expect(summary).toMatchObject({ policyCount: 18, successCount: 17, failureCount: 1 })


  })

  it("can exclude only Inbox/DM repair while completing every other reconnect policy", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    const summary = await reconcileCommunityWsReconnect(capturedQueryClient, 0, {
      excludePolicies: ["inbox-dms"],
    })

    const keys = spy.mock.calls.map(([filters]) => JSON.stringify(filters?.queryKey))
    expect(keys).not.toContain(JSON.stringify(communityKeys.inboxMarked()))
    expect(keys).not.toContain(JSON.stringify(communityKeys.dms()))
    expect(keys).toContain(JSON.stringify(communityKeys.friends()))
    expect(keys).toContain(JSON.stringify(communityKeys.servers()))
    expect(summary).toMatchObject({ policyCount: 17, successCount: 17, failureCount: 0 })
  })

  it("actively refetches cached Friends and canonical attention after a socket gap", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    createCommunityDbRegistry(queryClient, "u_me")
    let version = 1
    const friendsQuery = vi.fn(async () => ({ version }))
    const inboxQuery = vi.fn(async () => ({ version }))
    const friendsKey = communityKeys.friends()
    const inboxKey = communityKeys.accountAttention()
    await Promise.all([
      queryClient.query({ queryKey: friendsKey, queryFn: friendsQuery }),
      queryClient.query({ queryKey: inboxKey, queryFn: inboxQuery }),
    ])
    const friendsObserver = new QueryObserver(queryClient, {
      queryKey: friendsKey,
      queryFn: friendsQuery,
      staleTime: Infinity,
    })
    const inboxObserver = new QueryObserver(queryClient, {
      queryKey: inboxKey,
      queryFn: inboxQuery,
      staleTime: Infinity,
    })
    const unsubscribeFriends = friendsObserver.subscribe(() => undefined)
    const unsubscribeInbox = inboxObserver.subscribe(() => undefined)

    try {
      version = 2
      await reconcileCommunityWsReconnect(queryClient)

      expect(friendsQuery).toHaveBeenCalledTimes(2)
      expect(inboxQuery).toHaveBeenCalledTimes(2)
      expect(queryClient.getQueryData(friendsKey)).toEqual({ version: 2 })
      expect(queryClient.getQueryData(inboxKey)).toEqual({ version: 2 })
    } finally {
      unsubscribeFriends()
      unsubscribeInbox()
    }
  })

  it("preserves presence through authoritative invalidation and refreshes the friends snapshot", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const store = getCapturedRuntime().ws.get()
    getCapturedRuntime().ws.actions.setPresence("peer", "online")
    const writes = vi.spyOn(getCapturedRuntime().ws.actions, "setPresence")
    const invalidates = vi.spyOn(capturedQueryClient, "invalidateQueries")
    await reconcileCommunityWsReconnect(capturedQueryClient)
    expect(writes).not.toHaveBeenCalled()
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("peer")).toBe("online")
    expect(invalidates).toHaveBeenCalledWith({ queryKey: communityKeys.friends(), refetchType: "active" })
    writes.mockRestore()
    invalidates.mockRestore()
  })

  it("waits for focused route reconciliation before starting background domains", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_priority" })
    let releaseMembers!: () => void
    let releaseAddable!: () => void
    const members = new Promise<void>((resolve) => { releaseMembers = resolve })
    const addable = new Promise<void>((resolve) => { releaseAddable = resolve })
    const started: string[] = []
    const originalInvalidate = capturedQueryClient.invalidateQueries.bind(capturedQueryClient)
    vi.spyOn(capturedQueryClient, "invalidateQueries").mockImplementation((filters, options) => {
      const key = JSON.stringify(filters?.queryKey)
      started.push(key)
      if (key === JSON.stringify(communityKeys.channelMembers("ch_priority"))) return members
      if (key === JSON.stringify(communityKeys.channelAddableMembers("ch_priority"))) return addable
      return originalInvalidate(filters, options)
    })

    const work = reconcileCommunityWsReconnect(capturedQueryClient)
    await flushMicrotasks()
    expect(started).toContain(JSON.stringify(communityKeys.channelMembers("ch_priority")))
    expect(started).not.toContain(JSON.stringify(communityKeys.inboxMarked()))

    releaseMembers()
    releaseAddable()
    await work
    expect(started).toContain(JSON.stringify(communityKeys.inboxMarked()))
  })

  it("limits background reconciliation to three policies at a time", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const gates = new Map<string, { promise: Promise<void>; resolve: () => void }>()
    const started: string[] = []
    vi.spyOn(capturedQueryClient, "invalidateQueries").mockImplementation((filters) => {
      if (filters?.predicate) return Promise.resolve()
      const key = JSON.stringify(filters?.queryKey)
      started.push(key)
      let resolve!: () => void
      const promise = new Promise<void>((done) => { resolve = done })
      gates.set(key, { promise, resolve })
      return promise
    })

    const work = reconcileCommunityWsReconnect(capturedQueryClient)
    await flushMicrotasks()
    expect(started).toEqual(expect.arrayContaining([
      JSON.stringify(communityKeys.inboxMarked()),
      JSON.stringify(communityKeys.dms()),
      JSON.stringify(communityKeys.friends()),
      JSON.stringify(communityKeys.servers()),
    ]))
    expect(started).not.toContain(JSON.stringify(communityKeys.machines()))
    expect(started).not.toContain(JSON.stringify([...communityKeys.all, "bot"]))

    gates.get(JSON.stringify(communityKeys.friends()))!.resolve()
    await vi.waitFor(() => {
      expect(started).toContain(JSON.stringify(communityKeys.machines()))
    })
    expect(started).not.toContain(JSON.stringify([...communityKeys.all, "bot"]))

    gates.get(JSON.stringify(communityKeys.machines()))!.resolve()
    await vi.waitFor(() => {
      expect(started).toContain(JSON.stringify([...communityKeys.all, "bot"]))
    })
    expect(started).not.toContain(JSON.stringify(communityKeys.schedule()))

    gates.get(JSON.stringify([...communityKeys.all, "bot"]))!.resolve()
    await vi.waitFor(() => {
      expect(started).toContain(JSON.stringify(communityKeys.schedule()))
    })

    gates.get(JSON.stringify(communityKeys.schedule()))!.resolve()
    await vi.waitFor(() => {
      expect(started).toContain(JSON.stringify(communityKeys.botTasks()))
    })

    for (const gate of gates.values()) gate.resolve()
    await work
  })

  it("refetches an active focused addable-members picker after a socket gap", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_picker" })
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    createCommunityDbRegistry(queryClient, "u_me").runtime.ui.actions.subscribe({ channelId: "ch_picker" })
    const queryKey = communityKeys.channelAddableMembers("ch_picker")
    let version = 1
    let fetchCount = 0
    const queryFn = async () => {
      fetchCount += 1
      return { version }
    }
    await queryClient.query({ queryKey, queryFn })
    const observer = new QueryObserver(queryClient, { queryKey, queryFn, staleTime: Infinity })
    const unsubscribe = observer.subscribe(() => undefined)
    version = 2

    await reconcileCommunityWsReconnect(queryClient)

    expect(queryClient.getQueryData(queryKey)).toEqual({ version: 2 })
    expect(fetchCount).toBe(2)
    unsubscribe()
    queryClient.clear()
  })

  it("refetches only active server A and makes inactive forever-fresh server B fetch on mount", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const apiFetch = getCommunityApiFetchMock()
    apiFetch.mockImplementation(async (url: unknown) => {
      if (url === "/api/community/users/me/read-state") {
        return { revision: 0, readStates: [] }
      }
      if (url === "/api/community/users/me/notifications") {
        return []
      }
      if (String(url).includes("/channels?")) {
        const serverId = new URL(String(url), "https://alook.test").pathname.split("/")[4]!
        return { ...forumSidebarEnvelopeFixture(serverId, [], "u_me"), serverNow: "2026-08-01T00:00:00.000Z" }
      }
      throw new Error(`unexpected API fetch: ${String(url)}`)
    })
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    const registry = createCommunityDbRegistry(queryClient, "u_me")
    registry.runtime.ui.actions.setCurrentServerId("srv_a")
    const versions = { srv_a: 1, srv_b: 1 }
    const fetches = new Map<string, number>()
    const keys = (serverId: "srv_a" | "srv_b") => [
      communityKeys.server(serverId),
      communityKeys.members(serverId),
      communityKeys.presence(serverId),
      communityKeys.invites(serverId),
    ] as const
    const queryFn = (serverId: "srv_a" | "srv_b", queryKey: readonly unknown[]) => async () => {
      const name = JSON.stringify(queryKey)
      fetches.set(name, (fetches.get(name) ?? 0) + 1)
      return { serverId, version: versions[serverId], key: queryKey.at(-1) }
    }
    for (const serverId of ["srv_a", "srv_b"] as const) {
      for (const queryKey of keys(serverId)) {
        await queryClient.query({ queryKey, queryFn: queryFn(serverId, queryKey) })
      }
      queryClient.setQueryData(communityKeys.forumSidebarThreads(serverId), { seeded: true })
    }
    queryClient.setQueryData(communityKeys.forumSidebarRetained("srv_b", "private-child"), { stale: true })
    const unsubscribes = keys("srv_a").map((queryKey) => {
      const observer = new QueryObserver(queryClient, {
        queryKey,
        queryFn: queryFn("srv_a", queryKey),
        staleTime: Infinity,
      })
      return observer.subscribe(() => undefined)
    })
    versions.srv_a = 2
    versions.srv_b = 2

    await reconcileCommunityWsReconnect(queryClient, 50, { jitterMs: 0 })

    for (const queryKey of keys("srv_a")) {
      expect(queryClient.getQueryData(queryKey)).toMatchObject({ version: 2 })
      expect(fetches.get(JSON.stringify(queryKey))).toBe(2)
    }
    for (const queryKey of keys("srv_b")) {
      expect(queryClient.getQueryData(queryKey)).toMatchObject({ version: 1 })
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true)
      await queryClient.query({ queryKey, queryFn: queryFn("srv_b", queryKey) })
      expect(queryClient.getQueryData(queryKey)).toMatchObject({ version: 2 })
      expect(fetches.get(JSON.stringify(queryKey))).toBe(2)
    }
    expect(queryClient.getQueryData(communityKeys.forumSidebarThreads("srv_a")))
      .toMatchObject({ threads: [], serverNow: "2026-08-01T00:00:00.000Z" })
    expect(queryClient.getQueryState(communityKeys.forumSidebarThreads("srv_b"))?.isInvalidated)
      .toBe(true)
    expect(apiFetch.mock.calls.filter(([url]) => String(url).includes("/channels?")))
      .toHaveLength(1)
    for (const queryKey of [
      communityKeys.forumSidebarRetained("srv_b", "private-child"),
    ]) {
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true)
    }
    unsubscribes.forEach((unsubscribe) => unsubscribe())
    queryClient.clear()
  })

  it("applies reconnect jitter and marks multiple cached inactive servers stale with refetchType none", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const forumChannelCalls: string[] = []
    getCommunityApiFetchMock().mockImplementation(async (url: unknown) => {
      const s = String(url)
      if (s === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
      if (s === "/api/community/users/me/notifications") return []
      if (s.includes("/channels?")) {
        forumChannelCalls.push(s)
        const serverId = new URL(s, "https://alook.test").pathname.split("/")[4]!
        return { ...forumSidebarEnvelopeFixture(serverId, [], "u_me"), serverNow: "2026-11-26T00:00:00.000Z" }
      }
      return {}
    })
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    const registry = createCommunityDbRegistry(queryClient, "u_me")
    for (let s = 0; s < 5; s++) {
      queryClient.setQueryData(communityKeys.server(`srv-${s}`), { id: `srv-${s}` })
    }
    registry.runtime.ui.actions.setCurrentServerId("srv-0")

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
    const startedAt = Date.now()
    await reconcileCommunityWsReconnect(queryClient, 500, { jitterMs: 60 })
    const elapsedMs = Date.now() - startedAt

    expect(elapsedMs).toBeGreaterThanOrEqual(50)
    expect(forumChannelCalls).toHaveLength(1)
    expect(forumChannelCalls[0]).toContain("/servers/srv-0/channels?")
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: communityKeys.server("srv-0"),
      exact: true,
      refetchType: "active",
    })
    for (let s = 1; s < 5; s++) {
      expect(queryClient.getQueryState(communityKeys.server(`srv-${s}`))?.isInvalidated).toBe(true)
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: communityKeys.server(`srv-${s}`),
        exact: true,
        refetchType: "none",
      })
    }
    queryClient.clear()
  })

  it("starts visible list policies immediately without waiting for background jitter", async () => {
    vi.useFakeTimers()
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const started: string[] = []
    const originalInvalidate = capturedQueryClient.invalidateQueries.bind(capturedQueryClient)
    vi.spyOn(capturedQueryClient, "invalidateQueries").mockImplementation((filters, options) => {
      if (filters?.queryKey) started.push(JSON.stringify(filters.queryKey))
      return originalInvalidate(filters, options)
    })

    const work = reconcileCommunityWsReconnect(capturedQueryClient, 1_000, { jitterMs: 500 })
    await flushMicrotasks()

    expect(started).toContain(JSON.stringify(communityKeys.dms()))
    expect(started).toContain(JSON.stringify(communityKeys.inboxMarked()))
    expect(started).toContain(JSON.stringify(communityKeys.servers()))
    expect(started).not.toContain(JSON.stringify(communityKeys.friends()))
    expect(started).not.toContain(JSON.stringify(communityKeys.machines()))
    expect(started).not.toContain(JSON.stringify(communityKeys.schedule()))

    await vi.advanceTimersByTimeAsync(500)
    await work

    expect(started).toContain(JSON.stringify(communityKeys.friends()))
    expect(started).toContain(JSON.stringify(communityKeys.machines()))
    expect(started).toContain(JSON.stringify(communityKeys.schedule()))
    vi.useRealTimers()
  })

  it("invalidates all cached server and DM sidebar following-bots queries across reconnect, including inactive servers", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const { communityWsReconnectPolicies } = await import("./registry")
    getCapturedRuntime().ui.actions.setCurrentServerId("srv-active")
    const activeSrvKey = communityKeys.serverFollowingBots("srv-active")
    const inactiveSrvKey = communityKeys.serverFollowingBots("srv-inactive")
    const dmKey = communityKeys.dmFollowingBots()
    capturedQueryClient.setQueryData(activeSrvKey, { channels: {} })
    capturedQueryClient.setQueryData(inactiveSrvKey, { channels: {} })
    capturedQueryClient.setQueryData(dmKey, { channels: {} })

    await reconcileCommunityWsReconnect(capturedQueryClient, 0, {
      excludePolicies: communityWsReconnectPolicies.filter((policy) => policy !== "focused-following-bots"),
    })

    expect(capturedQueryClient.getQueryState(activeSrvKey)?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(inactiveSrvKey)?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(dmKey)?.isInvalidated).toBe(true)
  })

  it("reconciles notification settings, non-active serverFollowingBots, searched server members, standalone thread parent access roster, forum tags, invitable friends, and status overlays on reconnect", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const { publishCommunityLiveSnapshot, captureCommunityLiveSnapshotToken } = await import("@/lib/community-db/sync")
    const apiFetch = getCommunityApiFetchMock()
    apiFetch.mockImplementation(async (url: unknown) => {
      const s = String(url)
      if (s === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
      if (s === "/api/community/users/me/attention") {
        return {
          resources: { viewerId: "u_me", servers: [], serverMemberships: [], channels: [], memberships: [], profiles: [], messages: [] },
          scopes: [],
          items: [],
          limit: 50,
          truncated: false,
          included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
        }
      }
      if (s === "/api/community/users/me/notifications") {
        return [{ id: "ns_1", serverId: null, channelId: "ch_muted", level: "nothing" }]
      }
      if (s === "/api/community/users/dm_peer/profile") {
        return {
          id: "dm_peer",
          name: "NonFriendPeer",
          discriminator: "0009",
          image: "/api/community/users/dm_peer/avatar?v=1",
          avatarVersion: 1,
          aboutMe: "",
          bannerColor: null,
          mutualServers: 0,
          statusEmoji: "🚀",
          statusText: "Shipping",
          kind: "human",
        }
      }
      if (s.includes("/channels?")) {
        const serverId = new URL(s, "https://alook.test").pathname.split("/")[4]!
        return { ...forumSidebarEnvelopeFixture(serverId, [], "u_me"), serverNow: "2026-11-26T00:00:00.000Z" }
      }
      throw new Error(`unexpected API fetch: ${s}`)
    })

    getCapturedRuntime().ui.actions.setCurrentServerId("srv_a")
    getCapturedRuntime().ui.actions.setCurrentChannelId("thread_mobile")
    getCapturedRuntime().ui.actions.subscribe({ channelId: "thread_mobile", dmConversationId: "dm_non_friend" })
    getCapturedRuntime().ws.actions.observeChannelScope("srv_a", "thread_mobile", "ch_parent")
    await seedCanonicalFocusedChannel({
      name: "Standalone Thread",
      parentChannelId: "ch_parent",
      parentMessageId: "m_parent_opener",
    })
    await publishCommunityLiveSnapshot(capturedQueryClient, {
      snapshot: {
        kind: "dms",
        data: {
          conversations: [
            dmListRowFixture({ id: "dm_non_friend", userId: "dm_peer", name: "NonFriendPeer" }, "u_me"),
          ],
        },
      },
      proof: { kind: "structural", token: captureCommunityLiveSnapshotToken(capturedQueryClient), signal: undefined },
    })
    getCommunityDbRegistry(capturedQueryClient)!.collections.friendships.utils.writeUpsert({
      id: "fr_dm_peer",
      userId: "dm_peer",
      kind: "accepted",
    })

    capturedQueryClient.setQueryData(communityKeys.server("srv_a"), { id: "srv_a" })
    capturedQueryClient.setQueryData(communityKeys.server("srv_b"), { id: "srv_b" })
    const searchedMembersA = [...communityKeys.members("srv_a"), "search", "ali"] as const
    const searchedMembersB = [...communityKeys.members("srv_b"), "search", "bob"] as const
    capturedQueryClient.setQueryData(searchedMembersA, { members: [] })
    capturedQueryClient.setQueryData(searchedMembersB, { members: [] })
    capturedQueryClient.setQueryData(communityKeys.invitableFriends("srv_a"), { friendIds: [] })
    capturedQueryClient.setQueryData(communityKeys.invitableFriends("srv_b"), { friendIds: [] })
    capturedQueryClient.setQueryData(communityKeys.serverFollowingBots("srv_a"), { channels: {} })
    capturedQueryClient.setQueryData(communityKeys.serverFollowingBots("srv_b"), { channels: {} })
    capturedQueryClient.setQueryData(communityKeys.forumTags("ch_parent"), { tags: ["bug"] })
    capturedQueryClient.setQueryData(communityKeys.forumTags("ch_other_forum"), { tags: ["old"] })
    capturedQueryClient.setQueryData(communityKeys.channelMembers("ch_parent", "access"), { members: [] })
    capturedQueryClient.setQueryData(communityKeys.channelPresence("dm_non_friend"), { online: [] })
    capturedQueryClient.setQueryData(communityKeys.channelPresence("group_other"), { online: [] })
    capturedQueryClient.setQueryData(communityKeys.selfProfile(), { id: "u_me" })
    capturedQueryClient.setQueryData(communityKeys.profile("closed_member"), { id: "closed_member" })

    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    const summary = await reconcileCommunityWsReconnect(capturedQueryClient, 0, { jitterMs: 0 })

    expect(apiFetch).toHaveBeenCalledWith("/api/community/users/me/notifications", expect.anything())
    expect(capturedQueryClient.getQueryData(communityKeys.notificationSettings())).toEqual({
      ids: ["channel:ch_muted"],
    })
    expect(capturedQueryClient.getQueryState(communityKeys.serverFollowingBots("srv_a"))?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(communityKeys.serverFollowingBots("srv_b"))?.isInvalidated).toBe(true)
    expect(apiFetch).toHaveBeenCalledWith("/api/community/users/dm_peer/profile", expect.anything())
    expect(capturedQueryClient.getQueryState(communityKeys.selfProfile())?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(communityKeys.profile("closed_member"))?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(searchedMembersA)?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(searchedMembersB)?.isInvalidated).toBe(true)
    expect(spy).toHaveBeenCalledWith({
      queryKey: communityKeys.channelMembers("ch_parent", "access"),
      refetchType: "active",
    })
    expect(capturedQueryClient.getQueryState(communityKeys.channelMembers("ch_parent", "access"))?.isInvalidated).toBe(true)
    expect(spy).toHaveBeenCalledWith({
      queryKey: communityKeys.channelPresence("dm_non_friend"),
      exact: true,
      refetchType: "active",
    })
    expect(spy).toHaveBeenCalledWith({
      queryKey: communityKeys.channelPresence("group_other"),
      exact: true,
      refetchType: "none",
    })
    expect(capturedQueryClient.getQueryState(communityKeys.channelPresence("dm_non_friend"))?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(communityKeys.channelPresence("group_other"))?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(communityKeys.forumTags("ch_parent"))?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(communityKeys.forumTags("ch_other_forum"))?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(communityKeys.invitableFriends("srv_a"))?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(communityKeys.invitableFriends("srv_b"))?.isInvalidated).toBe(true)
    expect(summary.failureCount).toBe(0)
  })

  it("refreshes sidebar following-bots on foreground recovery and reuses the run on immediate reconnect", async () => {
    const { reconcileCommunityForeground, reconcileCommunityWsReconnect } = await import("./reconnect")
    const { communityWsReconnectPolicies } = await import("./registry")
    const { client, runtime } = await createCommunityQueryOwner("u_fg")
    runtime.ui.actions.setCurrentServerId("srv_fg")
    runtime.ui.actions.subscribe({ channelId: "ch_fg" })

    const srvKey = communityKeys.serverFollowingBots("srv_fg")
    const dmKey = communityKeys.dmFollowingBots()
    const botsKey = communityKeys.bots()
    client.setQueryData(srvKey, { channels: {} })
    client.setQueryData(dmKey, { channels: {} })
    client.setQueryData(botsKey, { bots: [] })

    const serverFetch = vi.fn(async () => ({ channels: {} }))
    const dmFetch = vi.fn(async () => ({ channels: {} }))
    const botsFetch = vi.fn(async () => ({ bots: [] }))
    const subs = [
      new QueryObserver(client, { queryKey: srvKey, queryFn: serverFetch, staleTime: Infinity }).subscribe(() => {}),
      new QueryObserver(client, { queryKey: dmKey, queryFn: dmFetch, staleTime: Infinity }).subscribe(() => {}),
      new QueryObserver(client, { queryKey: botsKey, queryFn: botsFetch, staleTime: Infinity }).subscribe(() => {}),
    ]

    try {
      await reconcileCommunityForeground(client)
      expect(serverFetch).toHaveBeenCalledTimes(1)
      expect(dmFetch).toHaveBeenCalledTimes(1)
      expect(botsFetch).toHaveBeenCalledTimes(1)

      // Immediate reconnect within the dedup window reuses the foreground run instead of double-fetching.
      await reconcileCommunityWsReconnect(client, 0, {
        excludePolicies: communityWsReconnectPolicies.filter((policy) => policy !== "focused-following-bots" && policy !== "identity-surfaces"),
      })
      expect(serverFetch).toHaveBeenCalledTimes(1)
      expect(dmFetch).toHaveBeenCalledTimes(1)
      expect(botsFetch).toHaveBeenCalledTimes(1)
    } finally {
      for (const unsub of subs) unsub()
      client.clear()
    }
  })

  it("marks inactive cached pins and channelMembers stale with refetchType none on reconnect while focused ones refetch", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const { communityWsReconnectPolicies } = await import("./registry")
    const { client, runtime } = await createCommunityQueryOwner("u_pin_roster")
    runtime.ui.actions.setCurrentServerId("srv_1")
    runtime.ui.actions.subscribe({ channelId: "ch_focus" })

    const activePinsKey = communityKeys.pins("ch_focus")
    const inactivePinsKey = communityKeys.pins("ch_inactive")
    const activeMembersKey = communityKeys.channelMembers("ch_focus", "notify")
    const inactiveAccessKey = communityKeys.channelMembers("ch_inactive", "access")
    const inactiveNotifyKey = communityKeys.channelMembers("ch_inactive", "notify")
    client.setQueryData(activePinsKey, { pins: [] })
    client.setQueryData(inactivePinsKey, { pins: [{ id: "m_old" }] })
    client.setQueryData(activeMembersKey, { serverId: "srv_1", relation: "notify", creatorIds: [], members: [], observed: true })
    client.setQueryData(inactiveAccessKey, { serverId: "srv_1", relation: "access", creatorIds: [], members: [], observed: true })
    client.setQueryData(inactiveNotifyKey, { serverId: "srv_1", relation: "notify", creatorIds: [], members: [], observed: true })

    const activePinsFetch = vi.fn(async () => ({ pins: [] }))
    const activeMembersFetch = vi.fn(async () => ({ serverId: "srv_1", relation: "notify", creatorIds: [], members: [], observed: true }))
    const subs = [
      new QueryObserver(client, { queryKey: activePinsKey, queryFn: activePinsFetch, staleTime: Infinity }).subscribe(() => {}),
      new QueryObserver(client, { queryKey: activeMembersKey, queryFn: activeMembersFetch, staleTime: Infinity }).subscribe(() => {}),
    ]
    const spy = vi.spyOn(client, "invalidateQueries")

    try {
      await reconcileCommunityWsReconnect(client, 0, {
        excludePolicies: communityWsReconnectPolicies.filter((policy) => policy !== "focused-pins" && policy !== "focused-channel-roster"),
      })

      expect(activePinsFetch).toHaveBeenCalledTimes(1)
      expect(activeMembersFetch).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith({ queryKey: inactivePinsKey, exact: true, refetchType: "none" })
      expect(spy).toHaveBeenCalledWith({ queryKey: communityKeys.channelMembers("ch_inactive"), refetchType: "none" })
      expect(client.getQueryState(inactivePinsKey)?.isInvalidated).toBe(true)
      expect(client.getQueryState(inactiveAccessKey)?.isInvalidated).toBe(true)
      expect(client.getQueryState(inactiveNotifyKey)?.isInvalidated).toBe(true)

      // Also marks inactive pins stale when no channel is currently focused.
      client.setQueryData(inactivePinsKey, { pins: [{ id: "m_fresh" }] })
      expect(client.getQueryState(inactivePinsKey)?.isInvalidated).toBe(false)
      runtime.ui.actions.subscribe({})
      await reconcileCommunityWsReconnect(client, 0, {
        excludePolicies: communityWsReconnectPolicies.filter((policy) => policy !== "focused-pins"),
      })
      expect(client.getQueryState(inactivePinsKey)?.isInvalidated).toBe(true)
    } finally {
      for (const unsub of subs) unsub()
      client.clear()
    }
  })

  it("marks inactive cached threads and forumFeed queries stale with refetchType none on reconnect while focused ones refetch", async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const { communityWsReconnectPolicies } = await import("./registry")
    const { client, runtime } = await createCommunityQueryOwner("u_threads_reconnect")
    runtime.ui.actions.setCurrentServerId("srv_1")
    runtime.ui.actions.subscribe({ channelId: "forum_focus" })

    const activeFeedKey = communityKeys.forumFeed("forum_focus", null)
    const inactiveThreadsKey = communityKeys.threads("forum_other")
    const inactiveFeedKey = communityKeys.forumFeed("forum_other", null)
    const inactiveTaggedFeedKey = communityKeys.forumFeed("forum_other", "bug")
    client.setQueryData(activeFeedKey, { pages: [], pageParams: [null] })
    client.setQueryData(inactiveThreadsKey, { threads: [], parentType: "forum", serverId: "srv_1", parentChannelId: "forum_other" })
    client.setQueryData(inactiveFeedKey, { pages: [], pageParams: [null] })
    client.setQueryData(inactiveTaggedFeedKey, { pages: [], pageParams: [null] })

    const activeFeedFetch = vi.fn(async () => ({ pages: [], pageParams: [null] }))
    const sub = new QueryObserver(client, { queryKey: activeFeedKey, queryFn: activeFeedFetch, staleTime: Infinity }).subscribe(() => {})
    const spy = vi.spyOn(client, "invalidateQueries")

    try {
      await reconcileCommunityWsReconnect(client, 0, {
        excludePolicies: communityWsReconnectPolicies.filter((policy) => policy !== "focused-threads"),
      })

      expect(activeFeedFetch).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith({ queryKey: communityKeys.threads("forum_focus"), refetchType: "active" })
      expect(spy).toHaveBeenCalledWith({ queryKey: communityKeys.threads("forum_other"), refetchType: "none" })
      expect(client.getQueryState(inactiveThreadsKey)?.isInvalidated).toBe(true)
      expect(client.getQueryState(inactiveFeedKey)?.isInvalidated).toBe(true)
      expect(client.getQueryState(inactiveTaggedFeedKey)?.isInvalidated).toBe(true)

      // Also marks inactive cached forum feeds stale when no forum/channel is focused.
      client.setQueryData(inactiveFeedKey, { pages: [], pageParams: [null] })
      expect(client.getQueryState(inactiveFeedKey)?.isInvalidated).toBe(false)
      runtime.ui.actions.subscribe({})
      await reconcileCommunityWsReconnect(client, 0, {
        excludePolicies: communityWsReconnectPolicies.filter((policy) => policy !== "focused-threads"),
      })
      expect(client.getQueryState(inactiveFeedKey)?.isInvalidated).toBe(true)
    } finally {
      sub()
      client.clear()
    }
  })

  it("recovers errored active community queries on foreground resume without refetching healthy, 4xx/non-retryable, hidden, or 3s-deduped queries", async () => {
    const { reconcileCommunityForeground, reconcileCommunityWsReconnect, recoverErroredActiveCommunityQueries } = await import("./reconnect")
    const { communityWsReconnectPolicies } = await import("./registry")
    const { client } = await createCommunityQueryOwner("recover-viewer")
    const erroredKey = communityKeys.channelMembers("ch_priv", "access")
    const forbiddenKey = communityKeys.channelMembers("ch_denied", "access")
    const rateLimitedKey = communityKeys.channelMembers("ch_429", "access")
    const badRequestKey = communityKeys.channelMembers("ch_400", "access")
    const nonRetryableKey = communityKeys.channelMembers("ch_nonretry", "access")
    const schemaErrKey = communityKeys.channelMembers("ch_schema", "access")
    const healthyKey = communityKeys.channelMembers("ch_ok", "access")
    const erroredFn = vi.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValue({ members: ["u1"] })
    const forbiddenFn = vi.fn().mockRejectedValue(new ApiError("forbidden", 403))
    const rateLimitedFn = vi.fn().mockRejectedValue(new ApiError("too many requests", 429))
    const badRequestFn = vi.fn().mockRejectedValue(new ApiError("bad request", 400))
    const nonRetryableFn = vi.fn().mockRejectedValue(
      new CommunityApiError({ code: "invalid_input", message: "invalid", retryable: false }, 500),
    )
    const schemaErrFn = vi.fn().mockRejectedValue(new CommunityResourceError(new Error("parse")))
    const healthyFn = vi.fn().mockResolvedValue({ members: ["u2"] })
    const subs = [
      new QueryObserver(client, { queryKey: erroredKey, queryFn: erroredFn, retry: false, staleTime: Infinity }).subscribe(() => {}),
      new QueryObserver(client, { queryKey: forbiddenKey, queryFn: forbiddenFn, retry: false, staleTime: Infinity }).subscribe(() => {}),
      new QueryObserver(client, { queryKey: rateLimitedKey, queryFn: rateLimitedFn, retry: false, staleTime: Infinity }).subscribe(() => {}),
      new QueryObserver(client, { queryKey: badRequestKey, queryFn: badRequestFn, retry: false, staleTime: Infinity }).subscribe(() => {}),
      new QueryObserver(client, { queryKey: nonRetryableKey, queryFn: nonRetryableFn, retry: false, staleTime: Infinity }).subscribe(() => {}),
      new QueryObserver(client, { queryKey: schemaErrKey, queryFn: schemaErrFn, retry: false, staleTime: Infinity }).subscribe(() => {}),
      new QueryObserver(client, { queryKey: healthyKey, queryFn: healthyFn, retry: false, staleTime: Infinity }).subscribe(() => {}),
    ]
    try {
      await vi.waitFor(() => {
        expect(client.getQueryState(erroredKey)?.status).toBe("error")
        expect(client.getQueryState(forbiddenKey)?.status).toBe("error")
        expect(client.getQueryState(rateLimitedKey)?.status).toBe("error")
        expect(client.getQueryState(badRequestKey)?.status).toBe("error")
        expect(client.getQueryState(nonRetryableKey)?.status).toBe("error")
        expect(client.getQueryState(schemaErrKey)?.status).toBe("error")
        expect(client.getQueryState(healthyKey)?.status).toBe("success")
      })
      const originalOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine")
      Object.defineProperty(navigator, "onLine", { configurable: true, value: false })
      try {
        await recoverErroredActiveCommunityQueries(client)
        expect(erroredFn).toHaveBeenCalledTimes(1)
      } finally {
        if (originalOnLine) Object.defineProperty(navigator, "onLine", originalOnLine)
        else Object.defineProperty(navigator, "onLine", { configurable: true, value: true })
      }
      const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
      try {
        await recoverErroredActiveCommunityQueries(client)
        expect(erroredFn).toHaveBeenCalledTimes(1)
      } finally {
        if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility)
        else Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
      }
      await reconcileCommunityForeground(client)
      expect(erroredFn).toHaveBeenCalledTimes(2)
      expect(client.getQueryState(erroredKey)?.status).toBe("success")
      expect(forbiddenFn).toHaveBeenCalledTimes(1)
      expect(rateLimitedFn).toHaveBeenCalledTimes(1)
      expect(badRequestFn).toHaveBeenCalledTimes(1)
      expect(nonRetryableFn).toHaveBeenCalledTimes(1)
      expect(schemaErrFn).toHaveBeenCalledTimes(1)
      expect(healthyFn).toHaveBeenCalledTimes(1)

      // Foreground -> WS reconnect within the 3s dedup window must not re-run errored recovery.
      const erroredKey2 = communityKeys.channelMembers("ch_dedup", "access")
      const erroredFn2 = vi.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValue({ members: [] })
      const sub2 = new QueryObserver(client, { queryKey: erroredKey2, queryFn: erroredFn2, retry: false, staleTime: Infinity }).subscribe(() => {})
      subs.push(sub2)
      await vi.waitFor(() => expect(client.getQueryState(erroredKey2)?.status).toBe("error"))
      await reconcileCommunityWsReconnect(client, 0, { excludePolicies: [...communityWsReconnectPolicies] })
      expect(erroredFn2).toHaveBeenCalledTimes(1)
    } finally {
      for (const unsub of subs) unsub()
      client.clear()
    }
  })

  it(
    "P1-2: bot-tasks reconnect policy reuses recent foreground run and refreshes open botTaskDetail without abort",
    async () => {
    const {
      reconcileActiveBotTaskAndMarkQueries,
      reconcileCommunityWsReconnect,
      noteCommunityWsDisconnect,
    } = await import("./reconnect")
    const { communityWsReconnectPolicies } = await import("./registry")
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    createCommunityDbRegistry(client, "u_me")
    let tasksFetches = 0
    let detailFetches = 0
    let detailAborted = false
    const tasksObs = new QueryObserver(client, {
      queryKey: communityKeys.botTasks(),
      queryFn: async () => {
        tasksFetches += 1
        return { tasks: [] }
      },
      staleTime: Infinity,
    })
    const detailObs = new QueryObserver(client, {
      queryKey: communityKeys.botTaskDetail("msg_recon_1"),
      queryFn: async ({ signal }) => {
        detailFetches += 1
        signal.addEventListener("abort", () => { detailAborted = true })
        return {
          pages: [{ task: { messageId: "msg_recon_1" }, replies: [], events: [] }],
          pageParams: [null],
        }
      },
      staleTime: Infinity,
    })
    const unsubTasks = tasksObs.subscribe(() => undefined)
    const unsubDetail = detailObs.subscribe(() => undefined)
    const onlyBotTasks = communityWsReconnectPolicies.filter((p) => p !== "bot-tasks")
    try {
      await vi.waitFor(() => {
        expect(tasksObs.getCurrentResult().isSuccess).toBe(true)
        expect(detailObs.getCurrentResult().isSuccess).toBe(true)
      })
      // 1. Foreground refresh runs botTasks + botTaskDetail.
      await reconcileActiveBotTaskAndMarkQueries(client)
      await vi.waitFor(() => {
        expect(tasksFetches).toBe(2)
        expect(detailFetches).toBe(2)
      })
      // 2. Immediate reconnect policy within 3s reuses the foreground bot-tasks run (no duplicate list fetch).
      await reconcileCommunityWsReconnect(client, 0, { excludePolicies: onlyBotTasks })
      expect(tasksFetches).toBe(2)

      // 3. After disconnect clears completed runs, reconnect policy refreshes exact botTasks + schedules detail,
      // and marks inactive cached botTaskDetail stale without refetching.
      const inactiveDetailKey = communityKeys.botTaskDetail("msg_recon_inactive")
      client.setQueryData(inactiveDetailKey, {
        pages: [{ task: { messageId: "msg_recon_inactive" }, replies: [], events: [] }],
        pageParams: [null],
      })
      noteCommunityWsDisconnect(client)
      await reconcileCommunityWsReconnect(client, 0, { excludePolicies: onlyBotTasks })
      await vi.waitFor(() => {
        expect(tasksFetches).toBe(3)
        expect(detailFetches).toBeGreaterThanOrEqual(3)
      })
      expect(detailAborted).toBe(false)
      expect(client.getQueryState(inactiveDetailKey)?.isInvalidated).toBe(true)
    } finally {
      unsubTasks()
      unsubDetail()
      client.clear()
    }
  })

  it(
    "R5-P1-1: reconciles serverMyPreferences and allServerMyPreferences across WS reconnect and foreground resume",
    async () => {
      const { reconcileCommunityForeground, reconcileCommunityWsReconnect } = await import("./reconnect")
      const { communityWsReconnectPolicies } = await import("./registry")
      const { client, runtime } = await createCommunityQueryOwner("prefs-viewer")
      runtime.ui.actions.setCurrentServerId("srv_1")

      const srvPrefsKey = communityKeys.serverMyPreferences("srv_1")
      const allPrefsKey = communityKeys.allServerMyPreferences()
      const inactiveSrvPrefsKey = communityKeys.serverMyPreferences("srv_inactive")
      let srvFetches = 0
      let allFetches = 0
      const srvObs = new QueryObserver(client, {
        queryKey: srvPrefsKey,
        queryFn: async () => {
          srvFetches += 1
          return { serverId: "srv_1", hideMyBots: srvFetches > 1 }
        },
        staleTime: Infinity,
      })
      const allObs = new QueryObserver(client, {
        queryKey: allPrefsKey,
        queryFn: async () => {
          allFetches += 1
          return { servers: [] }
        },
        staleTime: Infinity,
      })
      const unsubSrv = srvObs.subscribe(() => undefined)
      const unsubAll = allObs.subscribe(() => undefined)
      try {
        await vi.waitFor(() => {
          expect(srvObs.getCurrentResult().isSuccess).toBe(true)
          expect(allObs.getCurrentResult().isSuccess).toBe(true)
        })
        client.setQueryData(inactiveSrvPrefsKey, { serverId: "srv_inactive", hideMyBots: false })

        // 1. WS reconnect invalidates active + inactive serverMyPreferences and allServerMyPreferences.
        await reconcileCommunityWsReconnect(client, 0, {
          excludePolicies: communityWsReconnectPolicies.filter((p) => p !== "all-cached-servers"),
        })
        await vi.waitFor(() => {
          expect(srvFetches).toBe(2)
          expect(allFetches).toBe(2)
        })
        expect(client.getQueryState(inactiveSrvPrefsKey)?.isInvalidated).toBe(true)

        // 2. Foreground resume refreshes active serverMyPreferences and allServerMyPreferences.
        await reconcileCommunityForeground(client)
        await vi.waitFor(() => {
          expect(srvFetches).toBe(3)
          expect(allFetches).toBe(3)
        })

        // 3. R5-R2 P2-1: Immediate WS reconnect within the 3s foreground dedup window reuses
        // the foreground all-server-my-preferences run without double-fetching.
        await reconcileCommunityWsReconnect(client, 0, {
          excludePolicies: communityWsReconnectPolicies.filter((p) => p !== "all-cached-servers"),
        })
        expect(allFetches).toBe(3)
      } finally {
        unsubSrv()
        unsubAll()
        client.clear()
      }
    },
  )

  it(
    "R6 B-P1-2: status-overlay skips unscoped DM peer /profile for non-friend or blocked peer, allows own bot",
    async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const { communityWsReconnectPolicies } = await import("./registry")
    const {
      publishCommunityLiveSnapshot,
      captureCommunityLiveSnapshotToken,
    } = await import("@/lib/community-db/sync")
    const apiFetch = getCommunityApiFetchMock()
    apiFetch.mockImplementation(async (url: unknown) => ({
      id: String(url).split("/").at(-2) ?? "peer",
      name: "Peer",
      discriminator: "0001",
      image: null,
      avatarVersion: 0,
      aboutMe: "",
      bannerColor: null,
      mutualServers: 0,
      statusEmoji: null,
      statusText: null,
      kind: "bot",
    }))
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    await publishCommunityLiveSnapshot(capturedQueryClient, {
      snapshot: {
        kind: "dms",
        data: {
          conversations: [
            dmListRowFixture({ id: "dm_stranger", userId: "u_stranger", name: "Stranger" }, "u_me"),
            dmListRowFixture({ id: "dm_blocked", userId: "u_blocked", name: "Blocked" }, "u_me"),
            dmListRowFixture({ id: "dm_own_bot", userId: "b_own", name: "OwnBot" }, "u_me"),
          ],
        },
      },
      proof: { kind: "structural", token: captureCommunityLiveSnapshotToken(capturedQueryClient), signal: undefined },
    })
    registry.collections.friendships.utils.writeUpsert({ id: "fr_blk", userId: "u_blocked", kind: "accepted" })
    registry.collections.friendships.utils.writeUpsert({
      id: "blocked:u_blocked", userId: "u_blocked", kind: "blocked",
    })
    registry.collections.profiles.utils.writeUpsert({
      id: "b_own", name: "OwnBot", discriminator: "0001", avatar: null, avatarVersion: 0,
      aboutMe: "", bannerColor: null, statusEmoji: null, statusText: null, kind: "bot", ownerUserId: "u_me",
    })
    const onlyStatusOverlay = communityWsReconnectPolicies.filter((p) => p !== "status-overlay")

    // 1. Non-friend non-owner DM peer: must NOT call unscoped /users/u_stranger/profile.
    getCapturedRuntime().ui.actions.subscribe({ dmConversationId: "dm_stranger" })
    await reconcileCommunityWsReconnect(capturedQueryClient, 0, { excludePolicies: onlyStatusOverlay })
    expect(apiFetch).not.toHaveBeenCalledWith("/api/community/users/u_stranger/profile", expect.anything())

    // 2. Blocked peer (even with stale accepted row): must NOT call /users/u_blocked/profile.
    getCapturedRuntime().ui.actions.subscribe({ dmConversationId: "dm_blocked" })
    await reconcileCommunityWsReconnect(capturedQueryClient, 0, { excludePolicies: onlyStatusOverlay })
    expect(apiFetch).not.toHaveBeenCalledWith("/api/community/users/u_blocked/profile", expect.anything())

    // 3. Viewer-owned bot peer (without friendship): DOES call /users/b_own/profile.
    getCapturedRuntime().ui.actions.subscribe({ dmConversationId: "dm_own_bot" })
    await reconcileCommunityWsReconnect(capturedQueryClient, 0, { excludePolicies: onlyStatusOverlay })
    expect(apiFetch).toHaveBeenCalledWith("/api/community/users/b_own/profile", expect.anything())
  })

  it(
    "R7 B-P2-1: focused-channel-roster invalidates non-focused cached permissions, posters, and addable-members",
    async () => {
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const { communityWsReconnectPolicies } = await import("./registry")
    const bgPermsKey = communityKeys.channelPermissions("ch_bg")
    const bgPostersKey = communityKeys.channelPosters("ch_bg")
    const bgAddableKey = communityKeys.channelAddableMembers("ch_bg")
    const focusPermsKey = communityKeys.channelPermissions("ch_focus")
    capturedQueryClient.setQueryData(bgPermsKey, { channelId: "ch_bg", overrides: [] })
    capturedQueryClient.setQueryData(bgPostersKey, { posters: [] })
    capturedQueryClient.setQueryData(bgAddableKey, { serverId: "srv_1", members: [] })
    capturedQueryClient.setQueryData(focusPermsKey, { channelId: "ch_focus", overrides: [] })
    getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_focus" })

    const invSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    const onlyRoster = communityWsReconnectPolicies.filter((p) => p !== "focused-channel-roster")
    await reconcileCommunityWsReconnect(capturedQueryClient, 0, { excludePolicies: onlyRoster })

    expect(invSpy).toHaveBeenCalledWith({ queryKey: bgPermsKey, refetchType: "none", exact: true })
    expect(invSpy).toHaveBeenCalledWith({ queryKey: bgPostersKey, refetchType: "none", exact: true })
    expect(invSpy).toHaveBeenCalledWith({ queryKey: bgAddableKey, refetchType: "none" })
    expect(capturedQueryClient.getQueryState(bgPermsKey)?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(bgPostersKey)?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(bgAddableKey)?.isInvalidated).toBe(true)
    invSpy.mockRestore()
  })

  it(
    "R8 B-P0-3: reconnect scrubs inactive/active non-owned bot profile cards and non-focused server/channel caches",
    async () => {
    const { QueryObserver } = await import("@tanstack/react-query")
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const { communityWsReconnectPolicies } = await import("./registry")
    const { writeCommunityCollectionChanges } = await import("@/lib/community-db/write")
    const { getCommunityDbRegistry } = await import("@/lib/community-db/collections")

    const registry = getCommunityDbRegistry(capturedQueryClient)!
    await writeCommunityCollectionChanges(registry, "profiles", [
      {
        id: "bot_own", name: "OwnBot", discriminator: "0001", avatar: null, avatarVersion: 0,
        aboutMe: "own", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
        kind: "bot", ownerUserId: "u_me", ownedByViewer: true,
      },
      {
        id: "bot_ext", name: "ExtBot", discriminator: "0002", avatar: null, avatarVersion: 0,
        aboutMe: "secret", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
        kind: "bot", ownerUserId: "u_other", ownedByViewer: false,
      },
    ])
    getCapturedRuntime().ui.actions.setCurrentServerId("srv_active")
    getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_focus" })

    const mkBotCard = (id: string, owned: boolean) => ({
      id, name: id, discriminator: "0001", image: null, avatarVersion: 0,
      aboutMe: "secret bio", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
      mutualServers: 1, kind: "bot" as const, ownedByViewer: owned,
      ownerProfile: { id: owned ? "u_me" : "u_other", handle: "Owner#0001" },
      runtime: { backend: "codex" },
    })
    const inactiveCard3 = communityKeys.profile("bot_ext")
    const inactiveCard4 = communityKeys.profile("bot_ext", "srv_bg")
    const activeCard4 = communityKeys.profile("bot_ext", "srv_active")
    const ownCard = communityKeys.profile("bot_own")
    capturedQueryClient.setQueryData(inactiveCard3, mkBotCard("bot_ext", false))
    capturedQueryClient.setQueryData(inactiveCard4, mkBotCard("bot_ext", false))
    capturedQueryClient.setQueryData(activeCard4, mkBotCard("bot_ext", false))
    capturedQueryClient.setQueryData(ownCard, mkBotCard("bot_own", true))

    const bgMembersKey = communityKeys.members("srv_bg")
    const bgBansKey = communityKeys.bans("srv_bg")
    const bgChMembersKey = communityKeys.channelMembers("ch_bg")
    const bgAddableKey = communityKeys.channelAddableMembers("ch_bg")
    const bgPostersKey = communityKeys.channelPosters("ch_bg")
    const bgPermsKey = communityKeys.channelPermissions("ch_bg")
    capturedQueryClient.setQueryData(communityKeys.server("srv_bg"), { id: "srv_bg" })
    capturedQueryClient.setQueryData(bgMembersKey, {
      pages: [{
        members: [
          {
            id: "m1", userId: "bot_ext", isBot: true, statusEmoji: "⚡", statusText: "Working",
            addRestrictedReason: "owner_not_in_channel",
          },
          { id: "m2", userId: "bot_own", isBot: true, statusEmoji: "⚡", statusText: "Working" },
        ],
      }],
    })
    capturedQueryClient.setQueryData(bgBansKey, {
      bans: [
        { userId: "bot_ext", isBot: true, kind: "bot" },
        { userId: "bot_own", isBot: true, kind: "bot" },
      ],
    })
    capturedQueryClient.setQueryData(bgChMembersKey, {
      serverId: "srv_bg",
      members: [
        { userId: "bot_ext", isBot: true, statusEmoji: "⚡", statusText: "Working" },
        { userId: "bot_own", isBot: true, statusEmoji: "⚡", statusText: "Working" },
      ],
    })
    capturedQueryClient.setQueryData(bgAddableKey, {
      serverId: "srv_bg",
      members: [
        { userId: "bot_ext", isBot: true, addRestrictedReason: "owner_not_in_channel" },
        { userId: "bot_own", isBot: true },
      ],
    })
    capturedQueryClient.setQueryData(bgPostersKey, {
      posters: [
        { userId: "bot_ext", kind: "bot" },
        { userId: "bot_own", kind: "bot" },
      ],
    })
    capturedQueryClient.setQueryData(bgPermsKey, {
      postingPolicy: "everyone",
      botDefaultPermission: "read",
      overrides: [
        { userId: "bot_ext", kind: "bot", permission: "read" },
        { userId: "bot_own", kind: "bot", permission: "write" },
      ],
      readOnlyUserIds: ["bot_ext2", "bot_own"],
      noAccessUserIds: [],
    })

    let resolveRefetch!: (v: unknown) => void
    const obs = new QueryObserver(capturedQueryClient, {
      queryKey: activeCard4,
      queryFn: () => new Promise((resolve) => { resolveRefetch = resolve }),
      staleTime: Infinity,
      enabled: true,
    })
    const unsub = obs.subscribe(() => undefined)
    try {
      const keep = new Set(["status-overlay", "all-cached-servers", "focused-channel-roster"])
      const reconcilePromise = reconcileCommunityWsReconnect(capturedQueryClient, 0, {
        excludePolicies: communityWsReconnectPolicies.filter((p) => !keep.has(p)),
      })
      await vi.waitFor(() => {
        expect(capturedQueryClient.getQueryData(activeCard4)).toEqual({
          id: "bot_ext", name: "bot_ext", discriminator: "0001", image: null, avatarVersion: 0,
          bannerColor: null, mutualServers: 1, aboutMe: "", statusEmoji: null, statusText: null, kind: "human",
        })
      })
      resolveRefetch({
        id: "bot_ext", name: "bot_ext", discriminator: "0001", image: null, avatarVersion: 0,
        bannerColor: null, mutualServers: 1, aboutMe: "", statusEmoji: null, statusText: null, kind: "human",
      })
      await reconcilePromise

      expect(capturedQueryClient.getQueryState(inactiveCard3)).toBeUndefined()
      expect(capturedQueryClient.getQueryState(inactiveCard4)).toBeUndefined()
      expect(capturedQueryClient.getQueryData(ownCard)).toMatchObject({ kind: "bot", ownedByViewer: true })

      expect(capturedQueryClient.getQueryData(bgMembersKey)).toEqual({
        pages: [{
          members: [
            { id: "m1", userId: "bot_ext", isBot: false, statusEmoji: undefined, statusText: undefined },
            { id: "m2", userId: "bot_own", isBot: true, statusEmoji: "⚡", statusText: "Working" },
          ],
        }],
      })
      expect(capturedQueryClient.getQueryData(bgBansKey)).toEqual({
        bans: [
          { userId: "bot_ext", isBot: false, kind: "human" },
          { userId: "bot_own", isBot: true, kind: "bot" },
        ],
      })
      expect(capturedQueryClient.getQueryData(bgChMembersKey)).toEqual({
        serverId: "srv_bg",
        members: [
          { userId: "bot_ext", isBot: false, statusEmoji: undefined, statusText: undefined },
          { userId: "bot_own", isBot: true, statusEmoji: "⚡", statusText: "Working" },
        ],
      })
      expect(capturedQueryClient.getQueryData(bgAddableKey)).toEqual({
        serverId: "srv_bg",
        members: [
          { userId: "bot_ext", isBot: false, statusEmoji: undefined, statusText: undefined },
          { userId: "bot_own", isBot: true },
        ],
      })
      expect(capturedQueryClient.getQueryData(bgPostersKey)).toEqual({
        posters: [
          { userId: "bot_ext", kind: "human" },
          { userId: "bot_own", kind: "bot" },
        ],
      })
      expect(capturedQueryClient.getQueryData(bgPermsKey)).toEqual({
        postingPolicy: "everyone",
        botDefaultPermission: "read",
        overrides: [
          { userId: "bot_ext", kind: "human", permission: "read" },
          { userId: "bot_own", kind: "bot", permission: "write" },
        ],
        readOnlyUserIds: ["bot_own"],
        noAccessUserIds: [],
      })
      expect(capturedQueryClient.getQueryState(bgMembersKey)?.isInvalidated).toBe(true)
      expect(capturedQueryClient.getQueryState(bgBansKey)?.isInvalidated).toBe(true)
      expect(capturedQueryClient.getQueryState(bgChMembersKey)?.isInvalidated).toBe(true)
      expect(capturedQueryClient.getQueryState(bgPermsKey)?.isInvalidated).toBe(true)
    } finally {
      unsub()
    }
  })

  it(
    "R8 R2 P0-1 & P2-3: scrubs inactive active-server/focused-channel caches and refetches active 4-seg DM peer card",
    async () => {
    const { QueryObserver } = await import("@tanstack/react-query")
    const { reconcileCommunityWsReconnect } = await import("./reconnect")
    const { communityWsReconnectPolicies } = await import("./registry")
    const { writeCommunityCollectionChanges } = await import("@/lib/community-db/write")
    const { canonicalChannelMembershipRow, canonicalChannelRow } = await import("@/lib/community-db/schema")
    const { channelResourceFixture } = await import("@/test/community-resource-fixtures")
    const { getCommunityDbRegistry } = await import("@/lib/community-db/collections")

    const registry = getCommunityDbRegistry(capturedQueryClient)!
    await writeCommunityCollectionChanges(registry, "friendships", [
      { id: "fr_dm_bot", userId: "bot_dm_peer", kind: "accepted" },
    ])
    await writeCommunityCollectionChanges(registry, "channels", [
      canonicalChannelRow(channelResourceFixture({ id: "dm_peer_ch", serverId: null, name: "PeerDM", type: "dm" })),
    ])
    await writeCommunityCollectionChanges(registry, "channelMemberships", [
      canonicalChannelMembershipRow("dm_peer_ch", "bot_dm_peer", "access", { source: "explicit" }),
    ])
    await writeCommunityCollectionChanges(registry, "profiles", [
      {
        id: "bot_own", name: "OwnBot", discriminator: "0001", avatar: null, avatarVersion: 0,
        aboutMe: "own", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
        kind: "bot", ownerUserId: "u_me", ownedByViewer: true,
      },
      {
        id: "bot_dm_peer", name: "PeerBot", discriminator: "0002", avatar: null, avatarVersion: 0,
        aboutMe: "bio", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
        kind: "bot", ownerUserId: "u_other", ownedByViewer: false,
      },
    ])
    getCapturedRuntime().ui.actions.setCurrentServerId("srv_active")
    getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_focus", dmConversationId: "dm_peer_ch" })

    // Inactive caches on the ACTIVE server (closed member drawer & bans modal) and FOCUSED channel!
    const actMembersKey = communityKeys.members("srv_active")
    const actBansKey = communityKeys.bans("srv_active")
    const focChMembersKey = communityKeys.channelMembers("ch_focus", "access")
    const focAddableKey = communityKeys.channelAddableMembers("ch_focus")
    const focPostersKey = communityKeys.channelPosters("ch_focus")
    const focPermsKey = communityKeys.channelPermissions("ch_focus")
    capturedQueryClient.setQueryData(communityKeys.server("srv_active"), { id: "srv_active" })
    capturedQueryClient.setQueryData(actMembersKey, {
      pages: [{
        members: [
          { id: "m1", userId: "bot_dm_peer", isBot: true, addRestrictedReason: "owner_not_in_channel" },
          { id: "m2", userId: "bot_own", isBot: true },
        ],
      }],
    })
    capturedQueryClient.setQueryData(actBansKey, {
      bans: [{ userId: "bot_dm_peer", isBot: true, kind: "bot" }, { userId: "bot_own", isBot: true, kind: "bot" }],
    })
    capturedQueryClient.setQueryData(focChMembersKey, {
      serverId: "srv_active",
      members: [{ userId: "bot_dm_peer", isBot: true }, { userId: "bot_own", isBot: true }],
    })
    capturedQueryClient.setQueryData(focAddableKey, {
      serverId: "srv_active",
      members: [{ userId: "bot_dm_peer", isBot: true, addRestrictedReason: "owner_not_in_channel" }],
    })
    capturedQueryClient.setQueryData(focPostersKey, {
      posters: [{ userId: "bot_dm_peer", kind: "bot" }, { userId: "bot_own", kind: "bot" }],
    })
    capturedQueryClient.setQueryData(focPermsKey, {
      postingPolicy: "everyone",
      botDefaultPermission: "none",
      overrides: [{ userId: "bot_dm_peer", kind: "bot", permission: "read" }],
      readOnlyUserIds: [],
      noAccessUserIds: ["bot_other"],
    })

    // P2-3: Active 4-segment profile card for focusedDmPeerId must NOT be skipped by canFetchFocusedDmPeer!
    const peerCard4Key = communityKeys.profile("bot_dm_peer", "srv_active")
    const cardData = {
      id: "bot_dm_peer", name: "PeerBot", discriminator: "0002", image: null, avatarVersion: 0,
      aboutMe: "bio", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
      mutualServers: 1, kind: "bot" as const, ownedByViewer: false,
    }
    capturedQueryClient.setQueryData(peerCard4Key, cardData)
    let card4Refetched = false
    const obs = new QueryObserver(capturedQueryClient, {
      queryKey: peerCard4Key,
      queryFn: async () => {
        card4Refetched = true
        return { ...cardData, kind: "human" as const, aboutMe: "", statusEmoji: null, statusText: null }
      },
      staleTime: Infinity,
      enabled: true,
    })
    const unsub = obs.subscribe(() => undefined)
    try {
      const keep = new Set(["status-overlay", "all-cached-servers", "focused-channel-roster"])
      await reconcileCommunityWsReconnect(capturedQueryClient, 0, {
        excludePolicies: communityWsReconnectPolicies.filter((p) => !keep.has(p)),
      })

      expect(capturedQueryClient.getQueryData(actMembersKey)).toEqual({
        pages: [{
          members: [
            { id: "m1", userId: "bot_dm_peer", isBot: false, statusEmoji: undefined, statusText: undefined },
            { id: "m2", userId: "bot_own", isBot: true },
          ],
        }],
      })
      expect(capturedQueryClient.getQueryData(actBansKey)).toEqual({
        bans: [{ userId: "bot_dm_peer", isBot: false, kind: "human" }, { userId: "bot_own", isBot: true, kind: "bot" }],
      })
      expect(capturedQueryClient.getQueryData(focChMembersKey)).toEqual({
        serverId: "srv_active",
        members: [
          { userId: "bot_dm_peer", isBot: false, statusEmoji: undefined, statusText: undefined },
          { userId: "bot_own", isBot: true },
        ],
      })
      expect(capturedQueryClient.getQueryData(focAddableKey)).toEqual({
        serverId: "srv_active",
        members: [{ userId: "bot_dm_peer", isBot: false, statusEmoji: undefined, statusText: undefined }],
      })
      expect(capturedQueryClient.getQueryData(focPostersKey)).toEqual({
        posters: [{ userId: "bot_dm_peer", kind: "human" }, { userId: "bot_own", kind: "bot" }],
      })
      expect(capturedQueryClient.getQueryData(focPermsKey)).toEqual({
        postingPolicy: "everyone",
        botDefaultPermission: "none",
        overrides: [{ userId: "bot_dm_peer", kind: "human", permission: "read" }],
        readOnlyUserIds: [],
        noAccessUserIds: [],
      })
      expect(card4Refetched).toBe(true)
    } finally {
      unsub()
    }
  })

  it(
    "R9 B-P1-1: scrubs ACTIVE server/channel bot caches and refetches members/bans even with reusable active-server",
    async () => {
    const { QueryObserver } = await import("@tanstack/react-query")
    const { reconcileCommunityWsReconnect, noteCommunityWsDisconnect } = await import("./reconnect")
    const { recordForegroundRun } = await import("./foreground-reconcile-runs")
    const { communityWsReconnectPolicies } = await import("./registry")
    const { writeCommunityCollectionChanges } = await import("@/lib/community-db/write")
    const { getCommunityDbRegistry } = await import("@/lib/community-db/collections")

    const registry = getCommunityDbRegistry(capturedQueryClient)!
    await writeCommunityCollectionChanges(registry, "profiles", [
      {
        id: "bot_own", name: "OwnBot", discriminator: "0001", avatar: null, avatarVersion: 0,
        aboutMe: "own", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
        kind: "bot", ownerUserId: "u_me", ownedByViewer: true,
      },
    ])
    getCapturedRuntime().ui.actions.setCurrentServerId("srv_live")
    getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_live" })

    // Simulate long-suspend wake: foreground active-server run started right before disconnect.
    let resolveFg!: () => void
    const fgPromise = recordForegroundRun(
      capturedQueryClient,
      "active-server",
      "srv_live",
      () => new Promise<void>((resolve) => { resolveFg = resolve }),
    )
    noteCommunityWsDisconnect(capturedQueryClient)
    resolveFg()
    await fgPromise

    // ACTIVE server members/bans & ACTIVE channel permissions must scrub in-place and refetch post-reconnect!
    const liveMembersKey = communityKeys.members("srv_live")
    const liveBansKey = communityKeys.bans("srv_live")
    const livePermsKey = communityKeys.channelPermissions("ch_live")
    capturedQueryClient.setQueryData(communityKeys.server("srv_live"), { id: "srv_live" })
    capturedQueryClient.setQueryData(liveMembersKey, {
      pages: [{
        members: [
          { id: "m1", userId: "bot_ext", isBot: true, statusEmoji: "⚡", statusText: "Working" },
          { id: "m2", userId: "bot_own", isBot: true, statusEmoji: "⚡", statusText: "Working" },
        ],
      }],
    })
    capturedQueryClient.setQueryData(liveBansKey, {
      bans: [{ userId: "bot_ext", isBot: true }],
    })
    capturedQueryClient.setQueryData(livePermsKey, {
      postingPolicy: "everyone",
      botDefaultPermission: "read",
      overrides: [
        { userId: "bot_ext", kind: "bot", permission: "read" },
        { userId: "bot_own", kind: "bot", permission: "write" },
      ],
      readOnlyUserIds: ["bot_ext2", "bot_own"],
      noAccessUserIds: [],
    })

    let resolveMembers!: (v: unknown) => void
    let resolveBans!: (v: unknown) => void
    let resolvePerms!: (v: unknown) => void
    let membersFetchCount = 0
    let bansFetchCount = 0
    const memObs = new QueryObserver(capturedQueryClient, {
      queryKey: liveMembersKey,
      queryFn: () => {
        membersFetchCount += 1
        return new Promise((r) => { resolveMembers = r })
      },
      staleTime: Infinity,
      enabled: true,
    })
    const banObs = new QueryObserver(capturedQueryClient, {
      queryKey: liveBansKey,
      queryFn: () => {
        bansFetchCount += 1
        return new Promise((r) => { resolveBans = r })
      },
      staleTime: Infinity,
      enabled: true,
    })
    const permObs = new QueryObserver(capturedQueryClient, {
      queryKey: livePermsKey,
      queryFn: () => new Promise((r) => { resolvePerms = r }),
      staleTime: Infinity,
      enabled: true,
    })
    const u1 = memObs.subscribe(() => undefined)
    const u2 = banObs.subscribe(() => undefined)
    const u3 = permObs.subscribe(() => undefined)
    try {
      const keep = new Set(["all-cached-servers", "focused-channel-roster"])
      const p = reconcileCommunityWsReconnect(capturedQueryClient, 0, {
        excludePolicies: communityWsReconnectPolicies.filter((pol) => !keep.has(pol)),
      })
      await vi.waitFor(() => {
        expect(capturedQueryClient.getQueryData(livePermsKey)).toEqual({
          postingPolicy: "everyone",
          botDefaultPermission: "read",
          overrides: [
            { userId: "bot_ext", kind: "human", permission: "read" },
            { userId: "bot_own", kind: "bot", permission: "write" },
          ],
          readOnlyUserIds: ["bot_own"],
          noAccessUserIds: [],
        })
      })
      resolvePerms({ postingPolicy: "everyone", botDefaultPermission: "read", overrides: [], readOnlyUserIds: [] })
      await vi.waitFor(() => {
        expect(capturedQueryClient.getQueryData(liveMembersKey)).toEqual({
          pages: [{
            members: [
              { id: "m1", userId: "bot_ext", isBot: false, statusEmoji: undefined, statusText: undefined },
              { id: "m2", userId: "bot_own", isBot: true, statusEmoji: "⚡", statusText: "Working" },
            ],
          }],
        })
        expect(capturedQueryClient.getQueryData(liveBansKey)).toEqual({
          bans: [{ userId: "bot_ext", isBot: false }],
        })
      })
      expect(membersFetchCount).toBe(1)
      expect(bansFetchCount).toBe(1)
      resolveMembers({ pages: [{ members: [{ id: "m1", userId: "bot_ext", isBot: false }] }] })
      resolveBans({ bans: [{ userId: "bot_ext", isBot: false }] })
      await p
    } finally {
      u1()
      u2()
      u3()
    }
  })
})
