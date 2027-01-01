// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  trackAnalyticsEvent: vi.fn(),
  clipboardWriteText: vi.fn(async () => {}),
  isTauri: vi.fn(() => false),
  isDesktop: vi.fn(() => false),
  tauriInvoke: vi.fn(),
}))

vi.mock("@alook/shared/mode", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@alook/shared/mode")>()),
  isTauri: mocks.isTauri,
  isDesktop: mocks.isDesktop,
  tauriInvoke: mocks.tauriInvoke,
}))

vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: mocks.trackAnalyticsEvent,
}))

import { PrivacyPageShell } from "@/components/community/bots/me-privacy-route"
import { resetOwnerStubForTest, setDesktopRole } from "@/lib/owner-auth/egress-stub"
import {
  dispatchIncomingOwnerSecurityBlockFrame,
  resetOwnerSecurityBlocks,
  useOwnerSecurityBlocksSync,
} from "@/lib/owner-auth/security-blocks"
import { useMessageListSecurityBlockAlerts } from "./use-message-list-security-block-alerts"
import {
  OwnerMessageBlockedNotice,
  RecentSecurityBlocksSection,
  type OwnerSecurityBlockItem,
} from "./owner-security-block-alerts"

const CHAT_BLOCK: OwnerSecurityBlockItem = {
  eventId: "ev-chat-1",
  occurredAt: Date.parse("2027-01-01T14:24:18.000Z"),
  machineId: "cm_macbook_1",
  machineLabel: "MacBook Pro",
  category: "message",
  hint: "unexpected",
  count: 1,
  referenceId: "blk_7f2a01",
  targetLabel: "Chat message · #release-ops",
  channelRef: "/Acme#1024/release-ops",
  messageSeq: 142,
}

const REAPPROVAL_BLOCK: OwnerSecurityBlockItem = {
  eventId: "ev-bot-1",
  occurredAt: Date.parse("2027-01-01T13:20:41.000Z"),
  machineId: "cm_studio_1",
  machineLabel: "Mac Studio",
  category: "bot_settings",
  hint: "device_reapproval",
  count: 1,
  referenceId: "blk_3a8b02",
  targetLabel: "Bot settings · Mira",
}

const EXTRA_CATEGORY_BLOCKS: readonly OwnerSecurityBlockItem[] = [
  {
    eventId: "ev-sched-1",
    occurredAt: Date.parse("2027-01-01T12:10:00.000Z"),
    machineId: "cm_macbook_1",
    machineLabel: "MacBook Pro",
    category: "schedule",
    hint: "clock_or_sync",
    count: 2,
    referenceId: "blk_9d1402",
    targetLabel: "Schedule · Daily digest",
  },
  {
    eventId: "ev-trig-1",
    occurredAt: Date.parse("2027-01-01T12:05:00.000Z"),
    machineId: "cm_macbook_1",
    machineLabel: "MacBook Pro",
    category: "trigger",
    hint: "unexpected",
    count: 1,
    referenceId: "blk_5e1103",
    targetLabel: "External trigger · Gmail",
  },
  {
    eventId: "ev-remote-1",
    occurredAt: Date.parse("2027-01-01T12:02:00.000Z"),
    machineId: "cm_studio_1",
    machineLabel: "Mac Studio",
    category: "remote_machine",
    hint: "clock_or_sync",
    count: 1,
    referenceId: "blk_6f2204",
  },
  {
    eventId: "ev-sync-1",
    occurredAt: Date.parse("2027-01-01T12:00:00.000Z"),
    machineId: "cm_studio_1",
    machineLabel: "Mac Studio",
    category: "security_sync",
    hint: "device_reapproval",
    count: 1,
    referenceId: "blk_8a3305",
  },
]

