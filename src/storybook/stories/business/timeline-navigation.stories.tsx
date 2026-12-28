import { useCallback, useMemo, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, waitFor } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { CommunityPreviewProfileOwner } from "@/stores/community/profile-preview"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { DesktopChatPane } from "@/components/community/shell/desktop-tabs/desktop-chat-pane"
import { useOpenDesktopPane } from "@/contexts/community/desktop-pane-context"
import { MessageList } from "@/components/community/messages/list/message-list"
import { Composer } from "@/components/community/messages/composer/composer"
import {
  ConversationFooterShell,
  ConversationFooterSlotProvider,
} from "@/components/community/messages/composer/conversation-footer-shell"
import { TaskDetailSheet } from "@/components/community/tasks/task-detail-sheet"
import { AppSurface } from "@/components/ui/app-surface"
import { DEMO_CHANNELS, DEMO_PROFILES, DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import { formatTaskPlainText, type BotTask, type BotTaskDetailResponse } from "@/lib/community/models/bot-task"
import type { Msg } from "@/lib/community/models/message"
import type { CommunityProfile, Member } from "@/lib/community/models/people"

const STORY_PROFILES = new Map<string, CommunityProfile>([
  ...DEMO_PROFILES.entries(),
  ["story-viewer", { id: "story-viewer", name: "Maya", avatar: "avatar:beam:Maya", discriminator: "1001", presence: "online" }],
  ["story-alex", { id: "story-alex", name: "Alex", avatar: "avatar:beam:Alex", discriminator: "1002", presence: "online" }],
  ["story-sam", { id: "story-sam", name: "Sam", avatar: "avatar:beam:Sam", discriminator: "1003", presence: "online" }],
  ["story-jordan", { id: "story-jordan", name: "Jordan", avatar: "avatar:beam:Jordan", discriminator: "1004", presence: "online" }],
  ["story-priya", { id: "story-priya", name: "Priya", avatar: "avatar:beam:Priya", discriminator: "1005", presence: "online" }],
])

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
    id: "tl-4b",
    type: "chat",
    seq: 401,
    authorId: "story-priya",
    authorName: "Priya",
    content: "Hovering a long chain caps popover height around 420px and hides older middle replies first.",
    replyTo: {
      id: "tl-4",
      authorId: "story-jordan",
      authorName: "Jordan",
      text: "Path-compressed root lookup keeps the root tick locked...",
    },
    createdAt: mkTime(12),
  },
  {
    id: "tl-4c",
    type: "chat",
    seq: 402,
    authorId: "story-alex",
    authorName: "Alex",
    content: "Connected thread spine keeps opening, earlier-replies cue, and clickable latest replies cohesive.",
    replyTo: {
      id: "tl-4b",
      authorId: "story-priya",
      authorName: "Priya",
      text: "Hovering a long chain caps popover height around 420px...",
    },
    createdAt: mkTime(13),
  },
  {
    id: "tl-4d",
    type: "chat",
    seq: 403,
    authorId: "story-sam",
    authorName: "Sam",
    content: "Clicking any visible tail reply jumps straight to that exact reply while keeping the root tick active.",
    replyTo: {
      id: "tl-4c",
      authorId: "story-alex",
      authorName: "Alex",
      text: "Connected thread spine keeps opening, earlier-replies cue...",
    },
    createdAt: mkTime(14),
  },
  {
    id: "tl-4e",
    type: "chat",
    seq: 404,
    authorId: "story-viewer",
    authorName: "Maya",
    content: "Reusing MessageTaskPill directly beneath the owning message keeps zero divider lines across Light and Dark.",
    replyTo: {
      id: "tl-4d",
      authorId: "story-sam",
      authorName: "Sam",
      text: "Clicking any visible tail reply jumps straight to that exact reply...",
    },
    createdAt: mkTime(15),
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

const EXTRA_SCROLL_MESSAGES: Msg[] = Array.from({ length: 24 }, (_, i) => ({
  id: `tl-extra-${i + 1}`,
  type: "chat",
  seq: 11 + i,
  authorId: i === 6 ? "story-alex" : i === 12 ? "story-sam" : "story-viewer",
  authorName: i === 6 ? "Alex" : i === 12 ? "Sam" : "Maya",
  content: i === 5
    ? "Server daemon telemetry and latency breakdown\n\n\n\nEnd-to-end API timing\n\nAlso audit cold-open layout stability during message-chain folding and verify multi-line preview cards truncate cleanly with an ellipsis instead of slicing text."
    : i === 6
      ? "Located the `activeId` eviction path in `sampleTimelineAnchors` — wiring hover bridge and `line-clamp-3` next."
      : `Scroll checkpoint #${i + 1}: verifying stable timeline rail sampling and zero layout shift across long conversation windows.`,
  ...(i === 6 ? {
    replyTo: {
      id: "tl-extra-6",
      authorId: "story-viewer",
      authorName: "Maya",
      text: "Server daemon telemetry and latency breakdown",
    },
  } : {}),
  createdAt: mkTime(55 + i * 4),
}))

const TIMELINE_ALL_MESSAGES: Msg[] = [
  ...TIMELINE_CHANNEL_MESSAGES,
  ...EXTRA_SCROLL_MESSAGES,
]

const mkParticipant = (botId: string, botName: string, status: BotTask["status"], latestNote: string, createdAt: string, updatedAt: string, blockedBy?: BotTask["blockedBy"]) => ({
  botId, botName, botAvatar: `avatar:beam:${botName}`, status, latestNote, ...(blockedBy ? { blockedBy } : {}), createdAt, updatedAt,
})

const TIMELINE_TASKS: BotTask[] = [
  {
    id: "tl-extra-6", messageId: "tl-extra-6", channelId: "story-timeline-general", channelName: "design-review",
    serverId: "demo-studio", serverName: "Studio", messageSeq: 16,
    title: "Server daemon telemetry & Timeline hover preview polish", status: "blocked",
    latestNote: "Light and dark previews are ready — waiting for visual sign-off before running full CI.",
    blockedBy: [{ id: "demo-gus", name: "Lin", avatar: "/landing/people/lin.webp" }],
    createdAt: mkTime(76), updatedAt: mkTime(118),
    participants: [
      mkParticipant("tb-mira", "Mira", "blocked", "Light and dark previews are ready — waiting for visual sign-off before running full CI.", mkTime(76), mkTime(118), [{ id: "demo-gus", name: "Lin", avatar: "/landing/people/lin.webp" }]),
      mkParticipant("tb-sam", "Sam", "done", "Verified scroll-invariant tick sampling across 400 messages.", mkTime(80), mkTime(102)),
    ],
  },
  {
    id: "tl-extra-13", messageId: "tl-extra-13", channelId: "story-timeline-general", channelName: "design-review",
    serverId: "demo-studio", serverName: "Studio", messageSeq: 23,
    title: "Profile cold-open fold split latency", status: "running",
    latestNote: "Measuring warm-cache initial tail paint in Chromium", createdAt: mkTime(104), updatedAt: mkTime(122),
    participants: [mkParticipant("tb-sam", "Sam", "running", "Measuring warm-cache initial tail paint in Chromium", mkTime(104), mkTime(122))],
  },
  {
    id: "tl-6", messageId: "tl-6", channelId: "story-timeline-general", channelName: "design-review",
    serverId: "demo-studio", serverName: "Studio", messageSeq: 6,
    title: "Scroll budget & virtualization audit", status: "done",
    latestNote: "Verified 0px shift on split-pane width resize", createdAt: mkTime(22), updatedAt: mkTime(38),
    participants: [mkParticipant("tb-mira", "Mira", "done", "Verified 0px shift on split-pane width resize", mkTime(22), mkTime(38))],
  },
]

const TIMELINE_TASKS_BY_MESSAGE_ID = new Map(TIMELINE_TASKS.map((t) => [t.messageId, t]))

function previewTaskDetailFor(task: BotTask): BotTaskDetailResponse {
  return {
    task,
    sourceMessage: TIMELINE_ALL_MESSAGES.find((m) => m.id === task.messageId) ?? TIMELINE_ALL_MESSAGES[0]!,
    replies: TIMELINE_ALL_MESSAGES.filter((m) => m.replyTo?.id === task.messageId),
    events: [
      { id: `${task.id}-e1`, botId: "tb-mira", botName: "Mira", botAvatar: "avatar:beam:Mira", kind: "marked", note: "Started auditing Timeline dot stability and hover preview cards.", createdAt: mkTime(78) },
      { id: `${task.id}-e2`, botId: "tb-mira", botName: "Mira", botAvatar: "avatar:beam:Mira", kind: "progress", note: "Switched TimelinePreviewCard to lightweight React.memo + line-clamp-3.", createdAt: mkTime(95) },
      { id: `${task.id}-e3`, botId: "tb-mira", botName: "Mira", botAvatar: "avatar:beam:Mira", kind: "blocked", note: task.latestNote, blockedBy: task.blockedBy, createdAt: mkTime(118) },
    ],
    canReply: true,
  }
}

function DesktopTimelinePaneContent({ onOpenedTask }: { onOpenedTask: (taskId: string) => void }) {
  const openDesktopPane = useOpenDesktopPane()
  const handleOpenTask = useCallback((task: BotTask) => {
    onOpenedTask(task.id)
    openDesktopPane?.({
      key: `task:${task.id}`,
      title: formatTaskPlainText(task.title, task.participants.map((p) => p.botName)),
      icon: "tasks",
      body: (dismiss) => (
        <TaskDetailSheet
          messageId={task.messageId}
          previewData={previewTaskDetailFor(task)}
          previewMembers={MEMBERS}
          previewViewer={{ id: "story-viewer", name: "Maya", avatar: "avatar:beam:Maya" }}
          open
          embedded
          onOpenChange={(next) => { if (!next) dismiss() }}
        />
      ),
    })
  }, [onOpenedTask, openDesktopPane])

  return (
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
              messages={TIMELINE_ALL_MESSAGES}
              viewerUserId="story-viewer"
              historyStartKnown
              tasksByMessageId={TIMELINE_TASKS_BY_MESSAGE_ID}
              onOpenTask={handleOpenTask}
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
  )
}

function DesktopChannelTimelineScene() {
  const [serverId, setServerId] = useState(DEMO_SERVERS[0]!.id)
  const [channelId, setChannelId] = useState("demo-design-review")
  const [openedTaskId, setOpenedTaskId] = useState<string | null>(null)
  const handleOpenedTask = useMemo(() => (id: string) => setOpenedTaskId(id), [])

  return (
    <CommunityPreviewProfileOwner profiles={STORY_PROFILES}>
      <div
        data-last-opened-task-id={openedTaskId ?? undefined}
        className="flex h-screen w-full gap-1.5 overflow-hidden bg-(--app-frame) p-1.5"
      >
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
        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <DesktopChatPane slotId="timeline-story">
            <DesktopTimelinePaneContent onOpenedTask={handleOpenedTask} />
          </DesktopChatPane>
        </div>
      </div>
    </CommunityPreviewProfileOwner>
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
