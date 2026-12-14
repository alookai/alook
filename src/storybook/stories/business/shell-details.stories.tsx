import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { buildDecisionCardEmbed, DecisionCardInputSchema } from "@alook/shared"
import { BusinessFixtures } from "../../preview/business-fixtures"
import { ProfileRunningBotsCardView } from "@/components/community/social/profile-running-bots-card"
import { UserBarExtensionSlot } from "@/components/community/shell/user-bar/user-bar-extension-slot"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import { InboxPopover, type InboxTab } from "@/components/community/shell/inbox/community-inbox-popover"
import { InboxMessagePreview, InboxTodoReferenceRow } from "@/components/community/shell/inbox/inbox-message-preview"
import { QuickSwitcherPalette } from "@/components/community/shell/quick-switcher-dialog-content"
import { ImageLightbox } from "@/components/community/messages/media/image-lightbox"
import type { InboxTodo, UnreadDm, UnreadServer } from "@/lib/community/models/inbox"
import type { ImagePreview, RenderMsg } from "@/lib/community/models/message"
import { ComposerPreview } from "@/components/community/messages/composer/composer-preview"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { MessageListSkeleton } from "@/components/community/messages/list/message-list-view"

function EmptyInbox() { return <InboxPopover unreads={[]} unreadDms={[]} mentions={[]} marked={[]} hasProjectedUnreads={false} hasProjectedMentions={false} /> }

function createSampleTodos(): InboxTodo[] {
  const channelCard = buildDecisionCardEmbed(
    DecisionCardInputSchema.parse({
      summary: "Confirm Inbox Todo visual polish before opening the PR",
      questions: [
        {
          id: "layout",
          header: "Layout",
          question: "How should question cards sit inside the Inbox Todo stream?",
          options: [
            { id: "frameless", label: "Frameless floating stickers", description: "Compact source header above each wavy sticker card", recommended: true },
            { id: "boxed", label: "Inside InboxCard boxes", description: "Wrap each sticker inside a bordered card container" },
          ],
        },
        {
          id: "read",
          header: "Read state",
          question: "When a channel has two unread questions, what happens after answering the first?",
          options: [
            { id: "keep", label: "Keep second unread", description: "Only advance lastReadSeq once no unread peer messages remain", recommended: true },
            { id: "clear", label: "Mark whole channel read", description: "Clear all unread messages in that channel immediately" },
          ],
        },
      ],
    }),
    [{ userId: "viewer-1", handle: "gus#1813" }],
  )
  const dmCard = buildDecisionCardEmbed(
    DecisionCardInputSchema.parse({
      summary: "Pick staging deploy window for v0.1.71",
      questions: [
        {
          id: "window",
          header: "Deploy",
          question: "Should we deploy web + ws-do to staging tonight?",
          options: [
            { id: "tonight", label: "Deploy tonight", description: "Right after PR #1384 merges", recommended: true },
            { id: "morning", label: "Tomorrow morning", description: "Batch with daemon release" },
          ],
        },
      ],
    }),
    [{ userId: "viewer-1", handle: "gus#1813" }],
  )
  return [
    {
      id: "question:todo-1",
      messageId: "todo-1",
      channelId: "ch-gus-issues",
      serverId: "srv-alook",
      server: "Alook",
      channel: "gus-issues",
      parentChannelId: null,
      createdAt: "2026-11-21T07:10:00.000Z",
      m: {
        id: "todo-1",
        type: "question",
        seq: 260,
        authorId: "bot-evan",
        authorName: "Evan You",
        createdAt: "2026-11-21T07:10:00.000Z",
        content: "Confirm Inbox Todo visual polish before opening the PR",
        decisionCard: channelCard,
      },
    },
    {
      id: "question:todo-2",
      messageId: "todo-2",
      channelId: "dm-cecilia",
      serverId: null,
      server: "Cecilia",
      channel: "Cecilia",
      parentChannelId: null,
      createdAt: "2026-11-21T06:45:00.000Z",
      m: {
        id: "todo-2",
        type: "question",
        seq: 18,
        authorId: "bot-cecilia",
        authorName: "Cecilia",
        createdAt: "2026-11-21T06:45:00.000Z",
        content: "Pick staging deploy window for v0.1.71",
        decisionCard: dmCard,
      },
    },
  ]
}

