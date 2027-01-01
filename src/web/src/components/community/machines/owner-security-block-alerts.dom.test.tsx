// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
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
import {
  resetOwnerSecurityBlocks,
  useOwnerSecurityBlocksSync,
} from "@/lib/owner-auth/security-blocks"
import {
  OwnerMessageBlockedNotice,
  RecentSecurityBlocksSection,
  SecurityBlockDetailsDialog,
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
    eventId: "ev-trig-1",
    occurredAt: Date.parse("2027-01-01T13:10:00.000Z"),
    machineId: "cm_macbook_1",
    machineLabel: "MacBook Pro",
    category: "trigger",
    hint: "unexpected",
    count: 1,
    referenceId: "blk_1c0403",
    targetLabel: "External trigger · Inbox hook",
  },
  {
    eventId: "ev-rem-1",
    occurredAt: Date.parse("2027-01-01T13:05:00.000Z"),
    machineId: "cm_studio_1",
    machineLabel: "Mac Studio",
    category: "remote_machine",
    hint: "unexpected",
    count: 1,
    referenceId: "blk_5e9004",
    targetLabel: "Remote action · Build runner",
  },
  {
    eventId: "ev-sync-1",
    occurredAt: Date.parse("2027-01-01T13:00:00.000Z"),
    machineId: "cm_macbook_1",
    machineLabel: "MacBook Pro",
    category: "security_sync",
    hint: "clock_or_sync",
    count: 2,
    referenceId: "blk_8b2105",
  },
]

