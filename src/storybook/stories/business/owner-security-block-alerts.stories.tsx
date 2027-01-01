import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { useState } from "react"
import { fn } from "storybook/test"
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
import { ShieldAlert } from "../../../web/src/components/icons/lucide"
import { Button } from "../../../web/src/components/ui/button"
import { Card } from "../../../web/src/components/ui/card"
import type { TrustedDeviceItem } from "../../../web/src/hooks/community/use-owner-security-inventory"
import type { RenderMsg } from "../../../web/src/lib/community/models/message"
import type { PrivacyTab } from "../../../web/src/lib/community/navigation/community-route"

const ALEX_AVATAR = DEMO_MESSAGES["demo-general"][0]?.authorAvatar
const MIRA_AVATAR = DEMO_MESSAGES["demo-general"][1]?.authorAvatar ?? ALEX_AVATAR
const NOW_MS = Date.now()

const BLOCK_UNEXPECTED: OwnerSecurityBlockItem = {
  eventId: "blk-chat-01",
  occurredAt: NOW_MS - 2 * 60_000,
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

const BLOCK_REAPPROVAL: OwnerSecurityBlockItem = {
  eventId: "blk-chat-02",
  occurredAt: NOW_MS - 60_000,
  machineId: "cm_macbook_1",
  machineLabel: "MacBook Pro",
  category: "message",
  hint: "device_reapproval",
  count: 1,
  referenceId: "blk_4c9e02",
  targetLabel: "Chat message · #release-ops",
  channelRef: "/Acme#1024/release-ops",
  messageSeq: 143,
}

const RECENT_BLOCKS: readonly OwnerSecurityBlockItem[] = [
  {
    eventId: "blk-rec-01",
    occurredAt: NOW_MS - 2 * 60_000,
    machineId: "cm_macbook_1",
    machineLabel: "MacBook Pro",
    category: "message",
    hint: "unexpected",
    count: 1,
    referenceId: "blk_7f2a01",
    targetLabel: "Chat message · #release-ops",
    channelRef: "/Acme#1024/release-ops",
    messageSeq: 142,
  },
  {
    eventId: "blk-rec-02",
    occurredAt: NOW_MS - 14 * 60_000,
    machineId: "cm_macbook_1",
    machineLabel: "MacBook Pro",
    category: "schedule",
    hint: "clock_or_sync",
    count: 2,
    referenceId: "blk_9d1402",
    targetLabel: "Schedule · Daily digest",
  },
  {
    eventId: "blk-rec-03",
    occurredAt: NOW_MS - 60 * 60_000,
    machineId: "cm_studio_1",
    machineLabel: "Mac Studio",
    category: "bot_settings",
    hint: "device_reapproval",
    count: 1,
    referenceId: "blk_3a8b03",
    targetLabel: "Bot settings · Mira",
  },
]

const SAMPLE_DEVICES: readonly TrustedDeviceItem[] = [
  {
    deviceKeyId: "k-iphone-01",
    deviceLabel: "Safari on iPhone",
    kind: "phone",
    lastUsedLabel: "Last used 2h\u00A0ago",
  },
  {
    deviceKeyId: "k-ipad-02",
    deviceLabel: "Chrome on iPad",
    kind: "browser",
    lastUsedLabel: "Last used 3d\u00A0ago",
    needsUpdate: true,
  },
]

const CHAT_MESSAGES: readonly RenderMsg[] = [
  {
    id: "sec-msg-1",
    seq: 141,
    type: "chat",
    grouped: false,
    authorId: "bot-mira",
    authorName: "Mira",
    authorAvatar: MIRA_AVATAR,
    content: "Ready to wrap up the release notes whenever you give the go-ahead.",
    createdAt: "2027-01-01T06:21:00.000Z",
  },
  {
    id: "sec-msg-2",
    seq: 142,
    type: "chat",
    grouped: false,
    authorId: "user-alex",
    authorName: "Alex",
    authorAvatar: ALEX_AVATAR,
    content: "@Mira go ahead and publish the changelog draft, then pause the 09:00 digest for today.",
    createdAt: "2027-01-01T06:24:00.000Z",
  },
  {
    id: "sec-msg-3",
    seq: 143,
    type: "chat",
    grouped: false,
    authorId: "user-alex",
    authorName: "Alex",
    authorAvatar: ALEX_AVATAR,
    content: "@Mira also update the mobile release banner before noon.",
    createdAt: "2027-01-01T06:26:00.000Z",
  },
]

function SecurityBlockToastPreview({ onView }: { onView: () => void }) {
  return (
    <div
      role="status"
      data-slot="message-notification"
      data-type="warning"
      className="pointer-events-auto w-full max-w-md"
    >
      <Card surface="sticker" size="sm" className="gap-0 py-0">
        <div
          className={
            "grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 px-3.5 py-3 "
            + "sm:gap-x-3 sm:px-4 sm:py-3.5"
          }
        >
          <span
            aria-hidden="true"
            data-slot="message-notification-icon"
            className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-warning/15 text-warning"
          >
            <ShieldAlert className="size-4.5" />
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <p className="text-sm font-medium leading-snug text-foreground tabular-nums">
              Security check blocked 2 requests
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              <span className="font-medium text-foreground/85">MacBook Pro</span>
              {" blocked a schedule update and 1 chat message"}
            </p>
          </div>
          <Button type="button" variant="outline" size="sm" className="h-8 shrink-0 px-3" onClick={onView}>
            View log
          </Button>
        </div>
      </Card>
    </div>
  )
}

function ChatSurfacePreview({ after }: { after: boolean }) {
  const [detailItem, setDetailItem] = useState<OwnerSecurityBlockItem | null>(null)

  return (
    <Fixtures>
      <CommunityPreviewNavigation value={true}>
        <div
          data-alook="security-chat-preview"
          className="relative flex min-h-screen w-full flex-col bg-background"
        >
          {after ? (
            <div className="pointer-events-none flex justify-center px-4 pt-4 sm:justify-end sm:px-6 sm:pt-5">
              <SecurityBlockToastPreview onView={() => setDetailItem(BLOCK_UNEXPECTED)} />
            </div>
          ) : null}

          <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center gap-3 px-4 py-6 sm:px-6">
            <Message m={CHAT_MESSAGES[0]} readOnly viewerUserId="user-alex" />
            <Message
              m={CHAT_MESSAGES[1]}
              readOnly
              viewerUserId="user-alex"
              securityBlockNotice={
                after ? (
                  <OwnerMessageBlockedNotice
                    item={BLOCK_UNEXPECTED}
                    onRetry={fn()}
                    onViewDetails={(item) => setDetailItem(item)}
                  />
                ) : undefined
              }
            />
            <Message
              m={CHAT_MESSAGES[2]}
              readOnly
              viewerUserId="user-alex"
              securityBlockNotice={
                after ? (
                  <OwnerMessageBlockedNotice
                    item={BLOCK_REAPPROVAL}
                    onApproveDevice={fn()}
                    onViewDetails={(item) => setDetailItem(item)}
                  />
                ) : undefined
              }
            />
          </div>

          <SecurityBlockDetailsDialog
            open={Boolean(detailItem)}
            onOpenChange={(open) => {
              if (!open) setDetailItem(null)
            }}
            item={detailItem}
            defaultLogExpanded
            onOpenTrustedDevices={fn()}
            onRetrySending={fn()}
            onApproveDevice={fn()}
          />
        </div>
      </CommunityPreviewNavigation>
    </Fixtures>
  )
}

function PrivacyTrustedDevicesPreview({ after }: { after: boolean }) {
  const [tab, setTab] = useState<PrivacyTab>("devices")
  const [devices, setDevices] = useState(SAMPLE_DEVICES)
  const [blocks, setBlocks] = useState<readonly OwnerSecurityBlockItem[]>(after ? RECENT_BLOCKS : [])
  const [detailItem, setDetailItem] = useState<OwnerSecurityBlockItem | null>(null)

  return (
    <div
      data-alook="security-trusted-devices-preview"
      className="flex min-h-screen w-full flex-col bg-background"
    >
      <PrivacyPageShell
        activeTab={tab}
        onTabChange={setTab}
        onBack={fn()}
        showMobileHeader
        securityBlockCount={after ? blocks.length : 0}
        filtersContent={<div className="text-sm text-muted-foreground">Local filters</div>}
        triggersContent={<div className="text-sm text-muted-foreground">Local triggers</div>}
        visibilityContent={<div className="text-sm text-muted-foreground">Bot visibility</div>}
        devicesContent={(
          <TrustedDevicesSection
            primaryDevice={{ deviceLabel: "MacBook Pro", current: true }}
            trustedDevices={devices}
            viewerRole="main_computer"
            onRemoveDevice={(id) => setDevices((prev) => prev.filter((d) => d.deviceKeyId !== id))}
            securityBlocks={after ? blocks : undefined}
            defaultExpandedSecurityBlockId={after ? "blk-rec-01" : undefined}
            onClearSecurityBlocks={() => setBlocks([])}
            onJumpToSecurityBlock={fn()}
            onApproveSecurityBlockDevice={fn()}
            onViewSecurityBlockDetails={(item) => setDetailItem(item)}
          />
        )}
      />

      <SecurityBlockDetailsDialog
        open={Boolean(detailItem)}
        onOpenChange={(open) => {
          if (!open) setDetailItem(null)
        }}
        item={detailItem}
        defaultLogExpanded
        onOpenTrustedDevices={fn()}
        onRetrySending={fn()}
        onApproveDevice={fn()}
      />
    </div>
  )
}

function DetailsDialogPreview() {
  const [open, setOpen] = useState(true)
  const dialogItem: OwnerSecurityBlockItem = {
    ...BLOCK_UNEXPECTED,
    machineLabel: "Alex’s MacBook Pro",
  }

  return (
    <div
      data-alook="security-details-dialog-preview"
      className="flex min-h-screen w-full flex-col bg-background"
    >
      <PrivacyPageShell
        activeTab="devices"
        onTabChange={fn()}
        onBack={fn()}
        showMobileHeader
        securityBlockCount={RECENT_BLOCKS.length}
        filtersContent={<div />}
        triggersContent={<div />}
        visibilityContent={<div />}
        devicesContent={(
          <TrustedDevicesSection
            primaryDevice={{ deviceLabel: "Alex’s MacBook Pro", current: true }}
            trustedDevices={SAMPLE_DEVICES}
            viewerRole="main_computer"
            securityBlocks={RECENT_BLOCKS}
            defaultExpandedSecurityBlockId="blk-rec-01"
            onClearSecurityBlocks={fn()}
            onJumpToSecurityBlock={fn()}
            onApproveSecurityBlockDevice={fn()}
          />
        )}
      />
      <SecurityBlockDetailsDialog
        open={open}
        onOpenChange={setOpen}
        item={dialogItem}
        defaultLogExpanded
        onOpenTrustedDevices={fn()}
        onRetrySending={fn()}
        onApproveDevice={fn()}
      />
    </div>
  )
}

const meta: Meta = {
  title: "Web/Business/Owner Security Block Alerts",
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
  },
}

