import { attentionSnapshotScenarioFixture, resourceBundleFixture } from "@/test/community-resource-fixtures"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { communityKeys } from "@/lib/query-keys"
import { captureCommunityLiveSnapshotToken, publishCommunityConversationReadState } from "@/lib/community-db/sync"
import { currentConversationReadState } from "@/lib/community/navigation/conversation-entry"
import { disposeAccountReadStateReconciliation, projectReadStateEnvelope, reconcileAccountReadState } from "./read-state-reconciliation"

const apiFetch = vi.hoisted(() => vi.fn())
type DesktopTarget =
  | { kind: "server"; serverId: string; channelId: string }
  | { kind: "dm"; channelId: string }

const platformMocks = vi.hoisted(() => ({
  desktop: false,
  mobile: false,
  dismissDesktop: vi.fn(async () => undefined),
  dismissMobile: vi.fn(async () => undefined),
  dismissWeb: vi.fn(async () => undefined),
  resolveShownDesktop: vi.fn((_viewerId: string, _channelId: string): DesktopTarget | null => null),
}))
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }))
vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    isDesktop: () => platformMocks.desktop,
    isMobile: () => platformMocks.mobile,
  }
})
vi.mock("@/lib/community/notifications/desktop-system-notification", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/community/notifications/desktop-system-notification")
  >("@/lib/community/notifications/desktop-system-notification")
  return {
    ...actual,
    dismissDesktopSystemNotificationConversation: platformMocks.dismissDesktop,
    resolveShownDesktopNotificationConversation: platformMocks.resolveShownDesktop,
  }
})
vi.mock("@/lib/community/notifications/mobile-system-notification", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/community/notifications/mobile-system-notification")
  >("@/lib/community/notifications/mobile-system-notification")
  return {
    ...actual,
    dismissMobileSystemNotificationConversation: platformMocks.dismissMobile,
  }
})
vi.mock("@/lib/community/notifications/web-system-notification", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/community/notifications/web-system-notification")
  >("@/lib/community/notifications/web-system-notification")
  return {
    ...actual,
    dismissWebSystemNotificationConversation: platformMocks.dismissWeb,
  }
})
let owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>
const row = (seq: number) => ({ channelId: "c1", lastReadMessageId: `m${seq}`, lastReadAt: `2026-10-27T00:00:0${seq}.000Z`, lastReadSeq: seq })
const snapshot = (revision: number, seq = revision) => ({ revision, readStates: [row(seq)] })
const attention = { resources: resourceBundleFixture(), scopes: [], items: [], limit: 100, truncated: false, included: { servers: [], channels: [], dms: [], profiles: [], messages: [] } }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
beforeEach(async () => {
  apiFetch.mockReset()
  platformMocks.desktop = false
  platformMocks.mobile = false
  platformMocks.dismissDesktop.mockClear()
  platformMocks.dismissMobile.mockClear()
  platformMocks.dismissWeb.mockClear()
  platformMocks.resolveShownDesktop.mockReset().mockReturnValue(null)
  owner = await createCommunityQueryOwner()
  apiFetch.mockImplementation(async (path: string) => path.endsWith("/attention") ? attention : snapshot(1))
})
afterEach(async () => { await owner.client.cancelQueries(); await owner.registry.cleanup(); owner.client.clear(); vi.useRealTimers() })