const SAMPLE_UNREADS: UnreadServer[] = [
  {
    serverId: "srv-alook",
    serverName: "Alook",
    channels: [
      {
        channelId: "ch-gus-uiux",
        channelName: "gus-uiux",
        type: "text",
        lastMessageAt: "2026-11-24T05:10:00.000Z",
        lastUnreadSeq: 3781,
        unreadCount: 1,
        mentionCount: 0,
        hasDirectUnread: true,
        children: [],
      },
      {
        channelId: "ch-gus-issues",
        channelName: "gus-issues",
        type: "text",
        lastMessageAt: "2026-11-24T05:05:00.000Z",
        lastUnreadSeq: 412,
        unreadCount: 12,
        mentionCount: 1,
        hasDirectUnread: true,
        children: [],
      },
      {
        channelId: "ch-release-ops",
        channelName: "release-ops",
        type: "text",
        lastMessageAt: "2026-11-24T04:55:00.000Z",
        lastUnreadSeq: 920,
        unreadCount: 128,
        mentionCount: 0,
        hasDirectUnread: true,
        children: [],
      },
    ],
  },
]

const SAMPLE_UNREAD_DMS: UnreadDm[] = [
  {
    channelId: "dm-alli",
    otherUserId: "demo-alli",
    otherUserName: "Alli",
    otherUserDiscriminator: "6011",
    otherUserAvatar: "A",
    otherUserAvatarVersion: 0,
    unreadCount: 2,
    lastUnreadSeq: 12,
    lastMessageAt: "2026-11-24T05:12:00.000Z",
  },
]

const SAMPLE_UNREAD_MESSAGES: Record<string, RenderMsg[]> = {
  "dm-alli": [
    {
      id: "sb-dm-1",
      type: "chat",
      seq: 11,
      authorId: "demo-alli",
      authorName: "Alli",
      createdAt: "2026-11-24T05:11:00.000Z",
      content: "Removed the hardcoded 40px reply gutter when avatars are hidden.",
      grouped: false,
      replyTo: {
        id: "sb-dm-0",
        authorName: "gus",
        text: "Check whether reply previews align flush inside Inbox DM cards.",
      },
    },
    {
      id: "sb-dm-2",
      type: "chat",
      seq: 12,
      authorId: "demo-alli",
      authorName: "Alli",
      createdAt: "2026-11-24T05:12:00.000Z",
      content: "Also matched 32px compact channel avatars so both DM and channel cards line up.",
      grouped: true,
    },
  ],
  "ch-gus-uiux": [
    {
      id: "sb-uiux-1",
      type: "chat",
      seq: 3781,
      authorId: "demo-alli",
      authorName: "Alli",
      createdAt: "2026-11-24T05:10:00.000Z",
      content: "Fanned unread card stack is ready for mobile and desktop review.",
      grouped: false,
      attachments: [
        {
          id: "sb-uiux-img-1",
          kind: "image",
          name: "continuity.webp",
          url: "/landing/posters/continuity.webp",
          thumbnailUrl: "/landing/posters/continuity.webp",
          width: 1200,
          height: 900,
        },
      ],
    },
  ],
  "ch-gus-issues": [
    {
      id: "todo-1",
      type: "question",
      seq: 410,
      authorId: "demo-evan",
      authorName: "Evan You",
      createdAt: "2026-11-24T05:03:00.000Z",
      content: "Confirm Inbox Todo visual polish before opening the PR",
      grouped: false,
      decisionCard: buildDecisionCardEmbed(
        DecisionCardInputSchema.parse({
          summary: "Confirm Inbox Todo visual polish before opening the PR",
          questions: [{
            id: "layout",
            question: "How should question cards sit inside the Inbox Todo stream?",
            options: [
              { id: "frameless", label: "Frameless floating stickers", recommended: true },
              { id: "boxed", label: "Inside InboxCard boxes" },
            ],
          }],
        }),
        [{ userId: "viewer-1", handle: "gus#1813" }],
      ),
    },
    {
      id: "sb-issues-1",
      type: "chat",
      seq: 411,
      authorId: "demo-evan",
      authorName: "Evan You",
      createdAt: "2026-11-24T05:04:00.000Z",
      content: "Locked horizontal swipe gestures so diagonal swipes stay flat.",
      grouped: false,
    },
    {
      id: "sb-issues-2",
      type: "chat",
      seq: 412,
      authorId: "demo-shelly",
      authorName: "Shelly",
      createdAt: "2026-11-24T05:05:00.000Z",
      content: "Verified card scrolling and bottom dot scrubbing on iPhone SE.",
      grouped: false,
    },
  ],
  "ch-release-ops": [
    {
      id: "sb-ops-1",
      type: "chat",
      seq: 920,
      authorId: "demo-cecilia",
      authorName: "Cecilia",
      createdAt: "2026-11-24T04:55:00.000Z",
      content: "All CI shards are green and staging preview is live.",
      grouped: false,
    },
  ],
}