export default meta
type Story = StoryObj

export const ChatInlineBefore: Story = {
  globals: { theme: "light" },
  render: () => <ChatSurfacePreview after={false} />,
}

export const ChatInlineAfter: Story = {
  globals: { theme: "light" },
  render: () => <ChatSurfacePreview after={true} />,
}

export const ChatInlineBeforeDark: Story = {
  globals: { theme: "dark" },
  render: () => <ChatSurfacePreview after={false} />,
}

export const ChatInlineAfterDark: Story = {
  globals: { theme: "dark" },
  render: () => <ChatSurfacePreview after={true} />,
}

export const TrustedDevicesBefore: Story = {
  globals: { theme: "light" },
  render: () => <PrivacyTrustedDevicesPreview after={false} />,
}

export const TrustedDevicesAfter: Story = {
  globals: { theme: "light" },
  render: () => <PrivacyTrustedDevicesPreview after={true} />,
}

export const TrustedDevicesBeforeDark: Story = {
  globals: { theme: "dark" },
  render: () => <PrivacyTrustedDevicesPreview after={false} />,
}

export const TrustedDevicesAfterDark: Story = {
  globals: { theme: "dark" },
  render: () => <PrivacyTrustedDevicesPreview after={true} />,
}

export const DetailsDialogLight: Story = {
  globals: { theme: "light" },
  render: () => <DetailsDialogPreview />,
}

export const DetailsDialogDark: Story = {
  globals: { theme: "dark" },
  render: () => <DetailsDialogPreview />,
}