describe("native account read-state reconciliation", () => {
  it("publishes canonical cursors and caches only the transport revision", async () => {
    await reconcileAccountReadState(owner.client)
    expect(currentConversationReadState(owner.client, "c1")).toMatchObject(row(1))
    expect(owner.client.getQueryData(communityKeys.accountReadStateSnapshot())).toEqual({ revision: 1 })
    expect(apiFetch.mock.calls.map(([path]) => path)).toEqual(["/api/community/users/me/read-state", "/api/community/users/me/attention"])
    expect(projectReadStateEnvelope(owner.client, { revision: 1, inboxChanged: true })).toBe("stale")
    expect(projectReadStateEnvelope(owner.client, { revision: 2, inboxChanged: true })).toBe("gap")
  })

  it("shares both native transports without a second attention read when the confirmed revision stays current", async () => {
    await reconcileAccountReadState(owner.client, { reconcileAttention: false })
    apiFetch.mockClear()
    await Promise.all([reconcileAccountReadState(owner.client), reconcileAccountReadState(owner.client)])
    expect(apiFetch.mock.calls.map(([path]) => path)).toEqual(["/api/community/users/me/read-state?sinceRevision=1", "/api/community/users/me/attention"])
  })

  it("rechecks an early attention count only after a held read-state advances its confirmed revision", async () => {
    await reconcileAccountReadState(owner.client, { reconcileAttention: false })
    apiFetch.mockClear()
    const gate = deferred<ReturnType<typeof snapshot>>()
    let attentionReads = 0
    apiFetch.mockImplementation(async (path: string) => path.includes("/read-state") ? gate.promise : attentionSnapshotScenarioFixture({
      ...attention,
      scopes: [{ scopeId: "c1", channelId: "c1", serverId: null, parentChannelId: null, ordinaryUnread: true, lastUnreadSeq: 5, unreadCount: ++attentionReads === 1 ? 5 : 3, attentionCount: 0, lastAttentionSeq: null }],
      included: { ...attention.included, dms: [{ id: "c1", userId: "peer", name: "Peer", discriminator: "0002", avatar: "P", avatarVersion: 0, lastMessageAt: "2026-10-27T00:00:05.000Z", lastUnreadSeq: 5 }], profiles: [{ userId: "peer", name: "Peer", discriminator: "0002", avatar: "P", avatarVersion: 0 }] },
    }))
    const outcome = reconcileAccountReadState(owner.client).then(() => null, error => error)
    try {
      await vi.waitFor(() => expect(owner.registry.collections.attentionScopes.get("c1")?.unreadCount).toBe(5))
    } finally {
      gate.resolve(snapshot(3, 2))
      expect(await outcome).toBeNull()
    }
    expect(owner.registry.collections.readStates.get("c1")?.lastReadSeq).toBe(2)
    expect(owner.registry.collections.attentionScopes.get("c1")).toMatchObject({ lastUnreadSeq: 5, unreadCount: 3 })
    expect(attentionReads).toBe(2)
  })

  it("joins simultaneous reads through the original native Query", async () => {
    const gate = deferred<ReturnType<typeof snapshot>>()
    apiFetch.mockReturnValue(gate.promise)
    const first = reconcileAccountReadState(owner.client, { reconcileAttention: false })
    const second = reconcileAccountReadState(owner.client, { reconcileAttention: false })
    expect(apiFetch).toHaveBeenCalledOnce()
    gate.resolve(snapshot(2))
    expect((await Promise.all([first, second])).map(value => value.revision)).toEqual([2, 2])
    expect(apiFetch).toHaveBeenCalledOnce()
  })

  it("retries an old in-flight snapshot against a later revision target without publishing it", async () => {
    vi.useFakeTimers()
    const gate = deferred<ReturnType<typeof snapshot>>()
    apiFetch.mockReturnValueOnce(gate.promise).mockResolvedValue(snapshot(5))
    const first = reconcileAccountReadState(owner.client, { targetRevision: 2, reconcileAttention: false })
    const second = reconcileAccountReadState(owner.client, { targetRevision: 5, reconcileAttention: false })
    gate.resolve(snapshot(2))
    await vi.advanceTimersByTimeAsync(0)
    expect(owner.registry.collections.readStates.get("c1")?.lastReadSeq).not.toBe(2)
    await vi.advanceTimersByTimeAsync(1_000)
    expect((await Promise.all([first, second])).map(value => value.revision)).toEqual([5, 5])
    expect(apiFetch).toHaveBeenCalledTimes(2)
  })

  it("reads the newer target when it arrives during native successful-result publication", async () => {
    vi.useFakeTimers()
    const newer = deferred<ReturnType<typeof snapshot>>()
    apiFetch.mockResolvedValueOnce(snapshot(2)).mockReturnValueOnce(newer.promise).mockResolvedValue(snapshot(5))
    let second: ReturnType<typeof reconcileAccountReadState> | undefined
    const unsubscribe = owner.client.getQueryCache().subscribe(event => {
      if (event.type === "updated" && event.action.type === "success"
        && event.query.queryHash === owner.client.getQueryCache().find({ queryKey: communityKeys.accountReadStateSnapshot(), exact: true })?.queryHash
        && (event.query.state.data as { revision?: number } | undefined)?.revision === 2) {
        second = reconcileAccountReadState(owner.client, { targetRevision: 5, reconcileAttention: false })
      }
    })
    const first = reconcileAccountReadState(owner.client, { targetRevision: 2, reconcileAttention: false })
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(apiFetch).toHaveBeenCalledTimes(2)
      newer.resolve(snapshot(3))
      await vi.advanceTimersByTimeAsync(1_000)
      expect((await Promise.all([first, second!])).map(value => value.revision)).toEqual([5, 5])
      expect(apiFetch).toHaveBeenCalledTimes(3)
      expect(owner.registry.collections.readStates.get("c1")?.lastReadSeq).toBe(5)
    } finally {
      unsubscribe()
      newer.resolve(snapshot(5))
      await Promise.allSettled([first, second])
    }
  })

  it("preserves a newer confirmed ACK floor across an older full snapshot", async () => {
    await publishCommunityConversationReadState(owner.client, row(7), 7, { token: captureCommunityLiveSnapshotToken(owner.client), signal: undefined })
    apiFetch.mockResolvedValue(snapshot(6))
    await reconcileAccountReadState(owner.client, { reconcileAttention: false })
    expect(currentConversationReadState(owner.client, "c1")).toMatchObject(row(7))
    expect(owner.registry.collections.readStateClock.get("account")?.revision).toBe(6)
  })

  it.each(["query", "account", "access", "owner"] as const)("rejects an ignored-abort response after original %s retirement", async (kind) => {
    const gate = deferred<ReturnType<typeof snapshot>>()
    apiFetch.mockReturnValue(gate.promise)
    const pending = reconcileAccountReadState(owner.client, { reconcileAttention: false }).catch(error => error)
    if (kind === "query") owner.client.removeQueries({ queryKey: communityKeys.accountReadStateSnapshot(), exact: true })
    if (kind === "account") owner.runtime.ws.actions.activateProfileAccount("different")
    if (kind === "access") owner.runtime.ws.actions.revokeChannelAccess("s1", "c1")
    if (kind === "owner") disposeAccountReadStateReconciliation(owner.client)
    gate.resolve(snapshot(8))
    expect(await pending).toBeInstanceOf(Error)
    expect(owner.registry.collections.readStates.get("c1")).toBeUndefined()
  })

  it("reports a transport failure without blocking later lifecycle reconciliation", async () => {
    apiFetch.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(snapshot(3))
    await expect(reconcileAccountReadState(owner.client, { targetRevision: 3, reconcileAttention: false })).rejects.toThrow("offline")
    expect(owner.client.getQueryState(communityKeys.accountReadStateSnapshot())?.status).toBe("error")
    expect((await reconcileAccountReadState(owner.client, { targetRevision: 3, reconcileAttention: false })).revision).toBe(3)
    expect(apiFetch).toHaveBeenCalledTimes(2)
  })

  it("skips eager parallel initialAttention when targetRevision advances past the local readStateClock", async () => {
    await owner.registry.collections.readStateClock.utils.writeUpsert({ id: "account", revision: 4 })
    const readGate = deferred<ReturnType<typeof snapshot>>()
    let attentionCalls = 0
    apiFetch.mockImplementation(async (url: string) => {
      if (url.startsWith("/api/community/users/me/read-state")) return readGate.promise
      if (url === "/api/community/users/me/attention") {
        attentionCalls += 1
        return attention
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const pending = reconcileAccountReadState(owner.client, { targetRevision: 5 })
    await Promise.resolve()
    await Promise.resolve()
    // Must not eagerly fetch /attention while /read-state is still in flight for a newer revision.
    expect(attentionCalls).toBe(0)

    readGate.resolve(snapshot(5))
    await pending
    expect(attentionCalls).toBe(1)
  })

  it.each(["web", "mobile", "desktop"] as const)(
    "dismisses %s notifications for channels that advanced during reconnect catch-up without flooding cold boot",
    async (surface) => {
      platformMocks.desktop = surface === "desktop"
      platformMocks.mobile = surface === "mobile"
      // Initial unseeded cold boot (no prior clock, no targetRevision) must NOT blast dismissals.
      await reconcileAccountReadState(owner.client, { reconcileAttention: false })
      expect(platformMocks.dismissWeb).not.toHaveBeenCalled()
      expect(platformMocks.dismissMobile).not.toHaveBeenCalled()
      expect(platformMocks.dismissDesktop).not.toHaveBeenCalled()

      // Subsequent reconnect catch-up advances c1 from seq 1 -> seq 4 and must dismiss it.
      apiFetch.mockResolvedValueOnce(snapshot(4, 4))
      await reconcileAccountReadState(owner.client, { reconcileAttention: false })
      if (surface === "desktop") {
        expect(platformMocks.dismissDesktop).toHaveBeenCalledWith(owner.registry.accountId, {
          kind: "dm",
          channelId: "c1",
        })
      } else if (surface === "mobile") {
        expect(platformMocks.dismissMobile).toHaveBeenCalledWith(owner.registry.accountId, "c1")
      } else {
        expect(platformMocks.dismissWeb).toHaveBeenCalledWith(owner.registry.accountId, "c1")
      }
    },
  )

  it("resolves Desktop dismissal targets across channels, shown targets, and attentionScopes", async () => {
    platformMocks.desktop = true
    await owner.registry.collections.readStateClock.utils.writeUpsert({ id: "account", revision: 1 })
    const baseChannel = {
      categoryId: null,
      topic: "",
      position: 0,
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      messageCount: 1,
      archived: false,
      muted: false,
      lastMessageAt: "2026-10-01T00:00:00.000Z",
      createdAt: "2026-10-01T00:00:00.000Z",
      tags: [],
      pending: false,
    }
    await owner.registry.collections.channels.utils.writeUpsert([
      { ...baseChannel, id: "ch_hydrated_srv", serverId: "srv_1", name: "general", type: "text" },
      { ...baseChannel, id: "dm_hydrated", serverId: null, name: null, type: "dm" },
    ])
    await owner.registry.collections.attentionScopes.utils.writeUpsert([
      {
        scopeId: "dm_scope",
        channelId: "dm_scope",
        serverId: null,
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 3,
        unreadCount: 1,
        attentionCount: 0,
        lastAttentionSeq: null,
      },
      {
        scopeId: "srv_scope",
        channelId: "ch_scope_srv",
        serverId: "srv_scope",
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 4,
        unreadCount: 1,
        attentionCount: 0,
        lastAttentionSeq: null,
      },
    ])
    platformMocks.resolveShownDesktop.mockImplementation((_viewerId: string, channelId: string) =>
      channelId === "ch_shown_srv"
        ? { kind: "server" as const, serverId: "srv_shown", channelId: "ch_shown_srv" }
        : null,
    )
    const readRow = (channelId: string, lastReadMessageId: string) => ({
      channelId,
      lastReadMessageId,
      lastReadAt: "2026-10-01T00:00:00.000Z",
      lastReadSeq: 5,
    })
    apiFetch.mockResolvedValueOnce({
      revision: 5,
      readStates: [
        readRow("ch_hydrated_srv", "m1"),
        readRow("dm_hydrated", "m2"),
        readRow("ch_shown_srv", "m3"),
        readRow("dm_scope", "m4"),
        readRow("ch_scope_srv", "m5"),
      ],
    })

    await reconcileAccountReadState(owner.client, { targetRevision: 5, reconcileAttention: false })

    expect(platformMocks.dismissDesktop).toHaveBeenCalledWith(owner.registry.accountId, {
      kind: "server",
      serverId: "srv_1",
      channelId: "ch_hydrated_srv",
    })
    expect(platformMocks.dismissDesktop).toHaveBeenCalledWith(owner.registry.accountId, {
      kind: "dm",
      channelId: "dm_hydrated",
    })
    expect(platformMocks.dismissDesktop).toHaveBeenCalledWith(owner.registry.accountId, {
      kind: "server",
      serverId: "srv_shown",
      channelId: "ch_shown_srv",
    })
    expect(platformMocks.dismissDesktop).toHaveBeenCalledWith(owner.registry.accountId, {
      kind: "dm",
      channelId: "dm_scope",
    })
    expect(platformMocks.dismissDesktop).toHaveBeenCalledWith(owner.registry.accountId, {
      kind: "server",
      serverId: "srv_scope",
      channelId: "ch_scope_srv",
    })
  })

  it("defers attention until read-state settles when deferAttention is true and falls back on error", async () => {
    await owner.registry.collections.readStateClock.utils.writeUpsert({ id: "account", revision: 4 })
    const readGate = deferred<ReturnType<typeof snapshot>>()
    let attentionCalls = 0
    let abortedAttentionCalls = 0
    apiFetch.mockImplementation(async (url: string, init?: { signal?: AbortSignal }) => {
      if (url.startsWith("/api/community/users/me/read-state")) return readGate.promise
      if (url === "/api/community/users/me/attention") {
        attentionCalls += 1
        init?.signal?.addEventListener("abort", () => { abortedAttentionCalls += 1 })
        return attention
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const pending = reconcileAccountReadState(owner.client, { deferAttention: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(attentionCalls).toBe(0)

    readGate.resolve(snapshot(5))
    await pending
    expect(attentionCalls).toBe(1)
    expect(abortedAttentionCalls).toBe(0)

    // If read-state fails under deferAttention, attention must still reconcile once as fallback.
    apiFetch.mockImplementation(async (url: string) => {
      if (url.startsWith("/api/community/users/me/read-state")) throw new Error("read-state offline")
      if (url === "/api/community/users/me/attention") {
        attentionCalls += 1
        return attention
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    await expect(reconcileAccountReadState(owner.client, { deferAttention: true }))
      .rejects.toThrow("read-state offline")
    expect(attentionCalls).toBe(2)
  })
})