describe("owner security block alerts UI", () => {
  beforeEach(() => {
    mocks.trackAnalyticsEvent.mockClear()
    mocks.clipboardWriteText.mockClear()
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: mocks.clipboardWriteText },
    })
  })

  afterEach(() => {
    cleanup()
  })

  it("renders OwnerMessageBlockedNotice with zero dividers and plain-language actions", () => {
    const onRetry = vi.fn()
    const onViewLog = vi.fn()
    const { container, rerender } = render(
      <OwnerMessageBlockedNotice item={CHAT_BLOCK} onRetry={onRetry} onViewLog={onViewLog} />,
    )

    expect(container.querySelectorAll("hr, [data-slot='separator']")).toHaveLength(0)
    expect(screen.getByText("Not delivered to your bots")).toBeTruthy()
    expect(screen.getByText("MacBook Pro")).toBeTruthy()
    expect(container.textContent).not.toMatch(/Daemon|Ed25519|payloadHash|CRL|Jump/i)

    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(onRetry).toHaveBeenCalledWith(CHAT_BLOCK)
    fireEvent.click(screen.getByRole("button", { name: "View log" }))
    expect(onViewLog).toHaveBeenCalledWith(CHAT_BLOCK)

    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: "owner_security.block_notice_retry", surface: "chat" }),
    )
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: "owner_security.block_notice_view_log", surface: "chat" }),
    )

    const onApprove = vi.fn()
    rerender(
      <OwnerMessageBlockedNotice
        item={{ ...CHAT_BLOCK, hint: "device_reapproval" }}
        onApproveDevice={onApprove}
        onViewLog={onViewLog}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Approve device" }))
    expect(onApprove).toHaveBeenCalledTimes(1)
  })

  it("renders all 6 categories cleanly, keeps collapsed rows single-button, and expands inline log", async () => {
    const onApprove = vi.fn()
    const onClear = vi.fn()
    const { container } = render(
      <RecentSecurityBlocksSection
        blocks={[CHAT_BLOCK, REAPPROVAL_BLOCK, ...EXTRA_CATEGORY_BLOCKS]}
        onApproveDevice={onApprove}
        onClear={onClear}
      />,
    )

    expect(container.querySelectorAll("hr, [data-slot='separator']")).toHaveLength(0)
    expect(screen.getByText("Chat message blocked")).toBeTruthy()
    expect(screen.getByText("Bot settings blocked")).toBeTruthy()
    expect(screen.getByText("Schedule update blocked")).toBeTruthy()
    expect(screen.getByText("External trigger blocked")).toBeTruthy()
    expect(screen.getByText("Remote action blocked")).toBeTruthy()
    expect(screen.getByText("Security sync blocked")).toBeTruthy()

    const rowMains = Array.from(container.querySelectorAll('[data-slot="security-block-row-main"]'))
    expect(rowMains).toHaveLength(6)
    for (const main of rowMains) {
      const actionBtns = main.querySelectorAll('[data-slot="security-block-actions"] button')
      expect(actionBtns).toHaveLength(1)
      expect(actionBtns[0]?.textContent).toContain("View log")
    }

    fireEvent.click(within(rowMains[0] as HTMLElement).getByRole("button", { name: "View log" }))
    const logPanel = container.querySelector('[data-slot="security-block-log"]') as HTMLElement
    expect(logPanel).toBeTruthy()
    expect(logPanel.textContent).toContain("blk_7f2a01")
    expect(logPanel.textContent).toContain("Chat message · #release-ops")
    expect(within(logPanel).queryByRole("button", { name: "Go to message" })).toBeNull()

    fireEvent.click(within(logPanel).getByRole("button", { name: "Copy log" }))
    await waitFor(() => {
      expect(mocks.clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining("blk_7f2a01"))
    })

    fireEvent.click(within(rowMains[1] as HTMLElement).getByRole("button", { name: "View log" }))
    fireEvent.click(screen.getByRole("button", { name: "Approve device" }))
    expect(onApprove).toHaveBeenCalledWith(REAPPROVAL_BLOCK)

    fireEvent.click(screen.getByRole("button", { name: "Clear" }))
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: "owner_security.block_notice_clear", surface: "privacy" }),
    )
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: "owner_security.block_notice_approve_device", surface: "privacy" }),
    )
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: "owner_security.block_notice_copy_log", surface: "privacy" }),
    )
  })

  it("shows amber unread badge on PrivacyPageShell Trusted Devices tab only when count > 0", () => {
    const { rerender, container } = render(
      <PrivacyPageShell
        activeTab="devices"
        onTabChange={vi.fn()}
        securityBlockCount={3}
        filtersContent={<div />}
        visibilityContent={<div />}
        devicesContent={<div />}
        showMobileHeader={false}
      />,
    )
    expect(container.querySelector('[data-slot="privacy-tab-count"]')?.textContent).toBe("3")

    rerender(
      <PrivacyPageShell
        activeTab="devices"
        onTabChange={vi.fn()}
        securityBlockCount={0}
        filtersContent={<div />}
        visibilityContent={<div />}
        devicesContent={<div />}
        showMobileHeader={false}
      />,
    )
    expect(container.querySelector('[data-slot="privacy-tab-count"]')).toBeNull()
  })

  it("P1-1: refreshes Desktop local-bridge blocks on focus, visibilitychange, and 30s interval", async () => {
    vi.useFakeTimers()
    resetOwnerSecurityBlocks()
    mocks.isTauri.mockReturnValue(true)
    mocks.isDesktop.mockReturnValue(true)
    mocks.tauriInvoke.mockResolvedValue({ items: [], clearedBefore: 0 })

    function SyncHarness({ enabled }: { enabled: boolean }) {
      useOwnerSecurityBlocksSync({ enabled, viewerId: "u-sync", registerToast: true })
      return null
    }

    try {
      const { rerender, unmount } = render(<SyncHarness enabled />)
      expect(mocks.tauriInvoke).toHaveBeenCalledTimes(1)

      window.dispatchEvent(new Event("focus"))
      expect(mocks.tauriInvoke).toHaveBeenCalledTimes(2)

      document.dispatchEvent(new Event("visibilitychange"))
      expect(mocks.tauriInvoke).toHaveBeenCalledTimes(3)

      vi.advanceTimersByTime(30_000)
      expect(mocks.tauriInvoke).toHaveBeenCalledTimes(4)

      rerender(<SyncHarness enabled={false} />)
      vi.advanceTimersByTime(30_000)
      expect(mocks.tauriInvoke).toHaveBeenCalledTimes(4)
      unmount()
    } finally {
      mocks.isTauri.mockReturnValue(false)
      mocks.isDesktop.mockReturnValue(false)
      resetOwnerSecurityBlocks()
      vi.useRealTimers()
    }
  })

  it("R3 P1-1: fails closed on Desktop until desktopRole resolves and reacts to role changes", async () => {
    resetOwnerStubForTest()
    resetOwnerSecurityBlocks()
    mocks.isTauri.mockReturnValue(true)
    mocks.isDesktop.mockReturnValue(true)

    const now = Date.now()
    const navigatePath = vi.fn()
    const registry = {
      accountId: "u-role",
      collections: {
        channels: new Map([
          ["grp_r", { id: "grp_r", type: "group_dm", name: "Ops", parentChannelId: null }],
        ]),
        servers: new Map(),
        users: new Map(),
      },
      runtime: { ui: { get: () => ({ uiHandlers: { navigatePath } }) } },
    } as unknown as Parameters<typeof useMessageListSecurityBlockAlerts>[0]["registry"]

    dispatchIncomingOwnerSecurityBlockFrame({
      type: "community:owner.security_blocks_snapshot",
      items: [
        {
          eventId: "blk_role_1",
          occurredAt: now - 1_000,
          machineId: "cm_1",
          machineLabel: "MacBook Pro",
          category: "message",
          hint: "device_reapproval",
          count: 1,
          referenceId: "blk_role01",
          channelRef: "/.group/grp_r",
          messageSeq: 7,
        },
      ],
    }, now)

    function HookHarness() {
      const resolveNotice = useMessageListSecurityBlockAlerts({
        channelId: "grp_r",
        viewerId: "u-role",
        registry,
      })
      return (
        <div>
          {resolveNotice?.({
            id: "m-7",
            seq: 7,
            type: "chat",
            authorId: "u-role",
            content: "hello",
            createdAt: new Date(now).toISOString(),
          })}
        </div>
      )
    }

    try {
      const { unmount } = render(<HookHarness />)
      await waitFor(() => expect(screen.getByText("Not delivered to your bots")).toBeTruthy())
      expect(screen.queryByRole("button", { name: "Approve device" })).toBeNull()

      // Clicking View log navigates directly to Privacy -> Trusted Devices (no dialog)
      fireEvent.click(screen.getByRole("button", { name: "View log" }))
      expect(navigatePath).toHaveBeenCalledWith("/c/me/privacy?tab=devices")

      act(() => { setDesktopRole("u-role", "main_computer") })
      expect(screen.queryByRole("button", { name: "Approve device" })).toBeNull()

      act(() => { setDesktopRole("u-role", "secondary_desktop") })
      expect(screen.getByRole("button", { name: "Approve device" })).toBeTruthy()
      unmount()
    } finally {
      mocks.isTauri.mockReturnValue(false)
      mocks.isDesktop.mockReturnValue(false)
      resetOwnerStubForTest()
      resetOwnerSecurityBlocks()
    }
  })

  it("P1-4: surfaces retryable compact alert when OwnerMessageBlockedNotice chunk fails to load", async () => {
    vi.resetModules()
    vi.doMock("./owner-security-block-alerts", () => {
      throw new Error("ChunkLoadError: security notice failed")
    })
    try {
      const [{ useMessageListSecurityBlockAlerts: useFreshHook }, securityMod] = await Promise.all([
        import("./use-message-list-security-block-alerts"),
        import("@/lib/owner-auth/security-blocks"),
      ])
      securityMod.resetOwnerSecurityBlocks()
      const now = Date.now()
      const registry = {
        accountId: "u-fail",
        collections: {
          channels: new Map([
            ["grp_f", { id: "grp_f", type: "group_dm", name: "Ops", parentChannelId: null }],
          ]),
          servers: new Map(),
          users: new Map(),
        },
        runtime: { ui: { get: () => ({ uiHandlers: {} }) } },
      } as unknown as Parameters<typeof useFreshHook>[0]["registry"]

      securityMod.dispatchIncomingOwnerSecurityBlockFrame({
        type: "community:owner.security_blocks_snapshot",
        items: [{
          eventId: "blk_fail_1",
          occurredAt: now - 1_000,
          machineId: "cm_1",
          machineLabel: "MacBook Pro",
          category: "message",
          hint: "unexpected",
          count: 1,
          referenceId: "blk_fail01",
          channelRef: "/.group/grp_f",
          messageSeq: 9,
        }],
      }, now)

      function FailHarness() {
        const resolveNotice = useFreshHook({
          channelId: "grp_f",
          viewerId: "u-fail",
          registry,
        })
        return (
          <div>
            {resolveNotice?.({
              id: "m-9",
              seq: 9,
              type: "chat",
              authorId: "u-fail",
              content: "deploy",
              createdAt: new Date(now).toISOString(),
            })}
          </div>
        )
      }

      const { unmount } = render(<FailHarness />)
      await waitFor(() => {
        expect(screen.getByRole("alert")).toBeTruthy()
        expect(screen.getByRole("button", { name: /try again|retry/i })).toBeTruthy()
      })
      unmount()
      securityMod.resetOwnerSecurityBlocks()
    } finally {
      vi.doUnmock("./owner-security-block-alerts")
      vi.resetModules()
    }
  })
})
