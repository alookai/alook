
import { createCommunityWsStore } from "./ws"
import { CHANNEL_TITLE_MAX, EMPTY_WS_STORE } from "./ws-store"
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

  it(
    "dedupes bot runtime snapshot/update and preserves botRuntimeById across disconnect until reconnect snapshot",
    () => {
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
      expect(nativeStore.get().botRuntimeHydrated).toBe(false)

      // Initial atomic snapshot commits bots + hydrated in one notification
      nativeStore.actions.applyBotRuntimeSnapshot(
        [{ botId: "bot_1", machineId: "m_1", online: true, state: "working", clones: [cloneA] }],
      )
      expect(notifications).toBe(1)
      expect(nativeStore.get().botRuntimeHydrated).toBe(true)
      const afterSnapshotBots = nativeStore.get().botRuntimeById

      // Identical snapshot resend is a zero-work no-op
      nativeStore.actions.applyBotRuntimeSnapshot(
        [{ botId: "bot_1", machineId: "m_1", online: true, state: "working", clones: [{ ...cloneA }] }],
      )
      expect(notifications).toBe(1)
      expect(nativeStore.get().botRuntimeById).toBe(afterSnapshotBots)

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

      // Transient WS disconnect preserves botRuntimeById and botRuntimeHydrated
      nativeStore.actions.markAccessConnected()
      notifications = 0
      nativeStore.actions.markAccessDisconnected()
      expect(nativeStore.get().accessConnected).toBe(false)
      expect(nativeStore.get().botRuntimeById.size).toBe(1)
      expect(nativeStore.get().botRuntimeHydrated).toBe(true)
      expect(notifications).toBe(1)

      // Repeated disconnect while already disconnected is a strict no-op
      nativeStore.actions.markAccessDisconnected()
      expect(notifications).toBe(1)

      // Reconnect atomic snapshot replaces old entries cleanly
      nativeStore.actions.applyBotRuntimeSnapshot([])
      expect(nativeStore.get().botRuntimeById.size).toBe(0)
      expect(nativeStore.get().botRuntimeHydrated).toBe(true)
    } finally {
      unsub.unsubscribe()
    }
  })

  it("tracks botContextUsageById snapshots, incremental merges, runtime snapshot clears, and uniform disconnect preservation", () => {
    let notifications = 0
    const unsub = nativeStore.subscribe(() => {
      notifications += 1
    })
    try {
      // Snapshot replaces map cleanly and ignores null entries
      nativeStore.actions.applyBotContextUsage(
        [
          { botId: "bot_1", contextUsage: { used: 42_000, limit: 272_000 } },
          { botId: "bot_2", contextUsage: { used: 64_200 } },
          { botId: "bot_empty", contextUsage: null },
        ],
        true,
      )
      expect(notifications).toBe(1)
      const afterSnapshot = nativeStore.get().botContextUsageById
      expect(afterSnapshot.size).toBe(2)
      expect(afterSnapshot.get("bot_1")).toEqual({ used: 42_000, limit: 272_000 })
      expect(afterSnapshot.get("bot_2")).toEqual({ used: 64_200 })

      // Identical snapshot resend is a zero-notification no-op (same map ref)
      nativeStore.actions.applyBotContextUsage(
        [
          { botId: "bot_1", contextUsage: { used: 42_000, limit: 272_000 } },
          { botId: "bot_2", contextUsage: { used: 64_200, limit: null } },
        ],
        true,
      )
      expect(notifications).toBe(1)
      expect(nativeStore.get().botContextUsageById).toBe(afterSnapshot)

      // Snapshot with different values replaces map
      nativeStore.actions.applyBotContextUsage(
        [
          { botId: "bot_1", contextUsage: { used: 128_000, limit: 272_000 } },
          { botId: "bot_2", contextUsage: { used: 64_200 } },
        ],
        true,
      )
      expect(notifications).toBe(2)
      expect(nativeStore.get().botContextUsageById.get("bot_1")).toEqual({ used: 128_000, limit: 272_000 })

      // Incremental merge updates existing, deletes on null, ignores no-ops
      nativeStore.actions.applyBotContextUsage([
        { botId: "bot_1", contextUsage: { used: 128_000, limit: 272_000 } },
        { botId: "bot_absent", contextUsage: null },
      ])
      expect(notifications).toBe(2)

      nativeStore.actions.applyBotContextUsage([
        { botId: "bot_1", contextUsage: { used: 192_000, limit: 200_000 } },
        { botId: "bot_2", contextUsage: null },
      ])
      expect(notifications).toBe(3)
      expect(nativeStore.get().botContextUsageById.get("bot_1")).toEqual({ used: 192_000, limit: 200_000 })
      expect(nativeStore.get().botContextUsageById.has("bot_2")).toBe(false)

      // Runtime update removes context for removed or offline bots
      nativeStore.actions.applyBotContextUsage([
        { botId: "bot_3", contextUsage: { used: 50_000, limit: 200_000 } },
      ])
      expect(notifications).toBe(4)
      nativeStore.actions.applyBotRuntimeUpdate(
        [{ botId: "bot_3", machineId: "m_1", online: false, state: "offline", clones: [] }],
        ["bot_1"],
      )
      expect(notifications).toBe(5)
      expect(nativeStore.get().botContextUsageById.size).toBe(0)

      // BOT_RUNTIME_SNAPSHOT preserves still-online bots' context (zero flicker) while pruning offline/removed bots
      nativeStore.actions.applyBotContextUsage([
        { botId: "bot_1", contextUsage: { used: 80_000, limit: 200_000 } },
        { botId: "bot_2", contextUsage: { used: 40_000, limit: 200_000 } },
        { botId: "bot_3", contextUsage: { used: 20_000, limit: 200_000 } },
      ])
      expect(nativeStore.get().botContextUsageById.size).toBe(3)
      nativeStore.actions.applyBotRuntimeSnapshot([
        { botId: "bot_1", machineId: "m_1", online: true, state: "idle", clones: [] },
        { botId: "bot_2", machineId: "m_1", online: false, state: "offline", clones: [] },
      ])
      expect(nativeStore.get().botContextUsageById.size).toBe(1)
      expect(nativeStore.get().botContextUsageById.get("bot_1")).toEqual({ used: 80_000, limit: 200_000 })
      const preservedRef = nativeStore.get().botContextUsageById

      // Repeating same online runtime snapshot keeps context map ref intact (no-op)
      const beforeNoop = notifications
      nativeStore.actions.applyBotRuntimeSnapshot([
        { botId: "bot_1", machineId: "m_1", online: true, state: "idle", clones: [] },
        { botId: "bot_2", machineId: "m_1", online: false, state: "offline", clones: [] },
      ])
      expect(notifications).toBe(beforeNoop)
      expect(nativeStore.get().botContextUsageById).toBe(preservedRef)

      // Empty runtime snapshot prunes remaining bots
      nativeStore.actions.applyBotRuntimeSnapshot([])
      expect(nativeStore.get().botContextUsageById.size).toBe(0)

      // markAccessDisconnected preserves contextUsageById until reconnect snapshot replaces it
      nativeStore.actions.markAccessConnected()
      nativeStore.actions.applyBotContextUsage([
        { botId: "bot_1", contextUsage: { used: 90_000, limit: 200_000 } },
      ])
      const beforeDisconnect = notifications
      nativeStore.actions.markAccessDisconnected()
      expect(nativeStore.get().botContextUsageById.get("bot_1")).toEqual({ used: 90_000, limit: 200_000 })
      expect(notifications).toBe(beforeDisconnect + 1)
      nativeStore.actions.markAccessDisconnected()
      expect(notifications).toBe(beforeDisconnect + 1)
      nativeStore.actions.applyBotContextUsage([], true)
      expect(nativeStore.get().botContextUsageById.size).toBe(0)

      // forgetPresence removes target bot without cloning botContextUsageById for unrelated users
      nativeStore.actions.applyBotContextUsage([
        { botId: "bot_1", contextUsage: { used: 10_000, limit: 100_000 } },
      ])
      const beforeUnrelatedForget = nativeStore.get().botContextUsageById
      nativeStore.actions.setBotActivity("other_bot", "⚡", "Working")
      nativeStore.actions.forgetPresence("other_bot")
      expect(nativeStore.get().botContextUsageById).toBe(beforeUnrelatedForget)
      nativeStore.actions.forgetPresence("bot_1")
      expect(nativeStore.get().botContextUsageById.has("bot_1")).toBe(false)

      // activateProfileAccount and reset clear botContextUsageById
      nativeStore.actions.applyBotContextUsage([
        { botId: "bot_1", contextUsage: { used: 12_000, limit: 100_000 } },
      ])
      nativeStore.actions.activateProfileAccount("viewer-next")
      expect(nativeStore.get().botContextUsageById.size).toBe(0)

      nativeStore.actions.applyBotContextUsage([
        { botId: "bot_1", contextUsage: { used: 12_000, limit: 100_000 } },
      ])
      nativeStore.actions.reset()
      expect(nativeStore.get().botContextUsageById.size).toBe(0)
    } finally {
      unsub.unsubscribe()
    }
  })

  it("tracks bounded channelTitleById and resets on empty clear, delete, account switch, and logout", () => {
    activate()
    nativeStore.actions.setChannelTitle("ch_side_1", "  Fix auth bug  ")
    expect(nativeStore.get().channelTitleById.get("ch_side_1")).toBe("Fix auth bug")

    const sameRef = nativeStore.get().channelTitleById
    nativeStore.actions.setChannelTitle("ch_side_1", "Fix auth bug")
    expect(nativeStore.get().channelTitleById).toBe(sameRef)

    nativeStore.actions.setChannelTitle("ch_side_1", "   ")
    expect(nativeStore.get().channelTitleById.has("ch_side_1")).toBe(false)

    nativeStore.actions.setChannelTitle("ch_side_1", "Title 1")
    nativeStore.actions.setChannelTitle("ch_side_2", "Title 2")
    nativeStore.actions.deleteChannelTitles(["ch_side_1"])
    expect(nativeStore.get().channelTitleById.has("ch_side_1")).toBe(false)
    expect(nativeStore.get().channelTitleById.get("ch_side_2")).toBe("Title 2")

    // Enforces CHANNEL_TITLE_MAX cap by evicting oldest entries.
    for (let i = 0; i <= CHANNEL_TITLE_MAX + 5; i += 1) {
      nativeStore.actions.setChannelTitle(`ch_cap_${i}`, `Title ${i}`)
    }
    expect(nativeStore.get().channelTitleById.size).toBe(CHANNEL_TITLE_MAX)
    expect(nativeStore.get().channelTitleById.has("ch_side_2")).toBe(false)
    expect(nativeStore.get().channelTitleById.get(`ch_cap_${CHANNEL_TITLE_MAX + 5}`)).toBe(
      `Title ${CHANNEL_TITLE_MAX + 5}`,
    )

    // Resets on account switch and logout.
    nativeStore.actions.activateProfileAccount("viewer-switch")
    expect(nativeStore.get().channelTitleById.size).toBe(0)

    nativeStore.actions.setChannelTitle("ch_after_switch", "Fresh")
    expect(nativeStore.get().channelTitleById.get("ch_after_switch")).toBe("Fresh")
    nativeStore.actions.reset()
    expect(nativeStore.get().channelTitleById.size).toBe(0)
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

  it("batches server and channel access grants into a single store update and short-circuits no-op repeats", () => {
    activate()
    nativeStore.actions.revokeServerAccess("srv-1")
    nativeStore.actions.revokeChannelAccess("srv-1", "parent-1")
    nativeStore.actions.rememberChannelAccess(null, "grp-keep", null, { expectGrantEcho: true })
    let notifications = 0
    const sub = nativeStore.subscribe(() => {
      notifications += 1
    })
    try {
      const channels = [
        { serverId: "srv-1", channelId: "child-1", parentChannelId: "parent-1" },
        { serverId: "srv-2", channelId: "ch-2" },
        { serverId: null, channelId: "grp-keep", parentChannelId: null },
      ]
      nativeStore.actions.grantResourcesAccess(["srv-1", "srv-2"], channels)
      expect(notifications).toBe(1)
      expect(nativeStore.get().revokedServerIds.has("srv-1")).toBe(false)
      expect(nativeStore.get().channelAccessScopes.get("parent-1")).toMatchObject({ revoked: false })
      expect(nativeStore.get().channelAccessScopes.get("child-1")).toMatchObject({
        serverId: "srv-1",
        parentChannelId: "parent-1",
        revoked: false,
      })
      expect(nativeStore.get().channelAccessScopes.get("grp-keep")?.pendingSelfCreateGrantUntil).toBeTypeOf("number")

      nativeStore.actions.grantResourcesAccess(["srv-1", "srv-2"], channels)
      nativeStore.actions.grantServerAccess("srv-2")
      nativeStore.actions.rememberChannelAccess("srv-2", "ch-2")
      expect(notifications).toBe(1)

      vi.useFakeTimers()
      vi.advanceTimersByTime(60_000)
      nativeStore.actions.grantResourcesAccess([], [{ serverId: null, channelId: "grp-keep", parentChannelId: null }])
      expect(nativeStore.get().channelAccessScopes.get("grp-keep")?.pendingSelfCreateGrantUntil).toBeUndefined()
      expect(notifications).toBe(2)
    } finally {
      vi.useRealTimers()
      sub.unsubscribe()
    }
  })

  it("enforces atomic offline/idle clears in ws-store transitions and keeps EMPTY_WS_STORE immutable", () => {
    activate("viewer-atomic")
    expect(Object.isFrozen(EMPTY_WS_STORE)).toBe(true)
    expect(Object.isFrozen(EMPTY_WS_STORE.state)).toBe(true)
    expect(EMPTY_WS_STORE.get()).toBe(EMPTY_WS_STORE.state)
    expect("setState" in EMPTY_WS_STORE).toBe(false)
    expect(EMPTY_WS_STORE.get().botRuntimeHydrated).toBe(false)
    expect(EMPTY_WS_STORE.get().botRuntimeById.size).toBe(0)
    expect(() => EMPTY_WS_STORE.subscribe().unsubscribe()).not.toThrow()

    nativeStore.actions.setPresence("bot_active", "online")
    nativeStore.actions.setBotActivity("bot_active", "⚡", "Working")
    nativeStore.actions.setPresence("bot_clone_busy", "online")
    nativeStore.actions.setBotActivity("bot_clone_busy", "⚡", "Working")
    nativeStore.actions.setPresence("bot_drop", "online")
    nativeStore.actions.setBotActivity("bot_drop", "🛠️", "Cooking")
    nativeStore.actions.applyBotRuntimeSnapshot([
      { botId: "bot_active", machineId: "m_1", online: true, state: "working", clones: [] },
      { botId: "bot_drop", machineId: "m_1", online: true, state: "working", clones: [] },
    ])

    let notifications = 0
    const sub = nativeStore.subscribe(() => {
      notifications += 1
    })
    try {
      // Snapshot atomically marks bot_active idle (activity -> null), keeps bot_clone_busy activity,
      // and tombstones dropped bot_drop offline + activity null in ONE notification.
      const dropped = nativeStore.actions.applyBotRuntimeSnapshot([
        { botId: "bot_active", machineId: "m_1", online: true, state: "idle", clones: [] },
        {
          botId: "bot_clone_busy",
          machineId: "m_1",
          online: true,
          state: "idle",
          clones: [{ id: "c_1", purpose: "Task", status: "working", createdAt: "2026-12-28T00:00:00.000Z" }],
        },
      ])
      expect(dropped).toEqual(["bot_drop"])
      expect(notifications).toBe(1)
      expect(nativeStore.get().botActivityById.get("bot_active")).toBeNull()
      expect(nativeStore.get().botActivityById.get("bot_clone_busy")).toEqual({
        statusEmoji: "⚡",
        statusText: "Working",
      })
      expect(nativeStore.get().presenceByUserId.get("bot_drop")).toBe("offline")
      expect(nativeStore.get().botActivityById.get("bot_drop")).toBeNull()

      // Identical snapshot resend is a zero-notification no-op even with active viewer,
      // yet advances revisions so older in-flight seeds cannot resurrect stale activity.
      const staleIdleSeed = nativeStore.actions.beginPresenceSnapshot()
      nativeStore.actions.applyBotRuntimeSnapshot([
        { botId: "bot_active", machineId: "m_1", online: true, state: "idle", clones: [] },
        {
          botId: "bot_clone_busy",
          machineId: "m_1",
          online: true,
          state: "idle",
          clones: [{ id: "c_1", purpose: "Task", status: "working", createdAt: "2026-12-28T00:00:00.000Z" }],
        },
      ])
      expect(notifications).toBe(1)
      nativeStore.actions.seedBotActivity(staleIdleSeed, [
        { userId: "bot_active", statusEmoji: "⚡", statusText: "Working" },
      ])
      expect(nativeStore.get().botActivityById.get("bot_active")).toBeNull()
      expect(notifications).toBe(1)

      // setPresence offline atomically clears tracked active botActivityById synchronously without adding humans.
      nativeStore.actions.setPresence("bot_clone_busy", "offline")
      expect(notifications).toBe(2)
      expect(nativeStore.get().presenceByUserId.get("bot_clone_busy")).toBe("offline")
      expect(nativeStore.get().botActivityById.get("bot_clone_busy")).toBeNull()

      // Offline repeat when prev === null advances activity revision with zero notifications
      // so an older in-flight seedBotActivity cannot resurrect a ghost Working status.
      const staleOfflineSeed = nativeStore.actions.beginPresenceSnapshot()
      nativeStore.actions.setPresence("bot_clone_busy", "offline")
      expect(notifications).toBe(2)
      nativeStore.actions.seedBotActivity(staleOfflineSeed, [
        { userId: "bot_clone_busy", statusEmoji: "⚡", statusText: "Working" },
      ])
      expect(nativeStore.get().botActivityById.get("bot_clone_busy")).toBeNull()
      expect(notifications).toBe(2)

      // Runtime removal advances livePresenceRevisions even when bot is already offline
      // so an older in-flight presence seed cannot resurrect a removed bot's online presence.
      const staleRemovedSeed = nativeStore.actions.beginPresenceSnapshot()
      nativeStore.actions.applyBotRuntimeUpdate([], ["bot_drop"])
      expect(notifications).toBe(2)
      nativeStore.actions.seedPresence(staleRemovedSeed, [["bot_drop", "online"]])
      nativeStore.actions.seedBotActivity(staleRemovedSeed, [
        { userId: "bot_drop", statusEmoji: "⚡", statusText: "Working" },
      ])
      expect(nativeStore.get().presenceByUserId.get("bot_drop")).toBe("offline")
      expect(nativeStore.get().botActivityById.get("bot_drop")).toBeNull()
      expect(notifications).toBe(2)

      nativeStore.actions.setPresence("human_1", "offline")
      expect(nativeStore.get().botActivityById.has("human_1")).toBe(false)

      // R4-P1-1 & R4-P1-3: Cold-cache offline (user not in botActivityById yet) advances liveBotActivityRevisions;
      // when an older in-flight seedBotActivity is rejected, it writes a null sentinel so collections.profiles
      // cannot resurrect ghost Working after idle reconnect (while existing live Working is preserved).
      const coldSeed = nativeStore.actions.beginPresenceSnapshot()
      nativeStore.actions.setPresence("bot_cold_offline", "offline")
      nativeStore.actions.setPresence("bot_cold_offline", "online")
      nativeStore.actions.seedBotActivity(coldSeed, [
        { userId: "bot_cold_offline", statusEmoji: "⚡", statusText: "Working" },
      ])
      expect(nativeStore.get().botActivityById.get("bot_cold_offline")).toBeNull()

      const liveSeed = nativeStore.actions.beginPresenceSnapshot()
      nativeStore.actions.setBotActivity("bot_live_keep", "🚀", "Building")
      nativeStore.actions.seedBotActivity(liveSeed, [
        { userId: "bot_live_keep", statusEmoji: "⚡", statusText: "Working" },
      ])
      expect(nativeStore.get().botActivityById.get("bot_live_keep")).toEqual({
        statusEmoji: "🚀",
        statusText: "Building",
      })

      // Empty deleteChannelTitles is a strict no-op.
      const beforeDelete = notifications
      nativeStore.actions.deleteChannelTitles([])
      expect(notifications).toBe(beforeDelete)
    } finally {
      sub.unsubscribe()
    }
  })
})
