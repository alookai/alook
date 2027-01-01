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
  messageNotification: {
    add: toastAddMock,
    update: toastUpdateMock,
  },
}))

vi.mock("@/lib/alook-sdk", () => ({
  webInternalTransport: {
    clearOwnerSecurityBlocks: clearBlocksHttpMock,
  },
  webSdk: {
    channels: {
      resolveRef: resolveRefMock,
    },
  },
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
  buildOwnerSecurityBlockIndex,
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
    isTauriMock.mockReset()
    isTauriMock.mockReturnValue(false)
    isDesktopMock.mockReset()
    isDesktopMock.mockReturnValue(false)
    tauriInvokeMock.mockReset()
    resolveRefMock.mockReset()
    resolveRefMock.mockResolvedValue(null)
    resolveCanonicalSignSpecMock.mockReset()
    navigateToChannelRefTargetMock.mockReset()
    navigateToChannelRefTargetMock.mockReturnValue(true)
    resolveChannelRefFromDbMock.mockReset()
    resolveChannelRefFromDbMock.mockReturnValue({ status: "missing" })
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

  it("builds O(1) lookup by normalized channelRef + messageSeq", () => {
    const msgBlock = makeBlock("blk_msg", {
      channelRef: "/Acme#1024/release-ops#42",
      messageSeq: 42,
    })
    const dmBlock = makeBlock("blk_dm", {
      channelRef: "/.dm/mira#2048",
      messageSeq: 9,
    })
    const index = buildOwnerSecurityBlockIndex([msgBlock, dmBlock])

    expect(normalizeSecurityBlockChannelRef("/Acme#1024/release-ops#42")).toBe(
      "/acme#1024/release-ops",
    )
    expect(findOwnerSecurityBlockForMessage(index, ["/acme#1024/release-ops"], 42)?.eventId).toBe(
      "blk_msg",
    )
    expect(findOwnerSecurityBlockForMessage(index, ["/.dm/Mira#2048"], 9)?.eventId).toBe("blk_dm")
    expect(findOwnerSecurityBlockForMessage(index, ["/acme#1024/release-ops"], 43)).toBeUndefined()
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

    // Stale snapshot/live event older than clearedBefore must not resurrect cleared rows.
    expect(dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_blocks_snapshot",
      items: [live2],
      clearedBefore: 0,
    }, NOW + 4_000)).toBe(true)
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(0)

    // Unrelated or malformed frames are ignored safely.
    expect(dispatchIncomingOwnerSecurityBlockFrame({ type: "community:ping" }, NOW)).toBe(false)
    expect(dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_block",
      item: { invalid: true },
    }, NOW)).toBe(true)

    unregister()
  })

  it("invokes real desktop Tauri IPC for list/clear and handles unsupported + errors safely", async () => {
    // Non-desktop runtime skips Tauri invoke completely.
    await refreshOwnerSecurityBlocksFromDesktopBridge(NOW)
    expect(tauriInvokeMock).not.toHaveBeenCalled()

    // Desktop runtime loads from owner_security_blocks_list and merges into store.
    isTauriMock.mockReturnValue(true)
    isDesktopMock.mockReturnValue(true)
    syncOwnerSecurityBlocksAccount("user_a")
    const bridgeItem = makeBlock("blk_bridge", {
      category: "security_sync",
      occurredAt: NOW - 2_000,
    })
    tauriInvokeMock.mockResolvedValueOnce({
      items: [bridgeItem],
      clearedBefore: NOW - 60_000,
    })
    await refreshOwnerSecurityBlocksFromDesktopBridge(NOW)
    expect(tauriInvokeMock).toHaveBeenCalledWith("owner_security_blocks_list")
    expect(ownerSecurityBlocksStore.state.items.map((i) => i.eventId)).toEqual(["blk_bridge"])

    // Clear calls both web HTTP (rolling-deploy { unsupported: true }) and desktop Tauri IPC.
    clearBlocksHttpMock.mockResolvedValueOnce({ clearedBefore: NOW + 500, unsupported: true })
    tauriInvokeMock.mockResolvedValueOnce({ clearedBefore: NOW + 1_000 })
    await clearOwnerSecurityBlocks(NOW)
    expect(clearBlocksHttpMock).toHaveBeenCalledTimes(1)
    expect(tauriInvokeMock).toHaveBeenCalledWith("owner_security_blocks_clear")
    expect(ownerSecurityBlocksStore.state.items).toHaveLength(0)
    expect(ownerSecurityBlocksStore.state.clearedBefore).toBe(NOW + 1_000)

    // [bridge_unavailable] and [account_changed] degrade silently without throwing.
    tauriInvokeMock.mockRejectedValueOnce(new Error("[bridge_unavailable] local daemon offline"))
    await expect(refreshOwnerSecurityBlocksFromDesktopBridge(NOW + 2_000)).resolves.toBeUndefined()
    tauriInvokeMock.mockRejectedValueOnce(new Error("[account_changed] active account changed"))
    await expect(refreshOwnerSecurityBlocksFromDesktopBridge(NOW + 3_000)).resolves.toBeUndefined()

    // Rolling-deploy { unsupported: true } on desktop list is handled without errors.
    tauriInvokeMock.mockResolvedValueOnce({ items: [], clearedBefore: 0, unsupported: true })
    await expect(refreshOwnerSecurityBlocksFromDesktopBridge(NOW + 4_000)).resolves.toBeUndefined()

    // Outdated native binary disables subsequent IPC calls.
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

  it("resolves channel/DM refs, navigates via DB/SDK/DM/group/privacy fallback, and dispatches via stub", async () => {
    const channels = new Map([
      ["grp_1", { id: "grp_1", type: "group_dm", name: "Ops", parentChannelId: null }],
      ["dm_1", { id: "dm_1", type: "dm", name: "Mira", parentChannelId: null }],
    ])
    const registry = {
      accountId: "user_a",
      collections: { channels },
    } as unknown as Parameters<typeof resolveChannelSecurityBlockRefs>[0]

    expect(resolveChannelSecurityBlockRefs(null, "ch_1", "user_a")).toEqual([])
    resolveCanonicalSignSpecMock.mockReturnValueOnce({ kind: "control" })
    expect(resolveChannelSecurityBlockRefs(registry, "ch_1", "user_a")).toEqual([])

    resolveCanonicalSignSpecMock.mockReturnValue({
      kind: "message",
      conversationRef: "/.dm/user_mira/#12",
      dmRecipientHandle: "mira#2048",
    })
    expect(resolveChannelSecurityBlockRefs(registry, "dm_1", "user_a")).toEqual([
      "/.dm/user_mira/#12",
      "/.dm/mira#2048/#12",
    ])

    const emptyIdx = buildOwnerSecurityBlockIndex([makeBlock("blk_idx")])
    expect(findOwnerSecurityBlockForMessage(emptyIdx, [null, ""], 42)).toBeUndefined()

    const uiHandlers = { navigate: vi.fn(), navigatePath: vi.fn(), jumpToSeq: vi.fn() }
    const localTarget = { server: { id: "s1" }, channel: { id: "c1", name: "release-ops" } }

    // 1. Ready local DB target.
    resolveChannelRefFromDbMock.mockReturnValueOnce({ status: "ready", target: localTarget })
    expect(await navigateToOwnerSecurityBlockTarget({
      item: makeBlock("blk_nav_local"),
      registry,
      uiHandlers,
      currentChannelId: "c0",
    })).toBe(true)
    expect(navigateToChannelRefTargetMock).toHaveBeenCalledWith(localTarget, 42, uiHandlers, "c0")

    // 2. Remote resolveRef fallback.
    resolveRefMock.mockResolvedValueOnce({ target: localTarget })
    expect(await navigateToOwnerSecurityBlockTarget({
      item: makeBlock("blk_nav_remote"),
      registry,
      uiHandlers,
    })).toBe(true)

    // 3. Remote resolveRef rejects -> falls through to privacy devices tab.
    resolveRefMock.mockRejectedValueOnce(new Error("network"))
    expect(await navigateToOwnerSecurityBlockTarget({
      item: makeBlock("blk_nav_fail"),
      registry,
      uiHandlers,
    })).toBe(false)
    expect(uiHandlers.navigatePath).toHaveBeenCalledWith("/c/me/privacy?tab=devices")

    // 4. Local group DM & DM handle match.
    expect(await navigateToOwnerSecurityBlockTarget({
      item: makeBlock("blk_nav_group", { channelRef: "/.group/grp_1", messageSeq: 7 }),
      registry,
      uiHandlers,
    })).toBe(true)
    resolveCanonicalSignSpecMock.mockReturnValue({
      kind: "message",
      conversationRef: "/.dm/mira#2048",
    })
    expect(await navigateToOwnerSecurityBlockTarget({
      item: makeBlock("blk_nav_dm", { channelRef: "/.dm/mira#2048", messageSeq: 8 }),
      registry,
      uiHandlers,
    })).toBe(true)

    // 5. Missing channelRef opens privacy devices tab.
    uiHandlers.navigatePath.mockClear()
    expect(await navigateToOwnerSecurityBlockTarget({
      item: makeBlock("blk_nav_none", { channelRef: undefined, messageSeq: undefined }),
      registry,
      uiHandlers,
    })).toBe(false)
    expect(uiHandlers.navigatePath).toHaveBeenCalledWith("/c/me/privacy?tab=devices")

    // 6. Desktop clear IPC error & non-record response degrade cleanly.
    isTauriMock.mockReturnValue(true)
    isDesktopMock.mockReturnValue(true)
    tauriInvokeMock.mockRejectedValueOnce(new Error("[bridge_unavailable] offline"))
    await clearOwnerSecurityBlocks(NOW)
    tauriInvokeMock.mockResolvedValueOnce("not-an-object")
    await clearOwnerSecurityBlocks(NOW + 1_000)

    // 7. egress-stub dispatcher handles security block frames (both registered and lazy import).
    expect(dispatchViaEgressStub({ type: "community:ping" })).toBe(false)
    const spyDispatch = vi.fn()
    registerIncomingOwnerSecurityBlockDispatcher(spyDispatch)
    expect(dispatchViaEgressStub({
      type: "community:owner.security_block",
      item: makeBlock("blk_stub"),
    })).toBe(true)
    expect(spyDispatch).toHaveBeenCalledTimes(1)

    resetOwnerSecurityBlocks()
    registerIncomingOwnerSecurityBlockDispatcher(null)
    expect(dispatchViaEgressStub({
      type: "community:owner.security_block",
      item: makeBlock("blk_lazy_stub", { occurredAt: Date.now() }),
    })).toBe(true)
    await vi.waitFor(() => {
      expect(ownerSecurityBlocksStore.state.items.some((i) => i.eventId === "blk_lazy_stub")).toBe(
        true,
      )
    })
    registerIncomingOwnerSecurityBlockDispatcher(dispatchIncomingOwnerSecurityBlockFrame)
  })
})
