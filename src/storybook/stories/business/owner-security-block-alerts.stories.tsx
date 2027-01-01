import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { useState } from "react"
import { expect, fn, waitFor } from "storybook/test"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { PrivacyPageShell } from "../../../web/src/components/community/bots/me-privacy-route"
import {
  OwnerMessageBlockedNotice,
  SecurityBlockDetailsDialog,
  type OwnerSecurityBlockItem,
} from "../../../web/src/components/community/machines/owner-security-block-alerts"
import { TrustedDevicesSection } from "../../../web/src/components/community/machines/trusted-devices-section"
import { Message } from "../../../web/src/components/community/messages/message"
import { CommunityPreviewNavigation } from "../../../web/src/components/community/shell/community-preview-navigation"
import { DEMO_MESSAGES } from "../../../web/src/components/home/landing-interactive-shell-data"
import type { TrustedDeviceItem } from "../../../web/src/hooks/community/use-owner-security-inventory"
import type { RenderMsg } from "../../../web/src/lib/community/models/message"
import type { PrivacyTab } from "../../../web/src/lib/community/navigation/community-route"

const ALEX_AVATAR = DEMO_MESSAGES["demo-general"][0]?.authorAvatar
const MIRA_AVATAR = DEMO_MESSAGES["demo-general"][1]?.authorAvatar ?? ALEX_AVATAR
const NOW_MS = Date.now()

const BLOCK_UNEXPECTED: OwnerSecurityBlockItem = {
  eventId: "blk-chat-01", occurredAt: NOW_MS - 120_000, machineId: "cm_macbook_1", machineLabel: "MacBook Pro",
  category: "message", hint: "unexpected", count: 1, referenceId: "blk_7f2a01",
  targetLabel: "Chat message · #release-ops", channelRef: "/Acme#1024/release-ops", messageSeq: 142,
}

const BLOCK_REAPPROVAL: OwnerSecurityBlockItem = {
  eventId: "blk-chat-02", occurredAt: NOW_MS - 60_000, machineId: "cm_macbook_1", machineLabel: "MacBook Pro",
  category: "message", hint: "device_reapproval", count: 1, referenceId: "blk_4c9e02",
  targetLabel: "Chat message · #release-ops", channelRef: "/Acme#1024/release-ops", messageSeq: 143,
}

const RECENT_BLOCKS: readonly OwnerSecurityBlockItem[] = [
  { ...BLOCK_UNEXPECTED, eventId: "blk-rec-01" },
  {
    eventId: "blk-rec-02", occurredAt: NOW_MS - 14 * 60_000, machineId: "cm_macbook_1", machineLabel: "MacBook Pro",
    category: "schedule", hint: "clock_or_sync", count: 2, referenceId: "blk_9d1402",
    targetLabel: "Schedule · Daily digest",
  },
  {
    eventId: "blk-rec-03", occurredAt: NOW_MS - 3_600_000, machineId: "cm_studio_1", machineLabel: "Mac Studio",
    category: "bot_settings", hint: "device_reapproval", count: 1, referenceId: "blk_3a8b03",
    targetLabel: "Bot settings · Mira",
  },
]

const SAMPLE_DEVICES: readonly TrustedDeviceItem[] = [
  {
    deviceKeyId: "k-iphone-01", deviceLabel: "Safari on iPhone", kind: "phone",
    lastUsedLabel: "Last used 2h\u00A0ago",
  },
  {
    deviceKeyId: "k-ipad-02", deviceLabel: "Chrome on iPad", kind: "browser",
    lastUsedLabel: "Last used 3d\u00A0ago", needsUpdate: true,
  },
]

const CHAT_MESSAGES: readonly RenderMsg[] = [
  {
    id: "sec-msg-1", seq: 141, type: "chat", grouped: false, authorId: "bot-mira", authorName: "Mira",
    authorAvatar: MIRA_AVATAR, content: "Ready to wrap up the release notes whenever you give the go-ahead.",
    createdAt: "2027-01-01T06:21:00.000Z",
  },
  {
    id: "sec-msg-2", seq: 142, type: "chat", grouped: false, authorId: "user-alex", authorName: "Alex",
    authorAvatar: ALEX_AVATAR,
    content: "@Mira go ahead and publish the changelog draft, then pause the 09:00 digest for today.",
    createdAt: "2027-01-01T06:24:00.000Z",
  },
  {
    id: "sec-msg-3", seq: 143, type: "chat", grouped: false, authorId: "user-alex", authorName: "Alex",
    authorAvatar: ALEX_AVATAR, content: "@Mira also update the mobile release banner before noon.",
    createdAt: "2027-01-01T06:26:00.000Z",
  },
]

function ChatSurfacePreview() {
  const [detailItem, setDetailItem] = useState<OwnerSecurityBlockItem | null>(null)
  return (
    <Fixtures>
      <CommunityPreviewNavigation value={true}>
        <div data-alook="security-chat-preview" className="relative flex min-h-screen w-full flex-col bg-background">
          <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center gap-3 px-4 py-6 sm:px-6">
            <Message m={CHAT_MESSAGES[0]} readOnly viewerUserId="user-alex" />
            <Message
              m={CHAT_MESSAGES[1]} readOnly viewerUserId="user-alex"
              securityBlockNotice={
                <OwnerMessageBlockedNotice item={BLOCK_UNEXPECTED} onRetry={fn()} onViewDetails={setDetailItem} />
              }
            />
            <Message
              m={CHAT_MESSAGES[2]} readOnly viewerUserId="user-alex"
              securityBlockNotice={
                <OwnerMessageBlockedNotice
                  item={BLOCK_REAPPROVAL} onApproveDevice={fn()} onViewDetails={setDetailItem}
                />
              }
            />
          </div>
          <SecurityBlockDetailsDialog
            open={Boolean(detailItem)} onOpenChange={(open) => { if (!open) setDetailItem(null) }}
            item={detailItem} defaultLogExpanded
            onOpenTrustedDevices={fn()} onRetrySending={fn()} onApproveDevice={fn()}
          />
        </div>
      </CommunityPreviewNavigation>
    </Fixtures>
  )
}