function InteractiveTodoInbox({ surface, includeUnreads = true }: { surface: "desktop" | "mobile"; includeUnreads?: boolean }) {
  const [tab, setTab] = useState<InboxTab>("unreads")
  const [todos, setTodos] = useState<InboxTodo[]>(createSampleTodos)
  const [preview, setPreview] = useState<ImagePreview | null>(null)
  return (
    <>
      <div
        className={surface === "desktop"
          ? "w-120 overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-lg"
          : "h-140 w-full max-w-90 overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-lg"}
      >
        <InboxPopover
          surface={surface}
          activeTab={tab}
          onActiveTabChange={setTab}
          unreads={includeUnreads ? SAMPLE_UNREADS : []}
          unreadDms={includeUnreads ? SAMPLE_UNREAD_DMS : []}
          mentions={[]}
          todos={todos}
          marked={[]}
          viewerUserId="viewer-1"
          hasProjectedUnreads={includeUnreads}
          hasProjectedMentions={false}
          onPreviewImage={setPreview}
          renderUnreadMessages={({ channelId, continuation, activeTodosByMessageId, onSelectTodo, onPreviewImage }) => (
            <div data-slot="inbox-card-messages" className="flex min-w-0 flex-col gap-1">
              {(SAMPLE_UNREAD_MESSAGES[channelId] ?? []).map((message, index) => {
                const activeTodo = message.decisionCard ? activeTodosByMessageId?.get(message.id) : undefined
                if (activeTodo) {
                  return <InboxTodoReferenceRow key={message.id} todo={activeTodo} onSelect={onSelectTodo} first={index === 0} />
                }
                return (
                  <InboxMessagePreview
                    key={message.id}
                    message={message}
                    continuation={continuation}
                    first={index === 0}
                    viewerUserId="viewer-1"
                    onPreviewImage={onPreviewImage}
                  />
                )
              })}
            </div>
          )}
          onOpenChannel={fn()}
          onMarkChannelRead={fn()}
          onReplyChannel={fn()}
          onOpenTodo={fn()}
          onDismissTodo={(todo) => {
            setTodos((current) => current.filter((item) => item.messageId !== todo.messageId))
          }}
          onMarkAllRead={fn()}
          onSubmitTodo={async (todo) => {
            setTodos((current) => current.filter((item) => item.messageId !== todo.messageId))
            return { replyToId: todo.messageId }
          }}
          onReplyTodo={async (todo) => {
            setTodos((current) => current.filter((item) => item.messageId !== todo.messageId))
            return { replyToId: todo.messageId }
          }}
        />
      </div>
      <ImageLightbox image={preview} onClose={() => setPreview(null)} />
    </>
  )
}

