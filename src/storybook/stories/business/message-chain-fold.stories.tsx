import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { MessageList } from "@/components/community/messages/list/message-list"
import { MessageChainFoldRow } from "@/components/community/messages/message-chain-fold-row"
import { Composer } from "@/components/community/messages/composer/composer"
import {
  ConversationFooterShell,
  ConversationFooterSlotProvider,
} from "@/components/community/messages/composer/conversation-footer-shell"
import { AppearanceSettings } from "@/components/community/settings/appearance-settings"
import { InboxMessagePreview } from "@/components/community/shell/inbox/inbox-message-preview"
import { AppSurface } from "@/components/ui/app-surface"
import { DEMO_CHANNELS, DEMO_PROFILES, DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import { flattenMessageItems, type FlatItem } from "@/lib/community/messages/message-list-items"
import type { Msg } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"

const MEMBERS: Member[] = [...DEMO_PROFILES.values()].map((person) => ({
  id: person.id,
  userId: person.id,
  name: person.name!,
  avatar: person.avatar!,
  avatarVersion: 0,
  discriminator: person.discriminator ?? "",
  status: person.presence ?? "online",
  sub: person.aboutMe ?? "",
  role: person.id === "demo-gus" ? "owner" : "member",
}))

function atSeconds(offsetSeconds: number): string {
  return new Date(Date.UTC(2026, 11, 22, 10, 12, 0) + offsetSeconds * 1000).toISOString()
}

// Two concurrent discussions (Topic A & Topic B) whose contiguous bursts fold in place
// with zero timeline reordering, partitioned by `buildMessageTimeline().rootByMessageId`:
//   Topic A (root `topic-a-root`, Gus):  A1 -> A2 (Alli) -> A3 (Claudette) -> A4 (Claudette) -> A5 (Alli conclusion)
//   Topic B (root `topic-b-root`, Tracy): B1 -> B2 (Maya) -> B3 (Maya) -> B4 (Maya conclusion)
const INTERLEAVED_TWO_TOPIC_MESSAGES: Msg[] = [
  {
    id: "topic-a-root",
    type: "chat",
    seq: 1,
    authorId: "demo-gus",
    authorName: "Gus",
    content: "Can you fix the 390px overflow in the export dialog and check dark mode contrast?",
    createdAt: atSeconds(0),
  },
  {
    id: "topic-b-root",
    type: "chat",
    seq: 2,
    authorId: "demo-tracy",
    authorName: "Tracy",
    content: "In parallel, can someone refresh the mobile screenshots in the release notes draft?",
    createdAt: atSeconds(9),
  },
  {
    id: "topic-a-step-1",
    type: "chat",
    seq: 3,
    authorId: "demo-alli",
    authorName: "Alli",
    replyTo: {
      id: "topic-a-root",
      authorId: "demo-gus",
      authorName: "Gus",
      text: "Can you fix the 390px overflow in the export dialog and check dark mode contrast?",
    },
    content: "Checked `export-sheet.tsx` — the footer kept fixed `min-w-44` buttons on one row.",
    createdAt: atSeconds(22),
  },
  {
    id: "topic-a-step-2",
    type: "chat",
    seq: 4,
    authorId: "demo-claudette",
    authorName: "Claudette",
    replyTo: {
      id: "topic-a-step-1",
      authorId: "demo-alli",
      authorName: "Alli",
      text: "Checked export-sheet.tsx — the footer kept fixed min-w-44 buttons on one row.",
    },
    content: "Switched the footer to a responsive stack below `640px` with `44px` touch targets.",
    createdAt: atSeconds(31),
  },
  {
    id: "topic-a-step-3",
    type: "chat",
    seq: 5,
    authorId: "demo-claudette",
    authorName: "Claudette",
    replyTo: {
      id: "topic-a-step-2",
      authorId: "demo-claudette",
      authorName: "Claudette",
      text: "Switched the footer to a responsive stack below 640px with 44px touch targets.",
    },
    content: "Verified dark mode tokens (`--surface-raised` and `--tn-line`) — both clear WCAG AA.",
    createdAt: atSeconds(40),
  },
  {
    id: "topic-a-final",
    type: "chat",
    seq: 6,
    authorId: "demo-alli",
    authorName: "Alli",
    replyTo: {
      id: "topic-a-step-3",
      authorId: "demo-claudette",
      authorName: "Claudette",
      text: "Verified dark mode tokens (--surface-raised and --tn-line) — both clear WCAG AA.",
    },
    content: "Fixed the 390px overflow in the export sheet and verified Light & Dark contrast. Ready for a quick look.",
    createdAt: atSeconds(48),
  },
  {
    id: "topic-b-step-1",
    type: "chat",
    seq: 7,
    authorId: "demo-maya",
    authorName: "Maya",
    replyTo: {
      id: "topic-b-root",
      authorId: "demo-tracy",
      authorName: "Tracy",
      text: "In parallel, can someone refresh the mobile screenshots in the release notes draft?",
    },
    content: "Audited the release notes draft — found two outdated mobile captures in section 2.",
    createdAt: atSeconds(56),
  },
  {
    id: "topic-b-step-2",
    type: "chat",
    seq: 8,
    authorId: "demo-maya",
    authorName: "Maya",
    replyTo: {
      id: "topic-b-step-1",
      authorId: "demo-maya",
      authorName: "Maya",
      text: "Audited the release notes draft — found two outdated mobile captures in section 2.",
    },
    content: "Captured fresh 390px light and dark previews and updated their alt descriptions.",
    createdAt: atSeconds(64),
  },
  {
    id: "topic-b-final",
    type: "chat",
    seq: 9,
    authorId: "demo-maya",
    authorName: "Maya",
    replyTo: {
      id: "topic-b-step-2",
      authorId: "demo-maya",
      authorName: "Maya",
      text: "Captured fresh 390px light and dark previews and updated their alt descriptions.",
    },
    content: "Release notes are updated with the new 390px mobile captures — ready whenever you want to publish.",
    createdAt: atSeconds(70),
  },
]

const MID_THREAD_HUMAN_SPLIT_MESSAGES: Msg[] = [
  {
    id: "split-root",
    type: "chat",
    seq: 1,
    authorId: "demo-gus",
    authorName: "Gus",
    content: "Can you fix the 390px overflow in the export sheet and check dark mode contrast?",
    createdAt: atSeconds(0),
  },
  {
    id: "split-b1",
    type: "chat",
    seq: 2,
    authorId: "demo-alli",
    authorName: "Alli",
    replyTo: { id: "split-root", authorId: "demo-gus", authorName: "Gus", text: "Can you fix the 390px overflow in the export sheet and check dark mode contrast?" },
    content: "Checked `export-sheet.tsx` — footer buttons kept a fixed `min-w-44` row.",
    createdAt: atSeconds(15),
  },
  {
    id: "split-b2",
    type: "chat",
    seq: 3,
    authorId: "demo-claudette",
    authorName: "Claudette",
    replyTo: { id: "split-b1", authorId: "demo-alli", authorName: "Alli", text: "Checked export-sheet.tsx — footer buttons kept a fixed min-w-44 row." },
    content: "Switched the footer to a responsive stack below `640px` with `44px` touch targets.",
    createdAt: atSeconds(28),
  },
  {
    id: "split-b3",
    type: "chat",
    seq: 4,
    authorId: "demo-alli",
    authorName: "Alli",
    replyTo: { id: "split-b2", authorId: "demo-claudette", authorName: "Claudette", text: "Switched the footer to a responsive stack below 640px with 44px touch targets." },
    content: "Export sheet overflow is fixed on desktop and mobile. Want us to check Inbox cards too?",
    createdAt: atSeconds(42),
  },
  {
    id: "split-h1",
    type: "chat",
    seq: 5,
    authorId: "demo-gus",
    authorName: "Gus",
    replyTo: { id: "split-b3", authorId: "demo-alli", authorName: "Alli", text: "Export sheet overflow is fixed on desktop and mobile. Want us to check Inbox cards too?" },
    content: "Yes — also align the Inbox card connectors to 32px avatars and check dark mode rails.",
    createdAt: atSeconds(58),
  },
  {
    id: "split-b4",
    type: "chat",
    seq: 6,
    authorId: "demo-claudette",
    authorName: "Claudette",
    replyTo: { id: "split-h1", authorId: "demo-gus", authorName: "Gus", text: "Yes — also align the Inbox card connectors to 32px avatars and check dark mode rails." },
    content: "Aligned `InboxUnreadMessages` to `avatarSize=32` (`left: 15px`) and bridged `gap-1` from one side only.",
    createdAt: atSeconds(72),
  },
  {
    id: "split-b5",
    type: "chat",
    seq: 7,
    authorId: "demo-maya",
    authorName: "Maya",
    replyTo: { id: "split-b4", authorId: "demo-claudette", authorName: "Claudette", text: "Aligned InboxUnreadMessages to avatarSize=32 (left: 15px) and bridged gap-1 from one side only." },
    content: "Switched connector and rail tokens to opaque `--chain-rail` (`alpha = 1`) across Light and Dark.",
    createdAt: atSeconds(86),
  },
  {
    id: "split-b6",
    type: "chat",
    seq: 8,
    authorId: "demo-alli",
    authorName: "Alli",
    replyTo: { id: "split-b5", authorId: "demo-maya", authorName: "Maya", text: "Switched connector and rail tokens to opaque --chain-rail (alpha = 1) across Light and Dark." },
    content: "Inbox cards are wired with 32px avatar alignment and zero dark-mode rail overlap dots — ready for review.",
    createdAt: atSeconds(100),
  },
]

function ChannelPane({
  paneId,
  channelId,
  messages,
  label,
  showComposer = true,
  isMobile = false,
  className,
}: {
  paneId: string
  channelId: string
  messages: Msg[]
  label?: string
  showComposer?: boolean
  isMobile?: boolean
  className?: string
}) {
  return (
    <div data-testid={paneId} className={className ?? "flex min-h-0 min-w-0 flex-1 flex-col gap-1.5"}>
      {label ? (
        <div className="px-1 text-xs font-medium text-muted-foreground">
          {label}
        </div>
      ) : null}
      <AppSurface className={isMobile
        ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        : "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-(--shell-radius) border border-border/50"
      }>
        <ChannelHeader
          channel="design-review"
          kind="text"
          rightPanel={null}
          onToggle={fn()}
          onSetNotifLevel={fn()}
        />
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <ConversationFooterSlotProvider reserveAccessorySlot={showComposer}>
            <div data-slot="community-message-list-clip" className="relative z-1 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <MessageList
                channelId={channelId}
                channel="design-review"
                messages={messages}
                viewerUserId="demo-gus"
                historyStartKnown
                onOpenThread={fn()}
                onReply={fn()}
                onCopy={fn()}
              />
            </div>
            {showComposer ? (
              <ConversationFooterShell className="relative z-1">
                <Composer
                  channel="design-review"
                  context="channel"
                  members={MEMBERS}
                  sendContract="accepted"
                  autoFocus={false}
                  onAcceptSend={() => true}
                />
              </ConversationFooterShell>
            ) : null}
          </ConversationFooterSlotProvider>
        </div>
      </AppSurface>
    </div>
  )
}

function DesktopLightSideBySideScene() {
  const [serverId, setServerId] = useState(DEMO_SERVERS[0]!.id)
  const [channelId, setChannelId] = useState("demo-design-review")

  return (
    <div className="flex h-screen w-full gap-2 overflow-hidden bg-(--app-frame) p-2">
      <div className="hidden w-14 shrink-0 overflow-hidden lg:block">
        <ServerRail
          servers={DEMO_SERVERS}
          folders={[]}
          activeServerId={serverId}
          view="server"
          bottomInset={0}
          onHome={fn()}
          onServer={fn()}
          onServerNavigate={setServerId}
        />
      </div>
      <div className="hidden w-56 shrink-0 overflow-hidden rounded-(--shell-radius) bg-sidebar lg:block">
        <ChannelSidebarTreeOwner
          scopeKey={`chain-fold-story:${serverId}`}
          categories={DEMO_CHANNELS[serverId] ?? []}
          serverName="Studio"
          activeChannel={channelId}
          setActiveChannel={setChannelId}
          isAdmin
          currentUserId="demo-gus"
          serverId={serverId}
          onOpenSettings={fn()}
          onCreateChannel={fn()}
          onCreateCategory={fn()}
          onUpdateCategory={fn()}
        />
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 gap-2">
        <ChannelPane
          paneId="chain-fold-pane-collapsed"
          channelId="story-chain-fold-light-collapsed"
          messages={INTERLEAVED_TWO_TOPIC_MESSAGES}
          label="Collapsed (2 concurrent topics separated by root)"
        />
        <ChannelPane
          paneId="chain-fold-pane-expanded"
          channelId="story-chain-fold-light-expanded"
          messages={INTERLEAVED_TWO_TOPIC_MESSAGES}
          label="Topic A expanded (Topic B stays collapsed)"
          className="hidden min-h-0 min-w-0 flex-1 flex-col gap-1.5 md:flex"
        />
      </div>
    </div>
  )
}

function DesktopDarkWithPreferenceScene() {
  return (
    <div className="flex h-screen w-full gap-2.5 overflow-hidden bg-(--app-frame) p-2.5">
      <ChannelPane
        paneId="chain-fold-pane-collapsed"
        channelId="story-chain-fold-dark-collapsed"
        messages={INTERLEAVED_TWO_TOPIC_MESSAGES}
        label="Collapsed (2 concurrent topics)"
      />
      <ChannelPane
        paneId="chain-fold-pane-expanded"
        channelId="story-chain-fold-dark-expanded"
        messages={INTERLEAVED_TWO_TOPIC_MESSAGES}
        label="Topic A expanded (Topic B collapsed)"
        className="hidden min-h-0 min-w-0 flex-1 flex-col gap-1.5 md:flex"
      />
      <div className="hidden w-92 shrink-0 flex-col gap-1.5 lg:flex">
        <div className="px-1 text-xs font-medium text-muted-foreground">
          User Settings → Appearance
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-(--shell-radius) border border-border/50 bg-(--settings-frame) p-5">
          <div className="mb-5 border-b border-border/60 pb-3">
            <h2 className="text-base font-semibold tracking-tight text-foreground">Appearance</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              Personal display preferences saved locally for your account.
            </p>
          </div>
          <AppearanceSettings />
        </div>
      </div>
    </div>
  )
}

function InboxCardPreviewPane({
  label,
  defaultExpanded,
}: {
  label: string
  defaultExpanded: boolean
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => (defaultExpanded ? new Set(["topic-a-step-1"]) : new Set()),
  )
  const botIds = new Set(["demo-alli", "demo-claudette", "demo-maya"])
  const items = flattenMessageItems(
    INTERLEAVED_TWO_TOPIC_MESSAGES,
    undefined,
    false,
    false,
    false,
    "demo-gus",
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    true,
    { enabled: true, botAuthorIds: botIds, expandedGroups: expanded },
  ).filter(
    (item): item is Extract<FlatItem, { kind: "message" | "message_chain_fold" }> =>
      item.kind === "message" || item.kind === "message_chain_fold",
  )

  return (
    <div className="flex w-full max-w-108 flex-col gap-1.5">
      <div className="px-1 text-xs font-medium text-muted-foreground">{label}</div>
      <div className="flex flex-col overflow-hidden rounded-3xl border border-border/60 bg-card p-4 shadow-(--e1)">
        <div className="mb-2 flex items-center justify-between border-b border-border/50 pb-2 text-xs font-semibold text-foreground">
          <span># design-review</span>
          <span className="font-normal text-muted-foreground">Inbox card (32px avatars)</span>
        </div>
        <div data-slot="inbox-card-messages" className="flex min-w-0 flex-col gap-1">
          {items.map((item, index) => (
            item.kind === "message_chain_fold" ? (
              <div
                key={item.key}
                data-message-controls=""
                className="flow-root min-w-0"
                style={{ paddingBlock: `${index === 0 ? 8 : (item.paddingTop ?? 6)}px 0px` }}
              >
                <MessageChainFoldRow
                  count={item.count}
                  expanded={item.expanded}
                  participants={item.participants}
                  replyTo={item.replyTo}
                  avatarSize={32}
                  groupId={item.groupId}
                  memberIds={item.memberIds}
                  onToggleGroup={(groupId) => {
                    setExpanded((prev) => (prev.has(groupId) ? new Set() : new Set([groupId])))
                  }}
                  onJumpTo={fn()}
                />
              </div>
            ) : (
              <InboxMessagePreview
                key={item.key}
                rowKey={item.key}
                message={item.m}
                first={index === 0}
                viewerUserId="demo-gus"
                chainRole={item.chainRole}
                paddingTop={item.paddingTop}
                paddingBottom={item.paddingBottom}
              />
            )
          ))}
        </div>
      </div>
    </div>
  )
}

function InboxCardComparisonScene() {
  return (
    <div className="flex min-h-screen w-full flex-col items-center justify-center gap-4 bg-(--app-frame) p-4 lg:flex-row lg:items-start">
      <InboxCardPreviewPane label="Inbox card — Collapsed" defaultExpanded={false} />
      <InboxCardPreviewPane label="Inbox card — Topic A expanded" defaultExpanded={true} />
    </div>
  )
}

function MobileChannelScene({ channelId }: { channelId: string }) {
  return (
    <div className="flex h-screen w-full overflow-hidden bg-background">
      <ChannelPane
        paneId="chain-fold-pane-mobile"
        channelId={channelId}
        messages={INTERLEAVED_TWO_TOPIC_MESSAGES}
        isMobile
      />
    </div>
  )
}

const meta = {
  title: "Web/Business/Message chain fold",
  component: MessageChainFoldRow,
  tags: ["ai-generated"],
  parameters: { layout: "fullscreen" },
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
} satisfies Meta<typeof MessageChainFoldRow>

export default meta
type Story = StoryObj<typeof meta>

const STORY_ARGS = {
  count: 3,
  expanded: false,
  participants: [{ id: "demo-alli", name: "Alli" }],
  groupId: "topic-a-step-1",
  onToggleGroup: fn(),
}

export const DesktopLightComparison: Story = {
  args: STORY_ARGS,
  render: () => <DesktopLightSideBySideScene />,
}

export const DesktopDarkWithPreference: Story = {
  args: STORY_ARGS,
  globals: { theme: "dark" },
  render: () => <DesktopDarkWithPreferenceScene />,
}

export const MobileLightChannel: Story = {
  args: STORY_ARGS,
  render: () => <MobileChannelScene channelId="story-chain-fold-mobile-light" />,
}

export const MobileDarkChannel: Story = {
  args: STORY_ARGS,
  globals: { theme: "dark" },
  render: () => <MobileChannelScene channelId="story-chain-fold-mobile-dark" />,
}

export const InboxCardComparison: Story = {
  args: STORY_ARGS,
  render: () => <InboxCardComparisonScene />,
}

export const AppearancePreference: Story = {
  args: STORY_ARGS,
  render: () => (
    <div className="flex min-h-screen w-full items-center justify-center bg-(--app-frame) p-6">
      <div className="flex w-full max-w-92 flex-col overflow-hidden rounded-(--shell-radius) border border-border/50 bg-(--settings-frame) p-5">
        <div className="mb-5 border-b border-border/60 pb-3">
          <h2 className="text-base font-semibold tracking-tight text-foreground">Appearance</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Personal display preferences saved locally for your account.
          </p>
        </div>
        <AppearanceSettings />
      </div>
    </div>
  ),
}

export const MidThreadHumanSplit: Story = {
  args: STORY_ARGS,
  render: () => (
    <div className="flex h-screen w-full gap-2.5 overflow-hidden bg-(--app-frame) p-2.5">
      <ChannelPane
        paneId="chain-fold-split-pane"
        channelId="story-chain-fold-human-split"
        messages={MID_THREAD_HUMAN_SPLIT_MESSAGES}
        label="Upper (B1+B2 -> B3) & Lower (B4+B5 -> B6) folded around mid-thread human reply"
      />
    </div>
  ),
}