describe("owner security block alerts UI, zero-divider contract, and WAE telemetry", () => {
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

  it("renders inline chat blocked notice with Retry, Approve device, View log, zero dividers, and WAE events", () => {
    const onRetry = vi.fn()
    const onApprove = vi.fn()
    const onViewDetails = vi.fn()
    const { container, rerender } = render(
      <OwnerMessageBlockedNotice
        item={CHAT_BLOCK}
        onRetry={onRetry}
        onViewDetails={onViewDetails}
      />,
    )

    expect(container.querySelectorAll("hr, [data-slot='separator']")).toHaveLength(0)
    expect(screen.getByText("Not delivered to your bots")).toBeTruthy()
    expect(screen.getByText("MacBook Pro")).toBeTruthy()
    expect(screen.queryByRole("button", { name: /bypass|send anyway|ignore/i })).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    fireEvent.click(screen.getByRole("button", { name: "View log" }))

    expect(onRetry).toHaveBeenCalledWith(CHAT_BLOCK)
    expect(onViewDetails).toHaveBeenCalledWith(CHAT_BLOCK)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: "owner_security.block_notice_retry", surface: "chat" }),
    )
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: "owner_security.block_notice_view_log", surface: "chat" }),
    )

    rerender(
      <OwnerMessageBlockedNotice
        item={{ ...CHAT_BLOCK, hint: "device_reapproval" }}
        onApproveDevice={onApprove}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Approve device" }))
    expect(onApprove).toHaveBeenCalledTimes(1)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "owner_security.block_notice_approve_device",
        surface: "chat",
      }),
    )

    rerender(<OwnerMessageBlockedNotice item={{ ...CHAT_BLOCK, hint: "clock_or_sync" }} />)
    expect(screen.getByText(/clock/i)).toBeTruthy()
  })

  it("keeps collapsed rows to 1 button, renders all 6 categories accurately, and wires expanded actions", async () => {
    const onClear = vi.fn()
    const onJump = vi.fn()
    const onApprove = vi.fn()
    const onViewDetails = vi.fn()
    const noLabelBlock: OwnerSecurityBlockItem = {
      ...EXTRA_CATEGORY_BLOCKS[2]!,
      count: 3,
      targetLabel: undefined,
      channelRef: "/Acme#1024/ops",
    }
    const { container } = render(
      <RecentSecurityBlocksSection
        blocks={[CHAT_BLOCK, REAPPROVAL_BLOCK, EXTRA_CATEGORY_BLOCKS[0]!, EXTRA_CATEGORY_BLOCKS[1]!, noLabelBlock]}
        onClear={onClear}
        onJump={onJump}
        onApproveDevice={onApprove}
        onViewDetails={onViewDetails}
      />,
    )

    expect(container.querySelectorAll("hr, [data-slot='separator']")).toHaveLength(0)
    expect(screen.getByText("External trigger blocked")).toBeTruthy()
    expect(screen.getByText("Remote action blocked")).toBeTruthy()
    expect(screen.getByText("Security sync blocked")).toBeTruthy()

    const rowMains = Array.from(container.querySelectorAll('[data-slot="security-block-row-main"]'))
    expect(rowMains).toHaveLength(5)
    for (const main of rowMains) {
      const actionBtns = main.querySelectorAll('[data-slot="security-block-actions"] button')
      expect(actionBtns).toHaveLength(1)
      expect(actionBtns[0]?.textContent?.trim()).toBe("View log")
    }

    fireEvent.click(within(rowMains[0] as HTMLElement).getByTestId("security-block-row-trigger"))
    expect(onViewDetails).toHaveBeenCalledWith(CHAT_BLOCK)

    fireEvent.click(within(rowMains[0] as HTMLElement).getByRole("button", { name: "View log" }))
    const logPanel = container.querySelector('[data-slot="security-block-log"]') as HTMLElement
    expect(logPanel).toBeTruthy()
    expect(within(logPanel).getByText("blk_7f2a01")).toBeTruthy()

    fireEvent.click(within(logPanel).getByRole("button", { name: "Go to message" }))
    fireEvent.click(within(logPanel).getByRole("button", { name: "Copy log" }))
    expect(onJump).toHaveBeenCalledWith(CHAT_BLOCK)
    expect(mocks.clipboardWriteText).toHaveBeenCalledWith(expect.stringContaining("blk_7f2a01"))
    await waitFor(() => {
      expect(within(logPanel).getByRole("button", { name: "Copied" })).toBeTruthy()
    })

    // Collapse first row and expand fallback-label row with count > 1.
    fireEvent.click(within(rowMains[0] as HTMLElement).getByRole("button", { name: "Hide log" }))
    fireEvent.click(within(rowMains[4] as HTMLElement).getByRole("button", { name: "View log" }))
    expect(screen.getByText("×3")).toBeTruthy()
    expect(screen.getByText("Security sync · /Acme#1024/ops")).toBeTruthy()

    fireEvent.click(within(rowMains[1] as HTMLElement).getByRole("button", { name: "View log" }))
    fireEvent.click(screen.getByRole("button", { name: "Approve device" }))
    expect(onApprove).toHaveBeenCalledWith(REAPPROVAL_BLOCK)

    fireEvent.click(screen.getByRole("button", { name: "Clear" }))
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({ name: "owner_security.block_notice_clear", surface: "privacy" }),
    )
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "owner_security.block_notice_go_to_message",
        surface: "privacy",
      }),
    )
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "owner_security.block_notice_approve_device",
        surface: "privacy",
      }),
    )
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "owner_security.block_notice_copy_log",
        surface: "privacy",
      }),
    )
  })

  it("resets logExpanded when SecurityBlockDetailsDialog switches items or closes", () => {
    const onRetrySending = vi.fn()
    const onOpenTrustedDevices = vi.fn()
    const { rerender } = render(
      <SecurityBlockDetailsDialog
        open
        onOpenChange={vi.fn()}
        item={CHAT_BLOCK}
        onRetrySending={onRetrySending}
        onOpenTrustedDevices={onOpenTrustedDevices}
      />,
    )

    const dialog = screen.getByTestId("security-block-details-dialog")
    expect(dialog.querySelectorAll("hr, [data-slot='separator']")).toHaveLength(0)
    expect(within(dialog).getAllByRole("button", { name: /copy/i })).toHaveLength(1)
    expect(within(dialog).queryByText("blk_7f2a01")).toBeNull()

    fireEvent.click(within(dialog).getByRole("button", { name: "View log" }))
    expect(within(dialog).getByText("blk_7f2a01")).toBeTruthy()

    rerender(
      <SecurityBlockDetailsDialog
        open
        onOpenChange={vi.fn()}
        item={REAPPROVAL_BLOCK}
        onRetrySending={onRetrySending}
        onOpenTrustedDevices={onOpenTrustedDevices}
      />,
    )
    expect(
      within(screen.getByTestId("security-block-details-dialog")).queryByText("blk_3a8b02"),
    ).toBeNull()
    expect(
      within(screen.getByTestId("security-block-details-dialog")).getByRole("button", {
        name: "View log",
      }),
    ).toBeTruthy()

    rerender(
      <SecurityBlockDetailsDialog
        open={false}
        onOpenChange={vi.fn()}
        item={CHAT_BLOCK}
        onRetrySending={onRetrySending}
        onOpenTrustedDevices={onOpenTrustedDevices}
      />,
    )
    rerender(
      <SecurityBlockDetailsDialog
        open
        onOpenChange={vi.fn()}
        item={CHAT_BLOCK}
        onRetrySending={onRetrySending}
        onOpenTrustedDevices={onOpenTrustedDevices}
      />,
    )
    const reopened = screen.getByTestId("security-block-details-dialog")
    fireEvent.click(within(reopened).getByRole("button", { name: "Retry sending" }))
    expect(onRetrySending).toHaveBeenCalledWith(CHAT_BLOCK)
    fireEvent.click(within(reopened).getByRole("button", { name: "Trusted Devices" }))
    expect(onOpenTrustedDevices).toHaveBeenCalledTimes(1)

    const onApproveDevice = vi.fn()
    const onOpenChange = vi.fn()
    rerender(
      <SecurityBlockDetailsDialog
        open
        onOpenChange={onOpenChange}
        item={REAPPROVAL_BLOCK}
        onApproveDevice={onApproveDevice}
      />,
    )
    fireEvent.click(within(screen.getByTestId("security-block-details-dialog")).getByRole("button", {
      name: "Approve device",
    }))
    expect(onApproveDevice).toHaveBeenCalledWith(REAPPROVAL_BLOCK)

    rerender(
      <SecurityBlockDetailsDialog
        open
        onOpenChange={onOpenChange}
        item={EXTRA_CATEGORY_BLOCKS[0]!}
      />,
    )
    fireEvent.click(within(screen.getByTestId("security-block-details-dialog")).getByRole("button", {
      name: "Got it",
    }))
    expect(onOpenChange).toHaveBeenCalledWith(false)

    rerender(<SecurityBlockDetailsDialog open onOpenChange={onOpenChange} item={null} />)
    expect(screen.queryByTestId("security-block-details-dialog")).toBeNull()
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
})
