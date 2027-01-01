import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  toastAdd: vi.fn(),
  toastUpdate: vi.fn(),
  clearHttp: vi.fn(async () => ({ clearedBefore: 0 })),
  resolveRef: vi.fn(async () => ({ target: null })),
}))

vi.mock("@/components/ui/toast", () => ({
  messageNotification: {
    add: mocks.toastAdd,
    update: mocks.toastUpdate,
  },
}))

vi.mock("@/lib/alook-sdk", () => ({
  webInternalTransport: {
    clearOwnerSecurityBlocks: mocks.clearHttp,
  },
  webSdk: {
    channels: {
      resolveRef: mocks.resolveRef,
    },
  },
}))

import {
  OWNER_SECURITY_BLOCK_EVENT,
  OWNER_SECURITY_BLOCK_MAX_ITEMS,
  OWNER_SECURITY_BLOCK_TTL_MS,
  OWNER_SECURITY_BLOCKS_CLEARED_EVENT,
  OWNER_SECURITY_BLOCKS_SNAPSHOT_EVENT,
  buildOwnerSecurityBlockIndex,
  clearOwnerSecurityBlocks,
  dispatchIncomingOwnerSecurityBlockFrame,
  findOwnerSecurityBlockForMessage,
  mergeOwnerSecurityBlocks,
  normalizeSecurityBlockChannelRef,
  ownerSecurityBlocksStore,
  pruneOwnerSecurityBlocks,
  refreshOwnerSecurityBlocksFromDesktopBridge,
  registerDesktopSecurityBlocksBridge,
  registerOwnerSecurityBlockToastHandler,
  resetOwnerSecurityBlocks,
  syncOwnerSecurityBlocksAccount,
  upsertOwnerSecurityBlock,
  type OwnerSecurityBlockCategory,
  type OwnerSecurityBlockEvent,
} from "./security-blocks"

const BASE_TIME = Date.parse("2027-01-01T14:30:00.000Z")

function makeEvent(
  overrides: Partial<OwnerSecurityBlockEvent> = {},
): OwnerSecurityBlockEvent {
  return {
    eventId: "ev-1",
    occurredAt: BASE_TIME,
    machineId: "cm_macbook_1",
    machineLabel: "MacBook Pro",
    category: "message",
    hint: "unexpected",
    count: 1,
    referenceId: "blk_7f2a01",
    targetLabel: "Chat message · #release-ops",
    channelRef: "/Acme#1024/release-ops",
    messageSeq: 42,
    ...overrides,
  }
}

