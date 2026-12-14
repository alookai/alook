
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

  it("skips setBotClones map clones and subscriber notifications on identical snapshots or redundant empty clears", () => {
    let notifications = 0
    const unsub = nativeStore.subscribe(() => {
      notifications += 1
    })
    try {
      // Redundant empty clear when absent is a zero-work no-op
      const initialMap = nativeStore.get().botClonesById
      nativeStore.actions.setBotClones("bot_1", [])
      expect(notifications).toBe(0)
      expect(nativeStore.get().botClonesById).toBe(initialMap)

      // Initial non-empty set updates map and notifies once
      const firstSnapshot = [{
        id: "c_0123456789abcdef",
        purpose: "Audit perf",
        status: "working" as const,
        createdAt: "2026-12-13T10:00:00.000Z",
        workingSince: "2026-12-13T10:01:00.000Z",
        model: "gpt-5.4",
      }]
      nativeStore.actions.setBotClones("bot_1", firstSnapshot)
      expect(notifications).toBe(1)
      const afterFirstMap = nativeStore.get().botClonesById

      // Identical heartbeat reassert with fresh array/object instances is a zero-work no-op
      nativeStore.actions.setBotClones("bot_1", [{
        id: "c_0123456789abcdef",
        purpose: "Audit perf",
        status: "working",
        createdAt: "2026-12-13T10:00:00.000Z",
        workingSince: "2026-12-13T10:01:00.000Z",
        model: "gpt-5.4",
      }])
      expect(notifications).toBe(1)
      expect(nativeStore.get().botClonesById).toBe(afterFirstMap)

      // Mutated field notifies once
      nativeStore.actions.setBotClones("bot_1", [{
        id: "c_0123456789abcdef",
        purpose: "Audit perf",
        status: "idle",
        createdAt: "2026-12-13T10:00:00.000Z",
        workingSince: null,
        model: "gpt-5.4",
      }])
      expect(notifications).toBe(2)

      // Clearing notifies once; repeated empty clear is a no-op
      nativeStore.actions.setBotClones("bot_1", [])
      expect(notifications).toBe(3)
      const afterClearMap = nativeStore.get().botClonesById
      nativeStore.actions.setBotClones("bot_1", [])
      expect(notifications).toBe(3)
      expect(nativeStore.get().botClonesById).toBe(afterClearMap)
    } finally {
      unsub.unsubscribe()
    }
  })

  it("clears stale botClonesById on markAccessDisconnected while preserving empty map reference as a no-op", () => {
    nativeStore.actions.markAccessConnected()
    const emptyBefore = nativeStore.get().botClonesById
    expect(emptyBefore.size).toBe(0)

    // When botClonesById is already empty, disconnect preserves its reference (no wasted Map allocation)
    nativeStore.actions.markAccessDisconnected()
    expect(nativeStore.get().accessConnected).toBe(false)
    expect(nativeStore.get().botClonesById).toBe(emptyBefore)

    // Repeated disconnect when already disconnected and empty is a strict no-op
    let notifications = 0
    const unsub = nativeStore.subscribe(() => {
      notifications += 1
    })
    try {
      nativeStore.actions.markAccessDisconnected()
      expect(notifications).toBe(0)
      expect(nativeStore.get().botClonesById).toBe(emptyBefore)
    } finally {
      unsub.unsubscribe()
    }

    // Populated clones are cleared on disconnect so stale Working · N never survives a transport gap
    nativeStore.actions.markAccessConnected()
    nativeStore.actions.setBotClones("bot_1", [{
      id: "c_0123456789abcdef",
      purpose: "Stale across disconnect",
      status: "working",
      createdAt: "2026-12-13T10:00:00.000Z",
    }])
    expect(nativeStore.get().botClonesById.size).toBe(1)

    nativeStore.actions.markAccessDisconnected()
    expect(nativeStore.get().accessConnected).toBe(false)
    expect(nativeStore.get().botClonesById.size).toBe(0)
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
})