const meta = { title: "Web/Business/Shell details", tags: ["ai-generated"], decorators: [(Story) => <BusinessFixtures><Story /></BusinessFixtures>] } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>
export const RunningBots: Story = { render: () => <div className="max-w-sm"><ProfileRunningBotsCardView runningBots={[{ id: "demo-alli", name: "Alli", image: "avatar:beam:demo-alli", activityEmoji: "💻", activityText: "Reviewing the project" }]} onOpenBotAudit={fn()} /></div> }
export const UserBarInboxExtension: Story = { render: () => <div className="max-w-sm"><UserBarExtensionSlot active="inbox" inbox={<EmptyInbox />} update={null} eligibleMachines={[]} onDismiss={fn()} onRequestUpdate={fn()} animate={false} /></div> }
export const UserBarUnread: Story = { render: () => <div className="max-w-72 p-4"><UserBar breakpoint="desktop" hasUnread user={{ id: "viewer-1", name: "Gus", avatar: "G", presence: "online" }} inbox={<EmptyInbox />} unreadCount={3} inboxOpen={false} onInboxOpenChange={fn()} onEditProfile={fn()} /></div> }
export const InboxTodoDesktop: Story = { render: () => <div className="p-4"><InteractiveTodoInbox surface="desktop" includeUnreads={false} /></div> }
export const InboxTodoMobile: Story = { render: () => <div className="p-3"><InteractiveTodoInbox surface="mobile" includeUnreads={false} /></div> }
export const InboxUnreadsDesktop: Story = { render: () => <div className="p-4"><InteractiveTodoInbox surface="desktop" /></div> }
export const InboxUnreadsMobile: Story = { render: () => <div className="p-3"><InteractiveTodoInbox surface="mobile" /></div> }
export const ChannelFrame: Story = { render: () => <div className="flex h-128 flex-col"><ChannelHeader channel="general" kind="text" rightPanel={null} onToggle={fn()} /><div className="flex min-h-0 flex-1 flex-col"><MessageListSkeleton /><ComposerPreview /></div></div> }
export const QuickSwitcher: Story = {
  render: () => (
    <QuickSwitcherPalette
      items={[
        { id: "ch:general", kind: "channel", label: "general", subtitle: "Alook", href: "/c/channels/s1/c1", serverId: "srv-alook", serverInitial: "A" },
        { id: "ch:design-crit", kind: "channel", label: "design-crit", subtitle: "Alook", href: "/c/channels/s1/c5", serverId: "srv-alook", serverInitial: "A" },
        { id: "ch:studio-general", kind: "channel", label: "general", subtitle: "Studio", href: "/c/channels/s2/c4", serverId: "srv-studio", serverInitial: "S" },
        { id: "ch:issues", kind: "forum", label: "issues", subtitle: "Alook", href: "/c/channels/s1/c2", serverId: "srv-alook", serverInitial: "A" },
        { id: "th:spotlight", kind: "thread", label: "Spotlight search & motion spec", subtitle: "Alook", parentChannelName: "issues", href: "/c/channels/s1/t1", serverId: "srv-alook", serverInitial: "A" },
        { id: "dm:maya", kind: "dm", label: "Maya", href: "/c/me/dm1", keywords: "Maya#1042 @Maya#1042", avatar: "avatar:beam:demo-maya", avatarSeed: "demo-maya" },
        { id: "dm:noah", kind: "dm", label: "Noah", href: "/c/me/dm2", keywords: "Noah#2088 @Noah#2088", avatar: "avatar:beam:demo-noah", avatarSeed: "demo-noah" },
        { id: "server:alook", kind: "server", label: "Alook", href: "/c/channels/s1", keywords: "Alook#0001", serverId: "srv-alook", serverInitial: "A" },
        { id: "server:studio", kind: "server", label: "Studio", href: "/c/channels/s2", keywords: "Studio#1024", serverId: "srv-studio", serverInitial: "S" },
        { id: "home:friends", kind: "home", label: "Friends", href: "/c/me" },
        { id: "home:machines", kind: "home", label: "Machines", href: "/c/me/machines" },
      ]}
      onSelect={fn()}
      onClose={fn()}
    />
  ),
}
