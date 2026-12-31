import { dmListRowFixture } from "@/test/community-resource-fixtures"
import { writeForumTagSelection } from "../channels/forum-tag-selection"
import React, { useEffect } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClientProvider } from "@tanstack/react-query"
import type { ApiRequestOptions } from "@/lib/api/client"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { conversationEntryFixture, dmConversationEntryFixture, forumConversationEntryFixture, seedConversationEntry } from "@/test/conversation-entry-fixtures"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { retireCommunityAccount } from "@/lib/community/account-cache-lifecycle"
import { communityKeys } from "@/lib/query-keys"
import { retireCommunityChannelReading, publishCommunityLiveSnapshot, captureCommunityLiveSnapshotToken, ingestReadStateSnapshot } from "@/lib/community-db/sync"
import { useChannelMetadata } from "@/hooks/community/use-channel-metadata"
import { useDmMessages } from "@/hooks/community/use-messages"
import { CONVERSATION_ENTRY_WS_LIVE_STALE_TIME_MS } from "@/lib/community/navigation/conversation-entry"
import { cachedConversationNavigationHref, prepareNavigationMetadata } from "@/lib/community/navigation/navigation-metadata"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
const load = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async original => ({ ...await original<typeof import("@/lib/api/client")>(), apiFetch: async (path: string, options?: ApiRequestOptions) => { options?.assertActive?.(); const result = await load(path, options); options?.assertActive?.(); return result } }))
beforeEach(() => { load.mockReset() })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
describe("native navigation warming and DM consumer mounting", () => {
  it.each(["dm", "text", "forum", "thread"] as const)("resolves an eligible cached %s with no target lookup", async kind => {
    const owner = await createCommunityQueryOwner()
    const entry = kind === "dm" ? dmConversationEntryFixture()
      : kind === "forum" ? forumConversationEntryFixture() : conversationEntryFixture()
    if (kind === "thread") {
      entry.channel = { ...entry.channel, type: "thread", parentChannelId: "parent", parentMessageId: "opener" }
      entry.surfaceReceipt = { channelId: "c1", surfaceKind: "thread" }
    }
    await seedConversationEntry(owner.client, entry)
    expect(cachedConversationNavigationHref(owner.client, "viewer", "c1"))
      .toBe(kind === "dm" ? "/c/me/c1" : "/c/channels/s1/c1")
    expect(load).not.toHaveBeenCalled()
  })

  it.each(["missing", "account", "session", "pending", "archived", "access", "revoked", "retired"] as const)(
    "declines the cached fast path when %s and leaves ordinary resolution available", async reason => {
      const owner = await createCommunityQueryOwner()
      await seedConversationEntry(owner.client, conversationEntryFixture())
      expect(cachedConversationNavigationHref(owner.client, "viewer", "c1")).toBe("/c/channels/s1/c1")
      if (reason === "session") owner.registry.bindAuthentication(() => "other", async () => {})
      if (reason === "pending" || reason === "archived") {
        const channel = owner.registry.collections.channels.get("c1")!
        await writeCommunityCollectionRows(owner.registry, "channels", [{ ...channel, [reason]: true }], row => row.id)
      }
      if (reason === "access") await writeCommunityCollectionRows(owner.registry, "channelMemberships", [], row => String(row))
      if (reason === "revoked") owner.runtime.ws.actions.revokeChannelAccess("s1", "c1")
      if (reason === "retired") retireCommunityAccount(owner.registry)
      expect(cachedConversationNavigationHref(owner.client, reason === "account" ? "other" : "viewer", reason === "missing" ? "unknown" : "c1"))
        .toBeUndefined()
      expect(load).not.toHaveBeenCalled()
    },
  )

  it.each(["dm with server", "server without server"] as const)("rejects a cached %s without looking up a target", async combination => {
    const owner = await createCommunityQueryOwner()
    await seedConversationEntry(owner.client, combination === "dm with server" ? dmConversationEntryFixture() : conversationEntryFixture())
    const channel = owner.registry.collections.channels.get("c1")!
    await writeCommunityCollectionRows(owner.registry, "channels", [{ ...channel, serverId: combination === "dm with server" ? "s1" : null }], row => row.id)
    expect(cachedConversationNavigationHref(owner.client, "viewer", "c1")).toBeUndefined()
    expect(load).not.toHaveBeenCalled()
  })

  it.each([
    [false, "held"], [true, "held"],
    [false, "resolved"], [true, "resolved"],
    [false, "return"], [true, "return"],
  ] as const)("uses one entry with strict=%s warming=%s", async (strict, mode) => {
    const owner = await createCommunityQueryOwner()
    const entry = dmConversationEntryFixture()
    if (mode === "return") {
      await seedConversationEntry(owner.client, entry)
      ingestReadStateSnapshot(owner.registry, { revision: 22, readStates: [{ channelId: "c1", lastReadMessageId: "m28", lastReadSeq: 28, lastReadAt: "later" }] })
      entry.messages = Array.from({ length: 27 }, (_, n) => ({ ...entry.messages[0], id: `m${n + 2}`, seq: n + 2,
        createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, n + 2)).toISOString() }))
      entry.channel.messageCount = 28
      entry.readState = { ...entry.readState, lastReadMessageId: "m28", lastReadSeq: 28, lastReadAt: "later" }
      entry.readStateRevision = 22
      entry.selection = { reason: "tail", anchorMessageId: null }
      entry.newBoundary = { afterSeq: 28, target: null }
      entry.page.latestSeq = 28
    } else {
      await publishCommunityLiveSnapshot(owner.client, { snapshot: { kind: "dms", data: { conversations: [dmListRowFixture({ id: "c1", userId: "peer", name: "Peer", discriminator: "0042", avatarVersion: 0, avatar: "P", status: "offline", preview: "" })] } }, proof: { kind: "structural", token: captureCommunityLiveSnapshotToken(owner.client), signal: undefined } })
    }
    const pending = deferred<typeof entry>()
    load.mockReturnValue(pending.promise)
    const warming = prepareNavigationMetadata(owner.client, "/c/me/c1")
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    if (mode !== "held") await act(async () => { pending.resolve(entry); await warming })
    const navigation = { entryIntent: { href: "/c/me/c1" } }
    const wrapper = ({ children }: React.PropsWithChildren) => <QueryClientProvider client={owner.client}><CommunityDbProvider registry={owner.registry}><CommunityRouteContext value={{ navigation } as never}>{children}</CommunityRouteContext></CommunityDbProvider></QueryClientProvider>
    const lifetime = { setup: 0, cleanup: 0 }
    const hook = renderHook(() => {
      useEffect(() => { lifetime.setup += 1; return () => { lifetime.cleanup += 1 } }, [])
      return { metadata: useChannelMetadata(null, "c1"), messages: useDmMessages("c1") }
    }, { wrapper, reactStrictMode: strict })
    if (mode === "held") await act(async () => { pending.resolve(entry); await warming })
    await waitFor(() => expect(hook.result.current.metadata.canRead).toBe(true))
    await waitFor(() => expect(hook.result.current.messages.messages.some(m => m.id === (mode === "return" ? "m28" : "m1"))).toBe(true))
    const rows = load.mock.calls.map(([path, options]) => ({ path, aborted: (options as ApiRequestOptions | undefined)?.signal?.aborted ?? false }))
    console.log(JSON.stringify({ strict, mode, lifetime, calls: rows }))
    expect(lifetime.setup).toBe(strict ? 2 : 1)
    expect(load).toHaveBeenCalledOnce()
    hook.unmount()
    await waitFor(() => expect(owner.client.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries("c1") }).reduce((n, q) => n + q.getObserversCount(), 0)).toBe(0))
  })
  it.each(["account", "channel"] as const)("still cancels warming and rejects late data after %s retirement", async kind => {
    const owner = await createCommunityQueryOwner()
    const entry = dmConversationEntryFixture()
    await publishCommunityLiveSnapshot(owner.client, { snapshot: { kind: "dms", data: { conversations: [dmListRowFixture({ id: "c1", userId: "peer", name: "Peer", discriminator: "0042", avatarVersion: 0, avatar: "P", status: "offline", preview: "" })] } }, proof: { kind: "structural", token: captureCommunityLiveSnapshotToken(owner.client), signal: undefined } })
    const pending = deferred<typeof entry>()
    load.mockReturnValue(pending.promise)
    const warming = prepareNavigationMetadata(owner.client, "/c/me/c1")
    await waitFor(() => expect(load).toHaveBeenCalledOnce())
    const signal = (load.mock.calls[0][1] as ApiRequestOptions).signal!
    const originals = owner.client.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries("c1") })
    expect(originals).toHaveLength(1)
    const original = originals[0]
    if (kind === "account") retireCommunityAccount(owner.registry)
    else retireCommunityChannelReading(owner.registry, "c1", { reason: "read-denied", serverId: null })
    await warming
    expect(original.getObserversCount()).toBe(0)
    expect(signal.aborted).toBe(true)
    await act(async () => { pending.resolve(entry); await Promise.resolve() })
    expect(owner.registry.collections.channels.get("c1")?.id).toBe("c1")
    expect(owner.client.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries("c1") }).reduce((n, q) => n + q.getObserversCount(), 0)).toBe(0)
    expect(load).toHaveBeenCalledOnce()
  })

  it.each(["route", "stored"] as const)("warms the actual %s Forum tag and shares that target key", async source => {
    const owner = await createCommunityQueryOwner()
    const value = forumConversationEntryFixture()
    await seedConversationEntry(owner.client, value)
    owner.client.removeQueries({ queryKey: communityKeys.conversationEntries("c1") })
    writeForumTagSelection(localStorage, "c1", source === "stored" ? "saved" : "different")
    load.mockResolvedValue(value)
    try {
      const href = source === "route" ? "/c/channels/s1/c1?tag=explicit" : "/c/channels/s1/c1"
      await prepareNavigationMetadata(owner.client, href)
      await prepareNavigationMetadata(owner.client, href)
      expect(load.mock.calls.map(([url]) => url)).toEqual([`/api/community/channels/c1/messages?entry=1&window=tail&tag=${source === "route" ? "explicit" : "saved"}&includeRefs=1`])
    } finally { localStorage.clear() }
  })

  it("shares a single entry QueryKey across prefetch and mount with 0 refetches across >5s dwell when WS is live and 0 double-fetch after expiry", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const owner = await createCommunityQueryOwner()
      owner.runtime.ws.actions.markAccessConnected()
      owner.runtime.ws.actions.setConnectionStatus("connected")
      const entry = dmConversationEntryFixture()
      await publishCommunityLiveSnapshot(owner.client, {
        snapshot: { kind: "dms", data: { conversations: [dmListRowFixture({ id: "c1", userId: "peer", name: "Peer", discriminator: "0042", avatarVersion: 0, avatar: "P", status: "offline", preview: "" })] } },
        proof: { kind: "structural", token: captureCommunityLiveSnapshotToken(owner.client), signal: undefined },
      })
      load.mockResolvedValue(entry)

      const navigation = { entryIntent: { href: "/c/me/c1" } }
      const wrapper = ({ children }: React.PropsWithChildren) => (
        <QueryClientProvider client={owner.client}>
          <CommunityDbProvider registry={owner.registry}>
            <CommunityRouteContext value={{ navigation } as never}>{children}</CommunityRouteContext>
          </CommunityDbProvider>
        </QueryClientProvider>
      )

      // Visit 1: prefetch settles before mount -> single QueryKey, single fetch.
      await prepareNavigationMetadata(owner.client, "/c/me/c1")
      const firstMount = renderHook(() => ({ metadata: useChannelMetadata(null, "c1"), messages: useDmMessages("c1") }), { wrapper })
      await waitFor(() => expect(firstMount.result.current.metadata.canRead).toBe(true))
      expect(load).toHaveBeenCalledTimes(1)
      expect(owner.client.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries("c1") })).toHaveLength(1)
      firstMount.unmount()

      // Dwell 15s (> 5s default, < WS-live staleTime): prefetch + remount fire 0 requests.
      const warmDwellMs = 15_000
      vi.advanceTimersByTime(warmDwellMs)
      await prepareNavigationMetadata(owner.client, "/c/me/c1")
      const warmMount = renderHook(() => ({ metadata: useChannelMetadata(null, "c1"), messages: useDmMessages("c1") }), { wrapper })
      await waitFor(() => expect(warmMount.result.current.metadata.canRead).toBe(true))
      expect(load).toHaveBeenCalledTimes(1)
      const [entryBeforeExpiry] = owner.client.getQueryCache().findAll({
        queryKey: communityKeys.conversationEntries("c1"),
      })
      expect(entryBeforeExpiry).toBeDefined()
      warmMount.unmount()

      // Dwell past WS-live staleTime (< gcTime since unmount): prefetch refreshes same entry, mount reuses it.
      vi.advanceTimersByTime(CONVERSATION_ENTRY_WS_LIVE_STALE_TIME_MS - warmDwellMs + 5_000)
      expect(owner.client.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries("c1") }))
        .toEqual([entryBeforeExpiry])
      await prepareNavigationMetadata(owner.client, "/c/me/c1")
      expect(load).toHaveBeenCalledTimes(2)
      const expiredMount = renderHook(() => ({ metadata: useChannelMetadata(null, "c1"), messages: useDmMessages("c1") }), { wrapper })
      await waitFor(() => expect(expiredMount.result.current.metadata.canRead).toBe(true))
      expect(load).toHaveBeenCalledTimes(2)
      expect(owner.client.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries("c1") }))
        .toEqual([entryBeforeExpiry])
      expiredMount.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("prevents cutoff ping-pong between concurrent useChannelMetadata and useDmMessages and skips hover prefetch on active channels", async () => {
    const owner = await createCommunityQueryOwner()
    owner.runtime.ws.actions.markAccessConnected()
    owner.runtime.ws.actions.setConnectionStatus("connected")
    const entry1 = dmConversationEntryFixture()
    const entry2 = {
      ...dmConversationEntryFixture(),
      readState: { ...entry1.readState, lastReadMessageId: "m2", lastReadSeq: 2 },
      readStateRevision: 5,
      newBoundary: { afterSeq: 2, target: null },
      messages: [...entry1.messages, { ...entry1.messages[0]!, id: "m2", seq: 2, content: "Second" }],
      page: { ...entry1.page, latestSeq: 2 },
    }
    await publishCommunityLiveSnapshot(owner.client, {
      snapshot: { kind: "dms", data: { conversations: [dmListRowFixture({ id: "c1", userId: "peer", name: "Peer", discriminator: "0042", avatarVersion: 0, avatar: "P", status: "offline", preview: "" })] } },
      proof: { kind: "structural", token: captureCommunityLiveSnapshotToken(owner.client), signal: undefined },
    })
    load.mockImplementation(async (url: string) => (url.includes("newAfterSeq=2") ? entry2 : entry1))

    let currentIntent = { href: "/c/me/c1", id: 1 }
    const wrapper = ({ children }: React.PropsWithChildren) => (
      <QueryClientProvider client={owner.client}>
        <CommunityDbProvider registry={owner.registry}>
          <CommunityRouteContext value={{ navigation: { entryIntent: currentIntent } } as never}>{children}</CommunityRouteContext>
        </CommunityDbProvider>
      </QueryClientProvider>
    )

    const view = renderHook(() => ({ metadata: useChannelMetadata(null, "c1"), messages: useDmMessages("c1") }), { wrapper })
    await waitFor(() => expect(view.result.current.metadata.canRead).toBe(true))
    expect(load).toHaveBeenCalledTimes(1)

    // Advance read pointer while both observers are mounted -> hovering active channel must NOT trigger a refetch.
    await act(async () => {
      await ingestReadStateSnapshot(owner.registry, {
        revision: 5,
        readStates: [{ channelId: "c1", lastReadMessageId: "m2", lastReadAt: "2026-10-01T00:02:00.000Z", lastReadSeq: 2 }],
      })
    })
    await prepareNavigationMetadata(owner.client, "/c/me/c1")
    expect(load).toHaveBeenCalledTimes(1)

    // New entryIntent updates messages cutoff to 2 -> refetches exactly once (metadata observer does NOT ping-pong back to 1).
    currentIntent = { href: "/c/me/c1", id: 2 }
    view.rerender()
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
    expect(load.mock.calls[1]![0]).toContain("newAfterSeq=2")
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(load).toHaveBeenCalledTimes(2)

    // Subsequent hover after another read advance still skips active mounted query (0 wasted requests).
    await act(async () => {
      await ingestReadStateSnapshot(owner.registry, {
        revision: 6,
        readStates: [{ channelId: "c1", lastReadMessageId: "m3", lastReadAt: "2026-10-01T00:03:00.000Z", lastReadSeq: 3 }],
      })
    })
    await prepareNavigationMetadata(owner.client, "/c/me/c1")
    expect(load).toHaveBeenCalledTimes(2)
    view.unmount()
  })

  it("recognizes DM sidechat threads in cached navigation target lookup", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    const at = "2026-10-01T00:00:00.000Z"
    const base = {
      serverId: null, categoryId: null, topic: "", position: 0, parentMessageId: null,
      creatorId: "viewer", messageCount: 1, archived: false, muted: false, lastMessageAt: at, createdAt: at, tags: [], pending: false,
    }
    await owner.registry.collections.channels.utils.writeInsert([
      { ...base, id: "dm_1", name: null, type: "dm", parentChannelId: null },
      { ...base, id: "th_dm_1", name: "Sidechat", type: "thread", parentChannelId: "dm_1" },
    ])
    await owner.registry.collections.channelMemberships.utils.writeInsert({
      id: "th_dm_1:viewer:access", channelId: "th_dm_1", userId: "viewer", relation: "access", source: "explicit",
    })
    expect(cachedConversationNavigationHref(owner.client, "viewer", "th_dm_1")).toBe("/c/me/th_dm_1")
  })

})
