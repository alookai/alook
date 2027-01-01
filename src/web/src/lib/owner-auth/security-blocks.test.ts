import { beforeEach, describe, expect, it, vi } from "vitest"
import { encodeCommunityBrowserEvent } from "@alook/shared"
import {
  OWNER_SECURITY_BLOCK_RING_MAX_ITEMS,
  OWNER_SECURITY_BLOCK_TTL_MS,
  type OwnerSecurityBlockCategory,
} from "@alook/shared/owner-security-blocks"

const {
  toastAddMock,
  toastUpdateMock,
  clearBlocksHttpMock,
  resolveRefMock,
  resolveCanonicalSignSpecMock,
  navigateToChannelRefTargetMock,
  resolveChannelRefFromDbMock,
  isTauriMock,
  isDesktopMock,
  tauriInvokeMock,
} = vi.hoisted(() => ({
  toastAddMock: vi.fn(),
  toastUpdateMock: vi.fn(),
  clearBlocksHttpMock: vi.fn(
    async (): Promise<{ clearedBefore?: number; unsupported?: boolean }> => ({ clearedBefore: 0 }),
  ),
  resolveRefMock: vi.fn(async (): Promise<{ target?: unknown } | null> => null),
  resolveCanonicalSignSpecMock: vi.fn(),
  navigateToChannelRefTargetMock: vi.fn(() => true),
  resolveChannelRefFromDbMock: vi.fn((): { status: string; target?: unknown } => ({
    status: "missing",
  })),
  isTauriMock: vi.fn(() => false),
  isDesktopMock: vi.fn(() => false),
  tauriInvokeMock: vi.fn(),
}))

vi.mock("@alook/shared/mode", () => ({
  isTauri: isTauriMock,
  isDesktop: isDesktopMock,
  tauriInvoke: tauriInvokeMock,
}))

vi.mock("@/components/ui/toast", () => ({
  messageNotification: { add: toastAddMock, update: toastUpdateMock },
}))

vi.mock("@/lib/alook-sdk", () => ({
  webInternalTransport: { clearOwnerSecurityBlocks: clearBlocksHttpMock },
  webSdk: { channels: { resolveRef: resolveRefMock } },
}))

vi.mock("@/lib/community/messages/owner-message-sign-context", () => ({
  resolveCanonicalMessageSignSpec: resolveCanonicalSignSpecMock,
}))

vi.mock("@/lib/community/messages/channel-ref", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/community/messages/channel-ref")>()),
  navigateToChannelRefTarget: navigateToChannelRefTargetMock,
}))

vi.mock("@/lib/community/messages/channel-ref-pointers", () => ({
  resolveChannelRefFromCommunityDb: resolveChannelRefFromDbMock,
}))

import {
  dispatchIncomingOwnerSecurityBlockFrame as dispatchViaEgressStub,
  registerIncomingOwnerSecurityBlockDispatcher,
} from "./egress-stub"
import {
  clearOwnerSecurityBlocks,
  dispatchIncomingOwnerSecurityBlockFrame,
  findOwnerSecurityBlockForMessage,
  navigateToOwnerSecurityBlockTarget,
  normalizeSecurityBlockChannelRef,
  ownerSecurityBlocksStore,
  refreshOwnerSecurityBlocksFromDesktopBridge,
  registerOwnerSecurityBlockToastHandler,
  resetOwnerSecurityBlocks,
  resolveChannelSecurityBlockRefs,
  syncOwnerSecurityBlocksAccount,
  type OwnerSecurityBlockEvent,
} from "./security-blocks"

const NOW = Date.UTC(2026, 3, 18, 12, 0, 0)

function makeBlock(
  id: string,
  overrides: Partial<OwnerSecurityBlockEvent> = {},
): OwnerSecurityBlockEvent {
  const safeId = id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || "000001"
  return {
    eventId: id,
    occurredAt: NOW - 30_000,
    machineId: "cm_test_1",
    machineLabel: "MacBook Pro (Work)",
    category: "message",
    hint: "unexpected",
    count: 1,
    referenceId: `blk_${safeId.padEnd(6, "0")}`,
    targetLabel: "Chat message · #release-ops",
    channelRef: "/Acme#1024/release-ops",
    messageSeq: 42,
    ...overrides,
  }
}