describe("owner security blocks ring buffer, WS dispatch, and isolation", () => {
  beforeEach(() => {
    resetOwnerSecurityBlocks()
    mocks.toastAdd.mockClear()
    mocks.toastUpdate.mockClear()
    mocks.clearHttp.mockReset()
    mocks.clearHttp.mockResolvedValue({ clearedBefore: BASE_TIME + 5_000 })
    mocks.resolveRef.mockClear()
  })

  afterEach(() => {
    resetOwnerSecurityBlocks()
  })

  it("enforces 50-item ring cap, 7-day TTL, newest-first sort, and eventId merge", () => {
    const expired = makeEvent({
      eventId: "ev-expired",
      occurredAt: BASE_TIME - OWNER_SECURITY_BLOCK_TTL_MS - 1_000,
    })
    const batch = Array.from({ length: 60 }, (_, idx) =>
      makeEvent({
        eventId: `ev-${idx}`,
        occurredAt: BASE_TIME - idx * 1_000,
        messageSeq: idx + 1,
      }),
    )

    const merged = mergeOwnerSecurityBlocks([], [expired, ...batch], BASE_TIME)
    expect(merged).toHaveLength(OWNER_SECURITY_BLOCK_MAX_ITEMS)
    expect(merged[0]?.eventId).toBe("ev-0")
    expect(merged.at(-1)?.eventId).toBe("ev-49")
    expect(merged.some((item) => item.eventId === "ev-expired")).toBe(false)

    const deduped = upsertOwnerSecurityBlock(
      merged,
      makeEvent({
        eventId: "ev-0",
        count: 3,
        occurredAt: BASE_TIME + 5_000,
        channelRef: "/Acme#1024/release-ops",
        messageSeq: 1,
      }),
      BASE_TIME + 5_000,
    )
    expect(deduped).toHaveLength(OWNER_SECURITY_BLOCK_MAX_ITEMS)
    expect(deduped[0]?.count).toBe(3)
    expect(deduped[0]?.occurredAt).toBe(BASE_TIME + 5_000)

    const pruned = pruneOwnerSecurityBlocks(
      deduped,
      BASE_TIME + OWNER_SECURITY_BLOCK_TTL_MS + 10_000,
    )
    expect(pruned).toHaveLength(0)
  })

  it("preserves all 6 exact categories through WS snapshot dispatch without falling back", () => {
    const categories: OwnerSecurityBlockCategory[] = [
      "message",
      "bot_settings",
      "schedule",
      "trigger",
      "remote_machine",
      "security_sync",
    ]
    const items = categories.map((category, idx) =>
      makeEvent({
        eventId: `ev-cat-${category}`,
        category,
        occurredAt: BASE_TIME - idx * 1_000,
      }),
    )

    expect(
      dispatchIncomingOwnerSecurityBlockFrame(
        { type: OWNER_SECURITY_BLOCKS_SNAPSHOT_EVENT, items, clearedBefore: 0 },
        BASE_TIME,
      ),
    ).toBe(true)

    expect(ownerSecurityBlocksStore.state.items.map((item) => item.category)).toEqual(categories)
  })

  it("indexes and finds messages in O(1) by normalized (channelRef, messageSeq)", () => {
    expect(normalizeSecurityBlockChannelRef("/Acme#1024/Release-Ops#42")).toBe(
      "/acme#1024/release-ops",
    )
    expect(normalizeSecurityBlockChannelRef("/Acme#1024/release-ops/#12")).toBe(
      "/acme#1024/release-ops/#12",
    )

    const items = mergeOwnerSecurityBlocks(
      [],
      [
        makeEvent({ eventId: "ev-ch", channelRef: "/Acme#1024/Release-Ops", messageSeq: 42 }),
        makeEvent({ eventId: "ev-th", channelRef: "/Acme#1024/release-ops/#12", messageSeq: 7 }),
      ],
      BASE_TIME,
    )
    const index = buildOwnerSecurityBlockIndex(items)

    expect(findOwnerSecurityBlockForMessage(index, ["/acme#1024/release-ops"], 42)?.eventId).toBe(
      "ev-ch",
    )
    expect(
      findOwnerSecurityBlockForMessage(index, ["/acme#1024/release-ops/#12"], 7)?.eventId,
    ).toBe("ev-th")
    expect(findOwnerSecurityBlockForMessage(index, ["/acme#1024/release-ops"], 999)).toBeUndefined()
  })

  it("handles the 3 exact WS events, enforces monotonic clearedBefore, and aggregates 10s toasts", () => {
    const toastHits: string[] = []
    const unregToast = registerOwnerSecurityBlockToastHandler((item) => {
      toastHits.push(item.eventId)
    })

    expect(
      dispatchIncomingOwnerSecurityBlockFrame({ type: "community:message.create" }, BASE_TIME),
    ).toBe(false)

    // Snapshot populates store without triggering a toast storm.
    expect(
      dispatchIncomingOwnerSecurityBlockFrame(
        {
          type: OWNER_SECURITY_BLOCKS_SNAPSHOT_EVENT,
          items: [makeEvent({ eventId: "ev-snap-1", occurredAt: BASE_TIME - 60_000 })],
          clearedBefore: BASE_TIME - 120_000,
        },
        BASE_TIME,
      ),
    ).toBe(true)
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(1)
    expect(mocks.toastAdd).not.toHaveBeenCalled()

    // First live event opens toast; duplicate eventId does not double-toast.
    expect(
      dispatchIncomingOwnerSecurityBlockFrame(
        {
          type: OWNER_SECURITY_BLOCK_EVENT,
          item: makeEvent({ eventId: "ev-live-1", occurredAt: BASE_TIME }),
        },
        BASE_TIME,
      ),
    ).toBe(true)
    expect(mocks.toastAdd).toHaveBeenCalledTimes(1)
    expect(mocks.toastUpdate).not.toHaveBeenCalled()

    dispatchIncomingOwnerSecurityBlockFrame(
      {
        type: OWNER_SECURITY_BLOCK_EVENT,
        item: makeEvent({ eventId: "ev-live-1", count: 2, occurredAt: BASE_TIME + 1_000 }),
      },
      BASE_TIME + 1_000,
    )
    expect(mocks.toastAdd).toHaveBeenCalledTimes(1)
    expect(mocks.toastUpdate).not.toHaveBeenCalled()

    // Distinct event within 10s aggregates into the same toast.
    dispatchIncomingOwnerSecurityBlockFrame(
      {
        type: OWNER_SECURITY_BLOCK_EVENT,
        item: makeEvent({
          eventId: "ev-live-2",
          category: "trigger",
          occurredAt: BASE_TIME + 3_000,
        }),
      },
      BASE_TIME + 3_000,
    )
    expect(mocks.toastUpdate).toHaveBeenCalledTimes(1)
    const updatePayload = mocks.toastUpdate.mock.calls[0]?.[1] as {
      title: string
      actionProps: { children: string; onClick: () => void }
    }
    expect(updatePayload.title).toContain("2")
    expect(updatePayload.actionProps.children).toBe("View log")
    updatePayload.actionProps.onClick()
    expect(toastHits).toEqual(["ev-live-2"])

    // Cleared WS event advances clearedBefore and prevents stale snapshot/event resurrection.
    expect(
      dispatchIncomingOwnerSecurityBlockFrame(
        { type: OWNER_SECURITY_BLOCKS_CLEARED_EVENT, clearedBefore: BASE_TIME + 4_000 },
        BASE_TIME + 4_000,
      ),
    ).toBe(true)
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(0)
    expect(ownerSecurityBlocksStore.state.clearedBefore).toBe(BASE_TIME + 4_000)

    dispatchIncomingOwnerSecurityBlockFrame(
      {
        type: OWNER_SECURITY_BLOCKS_SNAPSHOT_EVENT,
        items: [makeEvent({ eventId: "ev-stale", occurredAt: BASE_TIME + 2_000 })],
        clearedBefore: 0,
      },
      BASE_TIME + 5_000,
    )
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(0)

    dispatchIncomingOwnerSecurityBlockFrame(
      {
        type: OWNER_SECURITY_BLOCK_EVENT,
        item: makeEvent({ eventId: "ev-stale-live", occurredAt: BASE_TIME + 3_000 }),
      },
      BASE_TIME + 5_000,
    )
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(0)

    unregToast()
  })

  it("resets completely on account switch and syncs desktop local-bridge + web clear", async () => {
    const clearBridge = vi.fn(async () => ({ clearedBefore: BASE_TIME + 6_000 }))
    const unregBridge = registerDesktopSecurityBlocksBridge({
      fetchBlocks: async () => ({
        items: [makeEvent({ eventId: "ev-local-1", occurredAt: BASE_TIME })],
        clearedBefore: 0,
      }),
      clearBlocks: clearBridge,
    })

    syncOwnerSecurityBlocksAccount("user-1")
    await refreshOwnerSecurityBlocksFromDesktopBridge(BASE_TIME)
    expect(ownerSecurityBlocksStore.state.items.map((item) => item.eventId)).toEqual(["ev-local-1"])

    syncOwnerSecurityBlocksAccount("user-2")
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(0)
    expect(ownerSecurityBlocksStore.state.clearedBefore).toBe(0)
    expect(ownerSecurityBlocksStore.state.index.byChannelRefSeq.size).toBe(0)

    await refreshOwnerSecurityBlocksFromDesktopBridge(BASE_TIME)
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(1)

    await clearOwnerSecurityBlocks(BASE_TIME + 1_000)
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(0)
    expect(ownerSecurityBlocksStore.state.clearedBefore).toBe(BASE_TIME + 6_000)
    expect(mocks.clearHttp).toHaveBeenCalledTimes(1)
    expect(clearBridge).toHaveBeenCalledTimes(1)

    unregBridge()
  })
})
