import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, waitFor } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { MessageList } from "@/components/community/messages/list/message-list"
import { Composer } from "@/components/community/messages/composer/composer"
import {
  ConversationFooterShell,
  ConversationFooterSlotProvider,
} from "@/components/community/messages/composer/conversation-footer-shell"
import { AppSurface } from "@/components/ui/app-surface"
import { DEMO_CHANNELS, DEMO_PROFILES, DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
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

function mkTime(offsetMinutes: number): string {
  return new Date(Date.UTC(2026, 11, 21, 9, 0, 0) + offsetMinutes * 60_000).toISOString()
}

const TIMELINE_CHANNEL_MESSAGES: Msg[] = [
  {
    id: "tl-1",
    type: "chat",
    seq: 1,
    authorId: "story-viewer",
    authorName: "Maya",
    content: "Let us finalize **timeline navigation**: whisper-quiet right-edge hairline ticks, floating preview card on hover, and zero backend changes.",
    createdAt: mkTime(0),
  },
  {
    id: "tl-2",
    type: "chat",
    seq: 2,
    authorId: "story-alex",
    authorName: "Alex",
    content: "Mounting a slim `28px` flex sibling beside `ScrollAreaRoot` keeps full-width messages, hover toolbars, and the overlay scrollbar clear.",
    replyTo: {
      id: "tl-1",
      authorId: "story-viewer",
      authorName: "Maya",
      text: "Let us finalize timeline navigation: whisper-quiet right-edge hairline ticks...",
    },
    createdAt: mkTime(3),
  },
  {
    id: "tl-3",
    type: "chat",
    seq: 3,
    authorId: "story-sam",
    authorName: "Sam",
    content: "Rendering ticks at full `20px` width and animating strictly `scaleX` + `opacity` keeps hover transitions on the compositor.",
    replyTo: {
      id: "tl-2",
      authorId: "story-alex",
      authorName: "Alex",
      text: "Mounting a slim 28px flex sibling beside ScrollAreaRoot keeps full-width messages...",
    },
    createdAt: mkTime(7),
  },
  {
    id: "tl-4",
    type: "chat",
    seq: 4,
    authorId: "story-jordan",
    authorName: "Jordan",
    content: "Path-compressed root lookup keeps the root tick locked while scrolling into any nested reply.",
    replyTo: {
      id: "tl-3",
      authorId: "story-sam",
      authorName: "Sam",
      text: "Rendering ticks at full 20px width and animating strictly scaleX + opacity...",
    },
    createdAt: mkTime(11),
  },
  {
    id: "tl-5",
    type: "chat",
    seq: 5,
    authorId: "story-priya",
    authorName: "Priya",
    content: "Standalone messages from other members without quote replies or a thread stay out of the rail.",
    createdAt: mkTime(16),
  },
  {
    id: "tl-6",
    type: "chat",
    seq: 6,
    authorId: "story-priya",
    authorName: "Priya",
    content: "Opened a side thread to track virtualized scroll budgets across 400-message windows and split-pane resizes.",
    thread: {
      id: "th-scroll-budget",
      name: "Scroll budget & virtualization",
      messageCount: 6,
      lastReplyAt: mkTime(28),
      participants: [
        { id: "story-priya", name: "Priya", avatar: null, avatarVersion: 0 },
        { id: "story-sam", name: "Sam", avatar: null, avatarVersion: 0 },
        { id: "story-viewer", name: "Maya", avatar: null, avatarVersion: 0 },
      ],
      participantCount: 3,
    },
    createdAt: mkTime(21),
  },
  {
    id: "tl-7",
    type: "chat",
    seq: 7,
    authorId: "story-viewer",
    authorName: "Maya",
    content: "A standalone viewer message with zero replies still earns a tick and omits the footer cleanly.",
    createdAt: mkTime(32),
  },
  {
    id: "tl-8",
    type: "chat",
    seq: 8,
    authorId: "story-alex",
    authorName: "Alex",
    content: "Reviewing dark-mode surface contrast for the hover preview card — `#0d0d0d` raised surface with crisp rim.",
    thread: {
      id: "th-dark-contrast",
      name: "Dark surface contrast audit",
      messageCount: 4,
      lastReplyAt: mkTime(48),
      participants: [
        { id: "story-alex", name: "Alex", avatar: null, avatarVersion: 0 },
        { id: "story-viewer", name: "Maya", avatar: null, avatarVersion: 0 },
      ],
      participantCount: 2,
    },
    createdAt: mkTime(40),
  },
  {
    id: "tl-9",
    type: "chat",
    seq: 9,
    authorId: "story-jordan",
    authorName: "Jordan",
    content: "Inline replies and side-thread counts sum cleanly onto one unified anchor.",
    replyTo: {
      id: "tl-8",
      authorId: "story-alex",
      authorName: "Alex",
      text: "Reviewing dark-mode surface contrast for the hover preview card...",
    },
    createdAt: mkTime(45),
  },
  {
    id: "tl-10",
    type: "chat",
    seq: 10,
    authorId: "story-viewer",
    authorName: "Maya",
    content: "Verified light cream paper and dark obsidian surfaces — contrast clears 4.5:1 across root text and muted summary lines.",
    replyTo: {
      id: "tl-9",
      authorId: "story-jordan",
      authorName: "Jordan",
      text: "Inline replies and side-thread counts sum cleanly onto one unified anchor.",
    },
    createdAt: mkTime(50),
  },
]

function DesktopChannelTimelineScene() {
  const [serverId, setServerId] = useState(DEMO_SERVERS[0]!.id)
  const [channelId, setChannelId] = useState("demo-design-review")

  return (
    <div className="flex h-screen w-full gap-1.5 overflow-hidden bg-(--app-frame) p-1.5">
      <div className="w-14 shrink-0 overflow-hidden">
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
      <div className="w-60 shrink-0 overflow-hidden rounded-(--shell-radius) bg-sidebar">
        <ChannelSidebarTreeOwner
          scopeKey={`timeline-story:${serverId}`}
          categories={DEMO_CHANNELS[serverId] ?? []}
          serverName="Studio"
          activeChannel={channelId}
          setActiveChannel={setChannelId}
          isAdmin
          currentUserId="story-viewer"
          serverId={serverId}
          onOpenSettings={fn()}
          onCreateChannel={fn()}
          onCreateCategory={fn()}
          onUpdateCategory={fn()}
        />
      </div>
      <AppSurface className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-(--shell-radius)">
        <ChannelHeader
          channel="design-review"
          kind="text"
          rightPanel={null}
          onToggle={fn()}
          onSetNotifLevel={fn()}
        />
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <ConversationFooterSlotProvider reserveAccessorySlot>
            <div data-slot="community-message-list-clip" className="relative z-1 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <MessageList
                channelId="story-timeline-general"
                channel="design-review"
                messages={TIMELINE_CHANNEL_MESSAGES}
                viewerUserId="story-viewer"
                historyStartKnown
                onOpenThread={fn()}
                onReply={fn()}
                onCopy={fn()}
              />
            </div>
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
          </ConversationFooterSlotProvider>
        </div>
      </AppSurface>
    </div>
  )
}

function SplitAndNarrowScene() {
  return (
    <div className="flex h-screen w-full items-stretch gap-4 overflow-hidden bg-(--app-frame) p-4">
      <div className="flex min-h-0 flex-col gap-1.5" style={{ width: 620 }}>
        <div className="px-1 text-xs font-medium text-muted-foreground">
          Wide split pane — 620px (&gt;= 512px: Timeline rail active)
        </div>
        <AppSurface data-testid="timeline-wide-pane" className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-(--shell-radius) border border-border/60">
          <ChannelHeader
            channel="design-review"
            kind="text"
            rightPanel={null}
            onToggle={fn()}
            onSetNotifLevel={fn()}
          />
          <ConversationFooterSlotProvider reserveAccessorySlot>
            <div data-slot="community-message-list-clip" className="relative z-1 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <MessageList
                channelId="story-timeline-wide"
                channel="design-review"
                messages={TIMELINE_CHANNEL_MESSAGES}
                viewerUserId="story-viewer"
                historyStartKnown
                onOpenThread={fn()}
                onReply={fn()}
              />
            </div>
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
          </ConversationFooterSlotProvider>
        </AppSurface>
      </div>

      <div className="flex min-h-0 flex-col gap-1.5" style={{ width: 460 }}>
        <div className="px-1 text-xs font-medium text-muted-foreground">
          Narrow split pane — 460px (&lt; 512px: Timeline rail auto-hidden)
        </div>
        <AppSurface data-testid="timeline-narrow-pane" className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-(--shell-radius) border border-border/60">
          <ChannelHeader
            channel="design-review"
            kind="text"
            rightPanel={null}
            onToggle={fn()}
            onSetNotifLevel={fn()}
          />
          <ConversationFooterSlotProvider reserveAccessorySlot>
            <div data-slot="community-message-list-clip" className="relative z-1 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <MessageList
                channelId="story-timeline-narrow"
                channel="design-review"
                messages={TIMELINE_CHANNEL_MESSAGES}
                viewerUserId="story-viewer"
                historyStartKnown
                onOpenThread={fn()}
                onReply={fn()}
              />
            </div>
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
          </ConversationFooterSlotProvider>
        </AppSurface>
      </div>
    </div>
  )
}

const meta = {
  title: "Web/Business/Timeline navigation",
  tags: ["ai-generated"],
  parameters: { layout: "fullscreen" },
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const DesktopChannel: Story = {
  render: () => <DesktopChannelTimelineScene />,
}

export const DesktopChannelDark: Story = {
  globals: { theme: "dark" },
  render: () => <DesktopChannelTimelineScene />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(document.documentElement.classList.contains("dark") || Boolean(canvasElement.closest('[data-tn-mode="dark"]'))).toBe(true)
      await expect(canvasElement.querySelector('[data-slot="message-timeline-rail"]')).not.toBeNull()
    })
  },
}

export const SplitAndNarrow: Story = {
  render: () => <SplitAndNarrowScene />,
}
