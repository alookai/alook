
import { createCommunityWsStore } from "./ws"
const nativeStore = createCommunityWsStore(null)
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  SEEN_DELIVERY_OPERATION_MAX,
  SEEN_DELIVERY_OPERATION_TRIM_TO,
  SEEN_MESSAGE_MAX,
  SEEN_MESSAGE_TRIM_TO,
  useCommunityWsStore,
} from "./ws"

beforeEach(() => {
  nativeStore.actions.reset()
})

function activate(viewerId = "viewer") {
  nativeStore.actions.activateProfileAccount(viewerId)
  return nativeStore.actions.beginPresenceSnapshot()
}

describe("useCommunityWsStore", () => {
  it("publishes connection status, binds retry, and resets both safely", () => {
    const calls: string[] = []
    nativeStore.actions.setConnectionStatus("reconnecting")
    nativeStore.actions.bindReconnectNow(() => calls.push("retry"))
    nativeStore.get().reconnectNow()
    expect(calls).toEqual(["retry"])

    nativeStore.actions.reset()
    expect(nativeStore.get().connectionStatus).toBe("connected")
    nativeStore.get().reconnectNow()
    expect(calls).toEqual(["retry"])
  })

  it("tracks websocket authentication without treating transport loss as revocation", () => {
    expect(nativeStore.get()).toMatchObject({ accessConnected: false, accessEpoch: 0 })
    nativeStore.actions.markAccessDisconnected()
    expect(nativeStore.get()).toMatchObject({ accessConnected: false, accessEpoch: 0 })
    nativeStore.actions.markAccessConnected()
    nativeStore.actions.markAccessDisconnected()
    nativeStore.actions.markAccessDisconnected()
    expect(nativeStore.get()).toMatchObject({ accessConnected: false, accessEpoch: 0 })
  })

  it("keeps only presence in the websocket overlay", () => {
    activate()
    nativeStore.actions.setPresence("u1", "online")
    expect(nativeStore.get().presenceByUserId).toEqual(
      new Map([["u1", "online"]]),
    )
    expect(nativeStore.get()).not.toHaveProperty("profilesByUserId")
  })

  it("preserves a live presence delta over an older HTTP seed", () => {
    const request = activate()
    nativeStore.actions.setPresence("u1", "online")
    nativeStore.actions.seedPresence(request, [["u1", "offline"]])
    expect(nativeStore.get().presenceByUserId.get("u1")).toBe("online")
  })

  it("rejects a presence seed after viewer switch or reset", () => {
    const oldSnapshot = activate("viewer-a")
    nativeStore.actions.activateProfileAccount("viewer-b")
    expect(nativeStore.actions.seedPresence(oldSnapshot, [["u1", "online"]]))
      .toBe(false)
    const beforeReset = nativeStore.actions.beginPresenceSnapshot()
    nativeStore.actions.reset()
    nativeStore.actions.activateProfileAccount("viewer-b")
    expect(nativeStore.actions.seedPresence(beforeReset, [["u1", "online"]]))
      .toBe(false)
    expect(nativeStore.get().presenceByUserId.size).toBe(0)
  })

  it("deduplicates seen messages and trims the oldest ids", () => {
    nativeStore.actions.markSeenMessage("m1")
    const first = nativeStore.get().seenMessageIds
    nativeStore.actions.markSeenMessage("m1")
    expect(nativeStore.get().seenMessageIds).toBe(first)

    for (let index = 2; index <= SEEN_MESSAGE_MAX + 1; index += 1) {
      nativeStore.actions.markSeenMessage(`m${index}`)
    }
    const after = nativeStore.get().seenMessageIds
    expect(after.size).toBe(SEEN_MESSAGE_TRIM_TO)
    expect(after.has("m1")).toBe(false)
    expect(after.has(`m${SEEN_MESSAGE_MAX + 1}`)).toBe(true)
  })

  it("locks delivery digests and keeps same-digest failures retryable", () => {
    const digest = "a".repeat(64)
    expect(nativeStore.actions.observeDeliveryOperation("op", digest)).toBe("new")
    expect(nativeStore.actions.observeDeliveryOperation("op", digest)).toBe("retryable")
    expect(nativeStore.actions.observeDeliveryOperation("op", "b".repeat(64)))
      .toBe("conflict")
    expect(nativeStore.actions.completeDeliveryOperation("op", digest)).toBe(true)
    expect(nativeStore.actions.observeDeliveryOperation("op", digest)).toBe("duplicate")
  })

  it("bounds delivery operations and clears transient state on reset", () => {
    for (let index = 0; index <= SEEN_DELIVERY_OPERATION_MAX; index += 1) {
      const digest = index.toString(16).padStart(64, "0")
      nativeStore.actions.observeDeliveryOperation(`op-${index}`, digest)
      if (index % 2 === 0) {
        nativeStore.actions.completeDeliveryOperation(`op-${index}`, digest)
      }
    }
    expect(nativeStore.get().seenDeliveryOperations.size)
      .toBe(SEEN_DELIVERY_OPERATION_TRIM_TO)
    const accountEpoch = nativeStore.get().profileAccountEpoch
    nativeStore.actions.reset()
    expect(nativeStore.get()).toMatchObject({
      profileViewerId: null,
      profileAccountEpoch: accountEpoch + 1,
    })
    expect(nativeStore.get().seenDeliveryOperations.size).toBe(0)
    expect(nativeStore.get().seenMessageIds.size).toBe(0)
  })

  it("triggers zero store subscriber broadcasts on message and delivery-operation dedup mutations", () => {
    let broadcasts = 0
    const sub = nativeStore.subscribe(() => {
      broadcasts += 1
    })
    try {
      for (let i = 0; i <= SEEN_MESSAGE_MAX + 5; i += 1) {
        nativeStore.actions.markSeenMessage(`seen-${i}`)
      }
      for (let i = 0; i <= SEEN_DELIVERY_OPERATION_MAX + 5; i += 1) {
        const digest = i.toString(16).padStart(64, "0")
        expect(nativeStore.actions.observeDeliveryOperation(`op-nb-${i}`, digest)).toBe("new")
        expect(nativeStore.actions.completeDeliveryOperation(`op-nb-${i}`, digest)).toBe(true)
        expect(nativeStore.actions.observeDeliveryOperation(`op-nb-${i}`, digest)).toBe("duplicate")
      }
      expect(broadcasts).toBe(0)
      expect(nativeStore.actions.hasSeenMessage("seen-0")).toBe(false)
      expect(nativeStore.actions.hasSeenMessage(`seen-${SEEN_MESSAGE_MAX + 5}`)).toBe(true)
      expect(nativeStore.get().seenMessageIds.size).toBe(SEEN_MESSAGE_TRIM_TO + 5)
      expect(nativeStore.get().seenDeliveryOperations.size).toBe(SEEN_DELIVERY_OPERATION_TRIM_TO + 5)
    } finally {
      sub.unsubscribe()
    }
  })

  it("keeps audit facts outside the transient owner", () => {
    expect(nativeStore.get()).not.toHaveProperty("botAuditEvents")
  })

  it("coalesces rapid setPresence bursts into one subscriber notification without quadratic map clones", async () => {
    activate()
    let notifications = 0
    const unsub = nativeStore.subscribe(() => {
      notifications += 1
    })
    let mapEntriesCopied = 0
    const origMapIter = Map.prototype[Symbol.iterator]
    const mapIterSpy = vi.spyOn(Map.prototype, Symbol.iterator).mockImplementation(function (this: Map<unknown, unknown>) {
      mapEntriesCopied += this.size
      return origMapIter.call(this)
    })

    try {
      for (let i = 0; i < 500; i += 1) {
        nativeStore.actions.setPresence(`u-${i}`, "online")
      }
      expect(nativeStore.get().presenceByUserId.get("u-499")).toBe("online")
      await new Promise((resolve) => setTimeout(resolve, 25))
    } finally {
      mapIterSpy.mockRestore()
      unsub.unsubscribe()
    }

    expect(notifications).toBe(1)
    expect(mapEntriesCopied).toBeLessThanOrEqual(1000)
  })

  it("dedupes applyBotRuntimeSnapshot/Update and preserves botRuntimeById and activeWorkThreadsById across markAccessDisconnected until reconnect snapshot replaces them", () => {
    let notifications = 0
    const unsub = nativeStore.subscribe(() => {
      notifications += 1
    })
    try {
      const cloneA = {
        id: "c_0123456789abcdef",
        purpose: "Audit perf",
        status: "working" as const,
        createdAt: "2026-12-13T10:00:00.000Z",
        workingSince: "2026-12-13T10:01:00.000Z",
        model: "gpt-5.4",
      }
      const threadA = {
        channelId: "wt_1",
        title: "Sync fix",
        projectId: "p_1",
        projectName: "alook",
        updatedAt: "2026-12-18T01:00:00.000Z",
        lastMessageAt: "2026-12-18T01:00:00.000Z",
      }
      expect(nativeStore.get().botRuntimeHydrated).toBe(false)

      // Initial atomic snapshot commits bots + threads + hydrated in one notification
      nativeStore.actions.applyBotRuntimeSnapshot(
        [{ botId: "bot_1", machineId: "m_1", online: true, state: "working", clones: [cloneA] }],
        [threadA],
      )
      expect(notifications).toBe(1)
      expect(nativeStore.get().botRuntimeHydrated).toBe(true)
      const afterSnapshotBots = nativeStore.get().botRuntimeById
      const afterSnapshotThreads = nativeStore.get().activeWorkThreadsById

      // Identical snapshot resend is a zero-work no-op
      nativeStore.actions.applyBotRuntimeSnapshot(
        [{ botId: "bot_1", machineId: "m_1", online: true, state: "working", clones: [{ ...cloneA }] }],
        [{ ...threadA }],
      )
      expect(notifications).toBe(1)
      expect(nativeStore.get().botRuntimeById).toBe(afterSnapshotBots)
      expect(nativeStore.get().activeWorkThreadsById).toBe(afterSnapshotThreads)

      // Backend-only clone mutation updates botRuntimeById; identical resend stays a no-op
      const cloneWithBackend = { ...cloneA, backend: "claude" }
      nativeStore.actions.applyBotRuntimeUpdate([
        { botId: "bot_1", machineId: "m_1", online: true, state: "working", clones: [cloneWithBackend] },
      ])
      expect(notifications).toBe(2)
      expect(nativeStore.get().botRuntimeById.get("bot_1")?.clones[0]?.backend).toBe("claude")
      const afterBackendBots = nativeStore.get().botRuntimeById
      nativeStore.actions.applyBotRuntimeUpdate([
        { botId: "bot_1", machineId: "m_1", online: true, state: "working", clones: [{ ...cloneWithBackend }] },
      ])
      expect(notifications).toBe(2)
      expect(nativeStore.get().botRuntimeById).toBe(afterBackendBots)

      // Incremental update mutates once; identical resend is a no-op
      nativeStore.actions.applyBotRuntimeUpdate([
        { botId: "bot_1", machineId: "m_1", online: true, state: "idle", clones: [] },
      ])
      expect(notifications).toBe(3)
      nativeStore.actions.applyBotRuntimeUpdate([
        { botId: "bot_1", machineId: "m_1", online: true, state: "idle", clones: [] },
      ])
      expect(notifications).toBe(3)

      // Transient WS disconnect preserves botRuntimeById, activeWorkThreadsById, and botRuntimeHydrated
      nativeStore.actions.markAccessConnected()
      notifications = 0
      nativeStore.actions.markAccessDisconnected()
      expect(nativeStore.get().accessConnected).toBe(false)
      expect(nativeStore.get().botRuntimeById.size).toBe(1)
      expect(nativeStore.get().activeWorkThreadsById.size).toBe(1)
      expect(nativeStore.get().botRuntimeHydrated).toBe(true)
      expect(notifications).toBe(1)

      // Repeated disconnect while already disconnected is a strict no-op
      nativeStore.actions.markAccessDisconnected()
      expect(notifications).toBe(1)

      // Reconnect atomic snapshot replaces old entries cleanly
      nativeStore.actions.applyBotRuntimeSnapshot([], [])
      expect(nativeStore.get().botRuntimeById.size).toBe(0)
      expect(nativeStore.get().activeWorkThreadsById.size).toBe(0)
      expect(nativeStore.get().botRuntimeHydrated).toBe(true)

      // Bidirectional snapshot vs live server WORK_THREAD_UPDATED race + clock-skew discipline:
      const stale = { ...threadA, channelId: "wt_stale", updatedAt: "2026-12-18T00:59:00.000Z" }
      const finished = { ...threadA, channelId: "wt_fin", updatedAt: "2026-12-18T00:59:50.000Z" }
      const deleted = { ...threadA, channelId: "wt_del", updatedAt: "2026-12-18T00:59:55.000Z" }
      const started = { ...threadA, channelId: "wt_new", updatedAt: "2026-12-18T01:00:05.000Z" }
      const localAhead = { ...threadA, channelId: "wt_local_ahead", updatedAt: "2026-12-18T01:10:00.000Z" }
      const serverAfterLocalClear = { ...threadA, channelId: "wt_local_clear", updatedAt: "2026-12-18T01:00:01.000Z" }
      nativeStore.actions.upsertActiveWorkThread(stale, { serverUpdatedAt: stale.updatedAt })
      nativeStore.actions.upsertActiveWorkThread(finished, { serverUpdatedAt: finished.updatedAt })
      nativeStore.actions.upsertActiveWorkThread(deleted, { serverUpdatedAt: deleted.updatedAt })
      nativeStore.actions.removeActiveWorkThread("wt_fin", { serverUpdatedAt: "2026-12-18T01:00:02.000Z" })
      nativeStore.actions.removeActiveWorkThread("wt_del", { deleted: true })
      nativeStore.actions.upsertActiveWorkThread(started, { serverUpdatedAt: started.updatedAt })
      // Client clock -10min behind local patch must not erase serverUpdatedAt; stale server remove must not clear newer server start
      nativeStore.actions.upsertActiveWorkThread({ ...started, updatedAt: "2026-12-18T00:50:00.000Z" })
      nativeStore.actions.removeActiveWorkThread("wt_new", { serverUpdatedAt: "2026-12-18T01:00:01.000Z" })
      // Client clock +10min ahead local upsert/remove must neither survive authoritative snapshot nor block it with local tombstones
      nativeStore.actions.upsertActiveWorkThread(localAhead)
      nativeStore.actions.removeActiveWorkThread("wt_local_clear")
      nativeStore.actions.applyBotRuntimeSnapshot([], [finished, deleted, serverAfterLocalClear], "2026-12-18T01:00:00.000Z")
      expect([...nativeStore.get().activeWorkThreadsById.keys()].sort()).toEqual(["wt_local_clear", "wt_new"])
    } finally {
      unsub.unsubscribe()
    }
  })

  it("merges community:bot.sidechat_runtime across both arrival orders, binding-only updates, clearing, removedBotIds, resync, and reset", () => {
    activate()
    const clone1 = {
      id: "c_0123456789abcdef",
      purpose: "Sidechat task",
      status: "working" as const,
      createdAt: "2026-12-25T00:00:00.000Z",
    }
    const baseBot = {
      botId: "bot_1",
      machineId: "m_1",
      online: true,
      state: "working" as const,
      clones: [clone1],
    }

    // Order A: runtime_snapshot arrives BEFORE sidechat_runtime(mode:"snapshot")
    nativeStore.actions.applyBotRuntimeSnapshot([baseBot])
    expect(nativeStore.get().botRuntimeById.get("bot_1")?.clones[0]?.dmChannelId).toBeUndefined()

    nativeStore.actions.applyBotSidechatRuntime("snapshot", [{
      botId: "bot_1",
      bindings: [{ cloneId: clone1.id, dmChannelId: "ch_sc_1", dmChannelRef: "/.dm/gus#1813/#7", origin: "owner" }],
    }])
    expect(nativeStore.get().botRuntimeById.get("bot_1")?.clones[0]).toMatchObject({
      id: clone1.id,
      dmChannelId: "ch_sc_1",
      dmChannelRef: "/.dm/gus#1813/#7",
      origin: "owner",
    })

    // Duplicate identical sidechat_runtime update is a strict referential no-op
    const beforeDup = nativeStore.get().botRuntimeById
    nativeStore.actions.applyBotSidechatRuntime("update", [{
      botId: "bot_1",
      bindings: [{ cloneId: clone1.id, dmChannelId: "ch_sc_1", dmChannelRef: "/.dm/gus#1813/#7", origin: "owner" }],
    }])
    expect(nativeStore.get().botRuntimeById).toBe(beforeDup)

    // Binding-only update mutates dmChannelId cleanly
    nativeStore.actions.applyBotSidechatRuntime("update", [{
      botId: "bot_1",
      bindings: [{ cloneId: clone1.id, dmChannelId: "ch_sc_2", dmChannelRef: "/.dm/gus#1813/#8", origin: "bot" }],
    }])
    expect(nativeStore.get().botRuntimeById.get("bot_1")?.clones[0]).toMatchObject({
      dmChannelId: "ch_sc_2",
      dmChannelRef: "/.dm/gus#1813/#8",
      origin: "bot",
    })

    // Clearing bindings (bindings: []) strips sidechat fields from projected clone
    nativeStore.actions.applyBotSidechatRuntime("update", [{ botId: "bot_1", bindings: [] }])
    expect(nativeStore.get().botRuntimeById.get("bot_1")?.clones[0]?.dmChannelId).toBeUndefined()

    // Order B: sidechat_runtime(mode:"snapshot") arrives BEFORE runtime_snapshot
    nativeStore.actions.reset()
    activate()
    nativeStore.actions.applyBotSidechatRuntime("snapshot", [{
      botId: "bot_1",
      bindings: [{ cloneId: clone1.id, dmChannelId: "ch_early", dmChannelRef: "/.dm/gus#1813/#10", origin: "owner" }],
    }])
    nativeStore.actions.applyBotRuntimeSnapshot([baseBot])
    expect(nativeStore.get().botRuntimeById.get("bot_1")?.clones[0]).toMatchObject({
      dmChannelId: "ch_early",
      dmChannelRef: "/.dm/gus#1813/#10",
      origin: "owner",
    })

    // Resync with empty sidechat_runtime snapshot clears stale bindings
    nativeStore.actions.applyBotSidechatRuntime("snapshot", [])
    expect(nativeStore.get().botRuntimeById.get("bot_1")?.clones[0]?.dmChannelId).toBeUndefined()

    // removedBotIds on runtime_update prunes bindings so re-adding bot later does not resurrect stale binding
    nativeStore.actions.applyBotSidechatRuntime("update", [{
      botId: "bot_1",
      bindings: [{ cloneId: clone1.id, dmChannelId: "ch_stale", dmChannelRef: "/.dm/gus#1813/#11", origin: "bot" }],
    }])
    nativeStore.actions.applyBotRuntimeUpdate([], ["bot_1"])
    nativeStore.actions.applyBotRuntimeUpdate([baseBot])
    expect(nativeStore.get().botRuntimeById.get("bot_1")?.clones[0]?.dmChannelId).toBeUndefined()
  })
})