describe("owner security blocks store & shared ring", () => {
  beforeEach(() => {
    resetOwnerSecurityBlocks()
    toastAddMock.mockReset()
    toastUpdateMock.mockReset()
    clearBlocksHttpMock.mockReset()
    clearBlocksHttpMock.mockResolvedValue({ clearedBefore: 0 })
    isTauriMock.mockReset().mockReturnValue(false)
    isDesktopMock.mockReset().mockReturnValue(false)
    tauriInvokeMock.mockReset()
    resolveRefMock.mockReset().mockResolvedValue(null)
    resolveCanonicalSignSpecMock.mockReset()
    navigateToChannelRefTargetMock.mockReset().mockReturnValue(true)
    resolveChannelRefFromDbMock.mockReset().mockReturnValue({ status: "missing" })
  })

  it("enforces 50-item cap, 7-day TTL, and all 6 category schemas on WS snapshot", () => {
    const expired = makeBlock("blk_expired", {
      occurredAt: NOW - OWNER_SECURITY_BLOCK_TTL_MS - 1_000,
    })
    const categories: OwnerSecurityBlockCategory[] = [
      "message", "bot_settings", "schedule", "trigger", "remote_machine", "security_sync",
    ]
    const valid = Array.from({ length: 55 }, (_, i) =>
      makeBlock(`blk_${String(i).padStart(3, "0")}`, {
        machineId: `cm_${i}`,
        occurredAt: NOW - i * 1_000,
        category: categories[i % categories.length]!,
      }),
    )

    expect(dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_blocks_snapshot",
      items: valid.slice(0, OWNER_SECURITY_BLOCK_RING_MAX_ITEMS),
    }, NOW)).toBe(true)
    expect(dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_block",
      item: expired,
    }, NOW)).toBe(true)

    const items = ownerSecurityBlocksStore.state.items
    expect(items).toHaveLength(OWNER_SECURITY_BLOCK_RING_MAX_ITEMS)
    expect(items.some((item) => item.eventId === "blk_expired")).toBe(false)
    expect(new Set(items.map((item) => item.category))).toEqual(new Set(categories))
  })

  it("builds O(1) lookup by channelRef + seq and keeps ref identity on non-message blocks", () => {
    const msgBlock = makeBlock("blk_msg", {
      channelRef: "/Acme#1024/release-ops#42",
      messageSeq: 42,
    })
    const dmBlock = makeBlock("blk_dm", {
      channelRef: "/.dm/mira#2048",
      messageSeq: 9,
      machineId: "cm_2",
    })
    dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_blocks_snapshot",
      items: [msgBlock, dmBlock],
    }, NOW)
    const indexBefore = ownerSecurityBlocksStore.state.byChannelRefSeq

    expect(normalizeSecurityBlockChannelRef("/Acme#1024/release-ops#42")).toBe(
      "/acme#1024/release-ops",
    )
    expect(findOwnerSecurityBlockForMessage(indexBefore, ["/acme#1024/release-ops"], 42)?.eventId).toBe(
      "blk_msg",
    )
    expect(findOwnerSecurityBlockForMessage(indexBefore, ["/.dm/Mira#2048"], 9)?.eventId).toBe("blk_dm")
    expect(findOwnerSecurityBlockForMessage(indexBefore, ["/acme#1024/release-ops"], 43)).toBeUndefined()
    expect(findOwnerSecurityBlockForMessage(indexBefore, [null, ""], 42)).toBeUndefined()

    // P2-3: non-message block must NOT churn byChannelRefSeq reference identity
    dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_block",
      item: makeBlock("blk_sched", {
        category: "schedule",
        channelRef: undefined,
        messageSeq: undefined,
        occurredAt: NOW + 1_000,
      }),
    }, NOW + 1_000)
    expect(ownerSecurityBlocksStore.state.byChannelRefSeq).toBe(indexBefore)
  })

  it(
    "P0-1: compromised cloud WS clearedBefore (MAX_SAFE_INTEGER / malformed) never wipes local-bridge items",
    async () => {
    isTauriMock.mockReturnValue(true)
    isDesktopMock.mockReturnValue(true)
    syncOwnerSecurityBlocksAccount("user_a")

    const localItem = makeBlock("blk_local_1", {
      occurredAt: NOW - 5_000,
      category: "bot_settings",
      channelRef: undefined,
      messageSeq: undefined,
    })
    const cloudItem = makeBlock("blk_cloud_1", {
      occurredAt: NOW - 4_000,
      machineId: "cm_cloud_2",
    })
    tauriInvokeMock.mockResolvedValueOnce({ items: [localItem], clearedBefore: 0 })
    await refreshOwnerSecurityBlocksFromDesktopBridge(NOW)
    dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_block",
      item: cloudItem,
    }, NOW)
    expect(ownerSecurityBlocksStore.state.items.map((i) => i.eventId).sort()).toEqual([
      "blk_cloud_1", "blk_local_1",
    ])

    // Malformed cleared frame (missing clearedBefore) is dropped without clearing cloud or local items
    expect(dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_blocks_cleared",
      clearedBefore: "bad",
    }, NOW + 1_000)).toBe(true)
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(2)

    // Forged WS cleared with Number.MAX_SAFE_INTEGER clears cloud only, clamped <= now + 60s, local survives!
    expect(dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_blocks_cleared",
      clearedBefore: Number.MAX_SAFE_INTEGER,
    }, NOW + 2_000)).toBe(true)
    expect(ownerSecurityBlocksStore.state.items.map((i) => i.eventId)).toEqual(["blk_local_1"])
    expect(ownerSecurityBlocksStore.state.cloudClearedBefore).toBe(NOW + 2_000 + 60_000)
    expect(ownerSecurityBlocksStore.state.localClearedBefore).toBe(0)

    // Forged WS snapshot with MAX_SAFE_INTEGER clearedBefore also cannot suppress subsequent local-bridge items!
    expect(dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_blocks_snapshot",
      items: [],
      clearedBefore: Number.MAX_SAFE_INTEGER,
    }, NOW + 3_000)).toBe(true)
    const localItem2 = makeBlock("blk_local_2", {
      occurredAt: NOW + 4_000,
      category: "schedule",
      channelRef: undefined,
      messageSeq: undefined,
    })
    tauriInvokeMock.mockResolvedValueOnce({ items: [localItem, localItem2], clearedBefore: 0 })
    await refreshOwnerSecurityBlocksFromDesktopBridge(NOW + 4_000)
    expect(ownerSecurityBlocksStore.state.items.map((i) => i.eventId).sort()).toEqual([
      "blk_local_1", "blk_local_2",
    ])
    // P1-1: newly discovered local-bridge item after cold boot triggers live warning toast!
    expect(toastAddMock).toHaveBeenCalledTimes(1)

    // Explicit user clear clears BOTH cloud and local trust domains
    clearBlocksHttpMock.mockResolvedValueOnce({ clearedBefore: NOW + 5_000 })
    tauriInvokeMock.mockResolvedValueOnce({ clearedBefore: NOW + 5_000 })
    await clearOwnerSecurityBlocks(NOW + 5_000)
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(0)
    expect(ownerSecurityBlocksStore.state.localClearedBefore).toBe(NOW + 5_000)
  })

  it("P1-2: coalesced live WS retry toasts and retains notices on original and retried seqs", () => {
    const first = makeBlock("blk_coalesce", { occurredAt: NOW, count: 1, messageSeq: 142 })
    expect(dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_block",
      item: first,
    }, NOW)).toBe(true)
    expect(toastAddMock).toHaveBeenCalledTimes(1)

    const retry = makeBlock("blk_coalesce", {
      occurredAt: NOW + 2_000,
      count: 2,
      messageSeq: 143,
    })
    expect(dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_block",
      item: retry,
    }, NOW + 2_000)).toBe(true)
    expect(toastUpdateMock).toHaveBeenCalledTimes(1)

    const idx = ownerSecurityBlocksStore.state.byChannelRefSeq
    expect(findOwnerSecurityBlockForMessage(idx, ["/Acme#1024/release-ops"], 142)?.eventId).toBe(
      "blk_coalesce",
    )
    expect(findOwnerSecurityBlockForMessage(idx, ["/Acme#1024/release-ops"], 143)?.eventId).toBe(
      "blk_coalesce",
    )
  })

  it("handles exact WS events, 10s toast aggregation, and monotonic clearedBefore", () => {
    const onOpen = vi.fn()
    const unregister = registerOwnerSecurityBlockToastHandler(onOpen)

    const initial = makeBlock("blk_initial", { occurredAt: NOW - 5_000 })
    expect(dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_blocks_snapshot",
      items: [initial],
      clearedBefore: NOW - 10_000,
    }, NOW)).toBe(true)
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(1)
    expect(toastAddMock).not.toHaveBeenCalled()

    const live1 = makeBlock("blk_live_1", {
      occurredAt: NOW,
      category: "trigger",
      hint: "device_reapproval",
      targetLabel: "External trigger · Gmail inbox",
    })
    const encodedLive1 = encodeCommunityBrowserEvent({
      type: "community:owner.security_block",
      item: live1,
    })
    expect(encodedLive1.ok).toBe(true)
    if (!encodedLive1.ok) throw new Error("expected valid wire envelope")
    expect(dispatchIncomingOwnerSecurityBlockFrame(JSON.parse(encodedLive1.body), NOW)).toBe(true)
    expect(toastAddMock).toHaveBeenCalledTimes(1)

    const live2 = makeBlock("blk_live_2", {
      occurredAt: NOW + 2_000,
      category: "remote_machine",
      hint: "clock_or_sync",
      targetLabel: "Remote computer · Mac Studio",
    })
    expect(dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_block",
      item: live2,
    }, NOW + 2_000)).toBe(true)
    expect(toastUpdateMock).toHaveBeenCalledTimes(1)

    const action = toastUpdateMock.mock.calls[0]?.[1]?.actionProps
    action?.onClick?.()
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ eventId: "blk_live_2" }))

    expect(dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_blocks_cleared",
      clearedBefore: NOW + 3_000,
    }, NOW + 3_000)).toBe(true)
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(0)

    expect(dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_blocks_snapshot",
      items: [live2],
      clearedBefore: 0,
    }, NOW + 4_000)).toBe(true)
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(0)

    expect(dispatchIncomingOwnerSecurityBlockFrame({ type: "community:ping" }, NOW)).toBe(false)
    expect(dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_block",
      item: { invalid: true },
    }, NOW)).toBe(true)
    unregister()
  })

  it("invokes desktop Tauri IPC for list/clear and handles unsupported + errors safely", async () => {
    await refreshOwnerSecurityBlocksFromDesktopBridge(NOW)
    expect(tauriInvokeMock).not.toHaveBeenCalled()

    isTauriMock.mockReturnValue(true)
    isDesktopMock.mockReturnValue(true)
    syncOwnerSecurityBlocksAccount("user_a")
    const bridgeItem = makeBlock("blk_bridge", {
      category: "security_sync",
      occurredAt: NOW - 2_000,
    })
    tauriInvokeMock.mockResolvedValueOnce({ items: [bridgeItem], clearedBefore: NOW - 60_000 })
    await refreshOwnerSecurityBlocksFromDesktopBridge(NOW)
    expect(tauriInvokeMock).toHaveBeenCalledWith("owner_security_blocks_list")
    expect(ownerSecurityBlocksStore.state.items.map((i) => i.eventId)).toEqual(["blk_bridge"])
    expect(toastAddMock).not.toHaveBeenCalled()

    clearBlocksHttpMock.mockResolvedValueOnce({ clearedBefore: NOW + 500, unsupported: true })
    tauriInvokeMock.mockResolvedValueOnce({ clearedBefore: NOW + 1_000 })
    await clearOwnerSecurityBlocks(NOW)
    expect(clearBlocksHttpMock).toHaveBeenCalledTimes(1)
    expect(tauriInvokeMock).toHaveBeenCalledWith("owner_security_blocks_clear")
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(0)
    expect(ownerSecurityBlocksStore.state.localClearedBefore).toBe(NOW + 1_000)

    tauriInvokeMock.mockRejectedValueOnce(new Error("[bridge_unavailable] local daemon offline"))
    await expect(refreshOwnerSecurityBlocksFromDesktopBridge(NOW + 2_000)).resolves.toBeUndefined()
    tauriInvokeMock.mockRejectedValueOnce(new Error("[account_changed] active account changed"))
    await expect(refreshOwnerSecurityBlocksFromDesktopBridge(NOW + 3_000)).resolves.toBeUndefined()
    tauriInvokeMock.mockResolvedValueOnce({ items: [], clearedBefore: 0, unsupported: true })
    await expect(refreshOwnerSecurityBlocksFromDesktopBridge(NOW + 4_000)).resolves.toBeUndefined()

    tauriInvokeMock.mockRejectedValueOnce(new Error("Command owner_security_blocks_list not found"))
    await refreshOwnerSecurityBlocksFromDesktopBridge(NOW + 5_000)
    const callsAfterOutdated = tauriInvokeMock.mock.calls.length
    await refreshOwnerSecurityBlocksFromDesktopBridge(NOW + 6_000)
    expect(tauriInvokeMock.mock.calls.length).toBe(callsAfterOutdated)
  })

  it("isolates accounts on switch and ignores late in-flight desktop bridge responses", async () => {
    isTauriMock.mockReturnValue(true)
    isDesktopMock.mockReturnValue(true)
    syncOwnerSecurityBlocksAccount("user_a")

    let resolveLate!: (value: unknown) => void
    tauriInvokeMock.mockImplementationOnce(() => new Promise((r) => { resolveLate = r }))
    const pending = refreshOwnerSecurityBlocksFromDesktopBridge(NOW)

    syncOwnerSecurityBlocksAccount("user_b")
    expect(ownerSecurityBlocksStore.state.viewerId).toBe("user_b")
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(0)

    resolveLate({
      items: [makeBlock("blk_from_user_a", { occurredAt: NOW })],
      clearedBefore: 0,
    })
    await pending
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(0)
  })

  it("P0-2: isolates distinct 1:1 DMs, routes DM/group child threads, and dispatches via stub", async () => {
    const channels = new Map([
      ["grp_1", { id: "grp_1", type: "group_dm", name: "Ops", parentChannelId: null }],
      ["grp_1_t9", { id: "grp_1_t9", type: "thread", name: "Release", parentChannelId: "grp_1", openerSeq: 9 }],
      ["dm_claudette", { id: "dm_claudette", type: "dm", name: "Claudette", parentChannelId: null }],
      ["dm_maia", { id: "dm_maia", type: "dm", name: "Maia", parentChannelId: null }],
      ["dm_maia_t4", { id: "dm_maia_t4", type: "thread", name: "Notes", parentChannelId: "dm_maia", openerSeq: 4 }],
    ])
    const messages = new Map()
    const registry = {
      accountId: "user_a",
      collections: { channels, messages },
    } as unknown as Parameters<typeof resolveChannelSecurityBlockRefs>[0]

    expect(resolveChannelSecurityBlockRefs(null, "ch_1", "user_a")).toEqual([])
    resolveCanonicalSignSpecMock.mockReturnValueOnce({ kind: "control" })
    expect(resolveChannelSecurityBlockRefs(registry, "ch_1", "user_a")).toEqual([])

    resolveCanonicalSignSpecMock.mockImplementation((_reg, chId: string) => {
      if (chId === "dm_claudette") {
        return { kind: "message", conversationRef: "/.dm/alex#1001", dmRecipientHandle: "claudette#5211" }
      }
      if (chId === "dm_maia") {
        return { kind: "message", conversationRef: "/.dm/alex#1001", dmRecipientHandle: "maia#6751" }
      }
      if (chId === "dm_maia_t4") {
        return { kind: "message", conversationRef: "/.dm/alex#1001/#4", dmRecipientHandle: "maia#6751" }
      }
      return null
    })

    // 1:1 DMs emit ONLY peer handle (never viewer handle), preventing cross-DM collisions
    expect(resolveChannelSecurityBlockRefs(registry, "dm_claudette", "user_a")).toEqual([
      "/.dm/claudette#5211",
    ])
    expect(resolveChannelSecurityBlockRefs(registry, "dm_maia", "user_a")).toEqual([
      "/.dm/maia#6751",
    ])
    expect(resolveChannelSecurityBlockRefs(registry, "dm_maia_t4", "user_a")).toEqual([
      "/.dm/maia#6751/#4",
    ])

    dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_blocks_snapshot",
      items: [makeBlock("blk_dm_claudette", { channelRef: "/.dm/claudette#5211", messageSeq: 5 })],
    }, NOW)
    const idx = ownerSecurityBlocksStore.state.byChannelRefSeq
    const claudetteRefs = resolveChannelSecurityBlockRefs(registry, "dm_claudette", "user_a")
    const maiaRefs = resolveChannelSecurityBlockRefs(registry, "dm_maia", "user_a")
    expect(findOwnerSecurityBlockForMessage(idx, claudetteRefs, 5)?.eventId).toBe("blk_dm_claudette")
    expect(findOwnerSecurityBlockForMessage(idx, maiaRefs, 5)).toBeUndefined()

    const uiHandlers = { navigate: vi.fn(), navigatePath: vi.fn(), jumpToSeq: vi.fn() }
    const localTarget = { server: { id: "s1" }, channel: { id: "c1", name: "release-ops" } }

    resolveChannelRefFromDbMock.mockReturnValueOnce({ status: "ready", target: localTarget })
    expect(await navigateToOwnerSecurityBlockTarget({
      item: makeBlock("blk_nav_local"), registry, uiHandlers, currentChannelId: "c0",
    })).toBe(true)
    expect(navigateToChannelRefTargetMock).toHaveBeenCalledWith(localTarget, 42, uiHandlers, "c0")

    resolveRefMock.mockResolvedValueOnce({ target: localTarget })
    expect(await navigateToOwnerSecurityBlockTarget({
      item: makeBlock("blk_nav_remote"), registry, uiHandlers,
    })).toBe(true)

    resolveRefMock.mockRejectedValueOnce(new Error("network"))
    expect(await navigateToOwnerSecurityBlockTarget({
      item: makeBlock("blk_nav_fail"), registry, uiHandlers,
    })).toBe(false)
    expect(uiHandlers.navigatePath).toHaveBeenCalledWith("/c/me/privacy?tab=devices")

    // Exact DM, DM child thread, and Group DM child thread routing
    expect(await navigateToOwnerSecurityBlockTarget({
      item: makeBlock("blk_nav_dm", { channelRef: "/.dm/maia#6751", messageSeq: 8 }),
      registry,
      uiHandlers,
    })).toBe(true)
    expect(navigateToChannelRefTargetMock).toHaveBeenLastCalledWith(
      { server: null, channel: { id: "dm_maia", name: "Maia", parentChannelId: null } },
      8,
      uiHandlers,
      undefined,
    )

    expect(await navigateToOwnerSecurityBlockTarget({
      item: makeBlock("blk_nav_dm_thread", { channelRef: "/.dm/maia#6751/#4", messageSeq: 12 }),
      registry,
      uiHandlers,
    })).toBe(true)
    expect(navigateToChannelRefTargetMock).toHaveBeenLastCalledWith(
      { server: null, channel: { id: "dm_maia_t4", name: "Notes", parentChannelId: "dm_maia" } },
      12,
      uiHandlers,
      undefined,
    )

    expect(await navigateToOwnerSecurityBlockTarget({
      item: makeBlock("blk_nav_grp_thread", { channelRef: "/.group/grp_1/#9", messageSeq: 3 }),
      registry,
      uiHandlers,
    })).toBe(true)
    expect(navigateToChannelRefTargetMock).toHaveBeenLastCalledWith(
      { server: null, channel: { id: "grp_1_t9", name: "Release", parentChannelId: "grp_1" } },
      3,
      uiHandlers,
      undefined,
    )

    uiHandlers.navigatePath.mockClear()
    expect(await navigateToOwnerSecurityBlockTarget({
      item: makeBlock("blk_nav_none", { channelRef: undefined, messageSeq: undefined }),
      registry,
      uiHandlers,
    })).toBe(false)
    expect(uiHandlers.navigatePath).toHaveBeenCalledWith("/c/me/privacy?tab=devices")

    // Desktop clear IPC error & non-record response degrade cleanly.
    isTauriMock.mockReturnValue(true)
    isDesktopMock.mockReturnValue(true)
    tauriInvokeMock.mockRejectedValueOnce(new Error("[bridge_unavailable] offline"))
    await clearOwnerSecurityBlocks(NOW)
    tauriInvokeMock.mockResolvedValueOnce("not-an-object")
    await clearOwnerSecurityBlocks(NOW + 1_000)

    // P2-1: egress-stub dispatcher handles frames synchronously (no async fallback race)
    expect(dispatchViaEgressStub({ type: "community:ping" })).toBe(false)
    const spyDispatch = vi.fn()
    registerIncomingOwnerSecurityBlockDispatcher(spyDispatch)
    expect(dispatchViaEgressStub({
      type: "community:owner.security_block",
      item: makeBlock("blk_stub"),
    })).toBe(true)
    expect(spyDispatch).toHaveBeenCalledTimes(1)

    registerIncomingOwnerSecurityBlockDispatcher(null)
    expect(dispatchViaEgressStub({
      type: "community:owner.security_block",
      item: makeBlock("blk_unregistered"),
    })).toBe(true)
    registerIncomingOwnerSecurityBlockDispatcher(dispatchIncomingOwnerSecurityBlockFrame)
  })
})