function PrivacyTrustedDevicesPreview() {
  const [tab, setTab] = useState<PrivacyTab>("devices")
  const [devices, setDevices] = useState(SAMPLE_DEVICES)
  const [blocks, setBlocks] = useState<readonly OwnerSecurityBlockItem[]>(RECENT_BLOCKS)
  const [detailItem, setDetailItem] = useState<OwnerSecurityBlockItem | null>(null)

  return (
    <div data-alook="security-trusted-devices-preview" className="flex min-h-screen w-full flex-col bg-background">
      <PrivacyPageShell
        activeTab={tab} onTabChange={setTab} onBack={fn()} showMobileHeader securityBlockCount={blocks.length}
        filtersContent={<div className="text-sm text-muted-foreground">Local filters</div>}
        triggersContent={<div className="text-sm text-muted-foreground">Local triggers</div>}
        visibilityContent={<div className="text-sm text-muted-foreground">Bot visibility</div>}
        devicesContent={
          <TrustedDevicesSection
            primaryDevice={{ deviceLabel: "MacBook Pro", current: true }}
            trustedDevices={devices} viewerRole="mobile_or_web"
            onRemoveDevice={(id) => setDevices((prev) => prev.filter((d) => d.deviceKeyId !== id))}
            securityBlocks={blocks} defaultExpandedSecurityBlockId="blk-rec-01"
            onClearSecurityBlocks={() => setBlocks([])}
            onJumpToSecurityBlock={fn()} onApproveSecurityBlockDevice={fn()}
            onViewSecurityBlockDetails={setDetailItem}
          />
        }
      />
      <SecurityBlockDetailsDialog
        open={Boolean(detailItem)} onOpenChange={(open) => { if (!open) setDetailItem(null) }}
        item={detailItem} defaultLogExpanded
        onOpenTrustedDevices={fn()} onRetrySending={fn()} onApproveDevice={fn()}
      />
    </div>
  )
}

function DetailsDialogPreview() {
  const [open, setOpen] = useState(true)
  return (
    <div data-alook="security-details-dialog-preview" className="flex min-h-screen w-full flex-col bg-background">
      <SecurityBlockDetailsDialog
        open={open} onOpenChange={setOpen}
        item={{ ...BLOCK_UNEXPECTED, machineLabel: "Alex’s MacBook Pro" }}
        defaultLogExpanded onOpenTrustedDevices={fn()} onRetrySending={fn()} onApproveDevice={fn()}
      />
    </div>
  )
}

const meta: Meta = {
  title: "Web/Business/Owner Security Block Alerts",
  tags: ["ai-generated"],
  parameters: { layout: "fullscreen" },
}

export default meta
type Story = StoryObj

export const ChatInlineAfter: Story = {
  globals: { theme: "light" },
  render: () => <ChatSurfacePreview />,
}

export const ChatInlineAfterDark: Story = {
  globals: { theme: "dark" },
  render: () => <ChatSurfacePreview />,
}

export const ChatInlineMobile: Story = {
  globals: { theme: "light", viewport: { value: "mobile1" } },
  render: () => <ChatSurfacePreview />,
  play: async ({ canvasElement }) => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    await waitFor(async () => {
      await expect(canvasElement.querySelectorAll('[data-slot="owner-message-blocked-notice"]').length).toBe(2)
      await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
    })
  },
}

export const TrustedDevicesAfter: Story = {
  globals: { theme: "light" },
  render: () => <PrivacyTrustedDevicesPreview />,
}

export const TrustedDevicesAfterDark: Story = {
  globals: { theme: "dark" },
  render: () => <PrivacyTrustedDevicesPreview />,
}

export const TrustedDevicesMobile: Story = {
  globals: { theme: "light", viewport: { value: "mobile1" } },
  render: () => <PrivacyTrustedDevicesPreview />,
  play: async ({ canvasElement }) => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    await waitFor(async () => {
      const rowActions = [...canvasElement.querySelectorAll('[data-slot="security-block-actions"]')]
      await expect(rowActions.length).toBe(3)
      for (const box of rowActions) await expect(box.querySelectorAll("button").length).toBe(1)
      await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
    })
  },
}

export const DetailsDialogLight: Story = {
  globals: { theme: "light" },
  render: () => <DetailsDialogPreview />,
}

export const DetailsDialogDark: Story = {
  globals: { theme: "dark" },
  render: () => <DetailsDialogPreview />,
}

export const DetailsDialogMobile: Story = {
  globals: { theme: "light", viewport: { value: "mobile1" } },
  render: () => <DetailsDialogPreview />,
  play: async () => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    await waitFor(async () => {
      await expect(document.querySelector('[data-testid="security-block-details-dialog"]')).not.toBeNull()
      await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth)
    })
  },
}