describe("current scoped denial facts",()=>{
  it("keeps a classified denial through same-generation cleanup and replaces it only with a current classified cause",()=>{
    activate()
    nativeStore.actions.revokeChannelAccess(null,"dm-a","blocked")
    const generation=nativeStore.get().channelAccessScopes.get("dm-a")!.generation
    nativeStore.actions.revokeChannelAccess(null,"dm-a")
    expect(nativeStore.get().channelAccessScopes.get("dm-a")).toMatchObject({generation,revoked:true,denialCode:"blocked"})
    expect(nativeStore.get().channelAccessScopes.has("dm-b")).toBe(false)
    nativeStore.actions.revokeChannelAccess(null,"dm-a","not_found")
    expect(nativeStore.get().channelAccessScopes.get("dm-a")).toMatchObject({generation,denialCode:"not_found"})
  })
  it("clears the reason on a new membership generation, authoritative grant and account retirement",()=>{
    activate()
    nativeStore.actions.revokeChannelAccess(null,"dm-a","blocked")
    const generation=nativeStore.actions.beginChannelMembershipChange(null,"dm-a")
    expect(nativeStore.get().channelAccessScopes.get("dm-a")).toMatchObject({generation,revoked:false})
    expect(nativeStore.get().channelAccessScopes.get("dm-a")).not.toHaveProperty("denialCode")
    nativeStore.actions.revokeChannelAccess(null,"dm-a","blocked")
    nativeStore.actions.rememberChannelAccess(null,"dm-a")
    expect(nativeStore.get().channelAccessScopes.get("dm-a")).not.toHaveProperty("denialCode")
    nativeStore.actions.revokeChannelAccess(null,"dm-a","blocked")
    nativeStore.actions.activateProfileAccount("next-viewer")
    expect(nativeStore.get().channelAccessScopes.size).toBe(0)
  })
  it("preserves only explicitly retained revocation and clears a granted parent cause",()=>{
    activate()
    nativeStore.actions.revokeChannelAccess("server","parent","not_allowed")
    nativeStore.actions.beginChannelMembershipChange("server","parent",{preserveRevocation:true})
    expect(nativeStore.get().channelAccessScopes.get("parent")).toMatchObject({revoked:true,denialCode:"not_allowed"})
    nativeStore.actions.rememberChannelAccess("server","child","parent")
    expect(nativeStore.get().channelAccessScopes.get("parent")).toMatchObject({revoked:false})
    expect(nativeStore.get().channelAccessScopes.get("parent")).not.toHaveProperty("denialCode")
  })
  it("consumes one-shot self-create grant echo within TTL, and expires on TTL, disconnect, or revocation",()=>{
    vi.useFakeTimers()
    try {
      activate()
      nativeStore.actions.observeChannelScope(null,"grp-1")
      nativeStore.actions.rememberChannelAccess(null,"grp-1",null,{expectGrantEcho:true})
      nativeStore.actions.rememberChannelAccess(null,"grp-1",null)
      expect(nativeStore.actions.beginChannelMembershipChange(null,"grp-1")).toBe(0)
      expect(nativeStore.get().channelAccessScopes.get("grp-1")).toMatchObject({generation:0,revoked:false})
      expect(nativeStore.actions.beginChannelMembershipChange(null,"grp-1")).toBe(1)

      nativeStore.actions.rememberChannelAccess(null,"grp-ttl",null,{expectGrantEcho:true})
      vi.advanceTimersByTime(30_001)
      expect(nativeStore.actions.beginChannelMembershipChange(null,"grp-ttl")).toBe(1)

      nativeStore.actions.markAccessConnected()
      nativeStore.actions.rememberChannelAccess(null,"grp-plain",null)
      nativeStore.actions.rememberChannelAccess(null,"grp-disc",null,{expectGrantEcho:true})
      nativeStore.actions.markAccessDisconnected()
      expect(nativeStore.get().channelAccessScopes.get("grp-plain")).toMatchObject({generation:0,revoked:false})
      expect(nativeStore.actions.beginChannelMembershipChange(null,"grp-disc")).toBe(1)

      nativeStore.actions.rememberChannelAccess(null,"grp-2",null,{expectGrantEcho:true})
      nativeStore.actions.revokeChannelAccess(null,"grp-2")
      expect(nativeStore.get().channelAccessScopes.get("grp-2")).toMatchObject({generation:1,revoked:true})
      expect(nativeStore.actions.beginChannelMembershipChange(null,"grp-2")).toBe(2)
      expect(nativeStore.get().channelAccessScopes.get("grp-2")).toMatchObject({generation:2,revoked:false})
    } finally {
      vi.useRealTimers()
    }
  })
})
