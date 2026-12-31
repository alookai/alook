import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, waitFor } from "storybook/test"
import { buildDecisionCardEmbed, DecisionCardInputSchema } from "@alook/shared"
import { BusinessFixtures } from "../../preview/business-fixtures"
import { UserBarExtensionSlot } from "@/components/community/shell/user-bar/user-bar-extension-slot"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import { InboxPopover, type InboxTab } from "@/components/community/shell/inbox/community-inbox-popover"
import { InboxMessagePreview, InboxTodoReferenceRow } from "@/components/community/shell/inbox/inbox-message-preview"
import { QuickSwitcherPalette } from "@/components/community/shell/quick-switcher-dialog-content"
import { ImageLightbox } from "@/components/community/messages/media/image-lightbox"
import { Message } from "@/components/community/messages/message"
import type { InboxTodo, Mention, UnreadDm, UnreadServer } from "@/lib/community/models/inbox"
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

function makeBotMemoryDmCard({
  id, label, channelId, botId, botName, discriminator, seq, createdAt, unreadCount, sections, experiences, extraMessage,
}: {
  id: "memory-only" | "memory-mixed"
  label: string
  channelId: string
  botId: string
  botName: string
  discriminator: string
  seq: number
  createdAt: string
  unreadCount: number
  sections: NonNullable<NonNullable<Mention["m"]["botMemoryUpdate"]>["sections"]>
  experiences?: NonNullable<Mention["m"]["botMemoryUpdate"]>["experiences"]
  extraMessage?: { id: string; seq: number; createdAt: string; content: string }
}) {
  const addedLines = sections.reduce((sum, s) => sum + s.changes.filter((c) => c.op === "added").length, 0)
  const removedLines = sections.reduce((sum, s) => sum + s.changes.filter((c) => c.op === "removed").length, 0)
  const mentions: Mention[] = [
    {
      id: `sb-${id}-1`, server: "", channel: botName, channelId,
      m: {
        id: `sb-${id}-msg-1`, seq, type: "chat", authorId: botId, authorName: botName, createdAt, content: "Updated memory",
        botMemoryUpdate: { kind: "bot_memory_updated", version: 1, botId, eventId: `ev-sb-${id}-1`, occurredAt: createdAt, memoryChanged: true, addedLines, removedLines, sections, ...(experiences ? { experiences } : {}) },
      },
    },
    ...(extraMessage ? [{ id: `sb-${id}-2`, server: "", channel: botName, channelId, m: { ...extraMessage, type: "chat" as const, authorId: botId, authorName: botName } }] : []),
  ]
  const dm: UnreadDm = {
    channelId, kind: "dm", otherUserId: botId, otherUserName: botName, otherUserDiscriminator: discriminator,
    otherUserAvatar: `avatar:beam:${botId}`, otherUserAvatarVersion: 0,
    lastMessageAt: extraMessage?.createdAt ?? createdAt, lastUnreadSeq: extraMessage?.seq ?? seq, unreadCount,
  }
  return { id, label, dm, mentions }
}

const MEMORY_DM_CARDS = [
  makeBotMemoryDmCard({
    id: "memory-only", label: "Bot DM · Memory only (auto-expanded, 2-line clamp)",
    channelId: "sb-dm-bot-memory-only", botId: "demo-evan", botName: "Evan You", discriminator: "6524",
    seq: 32, createdAt: "2026-12-19T13:20:00.000Z", unreadCount: 1,
    sections: [{
      section: "Red Lines",
      changes: [
        { op: "removed", text: "- **Legacy diff layout**: previously expanded every multi-sentence line inside `MemoryUpdateEditorialBody` without clamping, so long policy entries referencing `/workspace/alook/src/web/src/components/community/messages/muted-system-event.tsx` stretched Inbox cards vertically past the fold." },
        { op: "added", text: "- **2-line diff clamp**: clamp each `+` / `−` memory diff line with `line-clamp-2` while preserving inline **bold** and `code` formatting, exposing full text on hover via `title`, and keeping zero horizontal overflow across Inbox popover and full DM widths." },
        { op: "added", text: "- Keep normal Bot DM channel views collapsed by default." },
      ],
    }],
    experiences: [{ path: "experiences/community-chat-and-inbox.md", op: "modified" }, { path: "experiences/design-system-and-copy.md", op: "added" }],
  }),
  makeBotMemoryDmCard({
    id: "memory-mixed", label: "Bot DM · Memory + chat (collapsed by default)",
    channelId: "sb-dm-bot-memory-mixed", botId: "demo-alli", botName: "Alli", discriminator: "6011",
    seq: 41, createdAt: "2026-12-19T13:22:00.000Z", unreadCount: 2,
    sections: [{ section: "Rules", changes: [{ op: "added", text: "- Keep mixed Inbox Bot DM cards collapsed when regular chat replies are also unread." }] }],
    extraMessage: { id: "sb-mem-mixed-msg-2", seq: 42, createdAt: "2026-12-19T13:24:00.000Z", content: "Finished auditing the Inbox deck contrast and pushed the clean diff — ready for your quick visual pass." },
  }),
]

const DM_CHAT_MEMORY_MESSAGES: readonly RenderMsg[] = [
  {
    id: "sb-dm-chat-1", seq: 30, type: "chat", authorId: "demo-gus", authorName: "Gus",
    createdAt: "2026-12-19T13:18:00.000Z", content: "Remember to clamp long memory diff lines to 2 lines and keep Inbox cards crisp.", grouped: false,
  },
  {
    id: "sb-dm-chat-2", seq: 31, type: "chat", authorId: "demo-evan", authorName: "Evan You",
    createdAt: "2026-12-19T13:19:00.000Z", content: "Got it — saving that to memory and updating the component now.", grouped: false,
  },
  { ...MEMORY_DM_CARDS[0]!.mentions[0]!.m, id: "sb-dm-chat-mem-1", grouped: false },
  {
    id: "sb-dm-chat-mem-2", seq: 33, type: "chat", authorId: "demo-claudette", authorName: "Claudette",
    createdAt: "2026-12-19T13:21:00.000Z", content: "Updated notes", grouped: false,
    botMemoryUpdate: {
      kind: "bot_memory_updated", version: 1, botId: "demo-claudette", eventId: "ev-sb-dm-notes",
      occurredAt: "2026-12-19T13:21:00.000Z", memoryChanged: false, addedLines: 0, removedLines: 0,
      experiences: [{ path: "experiences/pr-delivery-and-release.md", op: "modified" }],
    },
  },
]

function InboxBotDmMemoryUpdateShowcase() {
  return (
    <div className="flex min-h-screen w-full items-center justify-center bg-background p-6">
      <div data-story-showcase="inbox-bot-dm-memory" className="flex flex-wrap items-end justify-center gap-6 bg-background p-4">
        <div className="flex w-105 max-w-full flex-col gap-2" data-story-card="dm-chat">
          <div className="px-1 text-xs font-medium text-muted-foreground">1:1 DM Chat (collapsed by default)</div>
          <div className="flex flex-col gap-2.5 rounded-3xl border border-border/60 bg-card px-4 py-4 shadow-sm">
            {DM_CHAT_MEMORY_MESSAGES.map((m) => (
              <Message key={m.id} m={m} readOnly />
            ))}
          </div>
        </div>
        {MEMORY_DM_CARDS.map((card) => (
          <div key={card.id} className="flex w-105 max-w-full flex-col gap-2" data-story-card={card.id}>
            <div className="px-8 text-xs font-medium text-muted-foreground">{card.label}</div>
            <InboxPopover
              surface="desktop" showBackdrop={false} unreads={[]} unreadDms={[card.dm]} mentions={card.mentions} marked={[]}
              viewerUserId="demo-gus" hasProjectedUnreads hasProjectedMentions={false}
              onOpenDm={fn()} onMarkChannelRead={fn()} onReplyChannel={fn()} onMarkAllRead={fn()}
            />
          </div>
        ))}
      </div>
    </div>
  )
}

async function assertInboxBotDmMemoryUpdateCards(canvasElement: HTMLElement, expectedTheme?: "dark") {
  if (expectedTheme) await expect(document.documentElement.getAttribute("data-tn-mode")).toBe(expectedTheme)
  const dmTriggers = Array.from(canvasElement.querySelectorAll('[data-story-card="dm-chat"] [data-slot="memory-update-trigger"]'))
  await expect(dmTriggers[0]?.textContent).toBe("Evan updated memory")
  await expect(dmTriggers[0]?.querySelector('[data-slot="memory-update-avatar"]')).not.toBeNull()
  await expect(dmTriggers[1]?.textContent).toBe("Claudette updated notes")
  await expect(dmTriggers[1]?.querySelector('[data-slot="memory-update-avatar"]')).not.toBeNull()
  const onlyRow = canvasElement.querySelector('[data-story-card="memory-only"] [data-private-system-event="memory"]')
  const mixedRow = canvasElement.querySelector('[data-story-card="memory-mixed"] [data-private-system-event="memory"]')
  await expect(onlyRow).toHaveAttribute("data-memory-update-expanded", "true")
  await expect(onlyRow?.querySelector('[data-slot="memory-update-trigger"]')?.textContent).toBe("Evan updated memory")
  await expect(onlyRow?.querySelector('[data-slot="memory-update-avatar"]')).not.toBeNull()
  await expect(mixedRow?.getAttribute("data-memory-update-expanded")).toBeNull()
  await expect(mixedRow?.querySelector('[data-slot="memory-update-trigger"]')?.textContent).toBe("Alli updated memory")
  await expect(mixedRow?.querySelector('[data-slot="memory-update-avatar"]')).not.toBeNull()
}

const meta = { title: "Web/Business/Shell details", tags: ["ai-generated"], decorators: [(Story) => <BusinessFixtures><Story /></BusinessFixtures>] } satisfies Meta
export default meta
type Story = StoryObj<typeof meta>
export const UserBarInboxExtension: Story = { render: () => <div className="max-w-sm"><UserBarExtensionSlot active="inbox" inbox={<EmptyInbox />} onDismiss={fn()} animate={false} /></div> }
export const UserBarUnread: Story = { render: () => <div className="max-w-72 p-4"><UserBar breakpoint="desktop" hasUnread user={{ id: "viewer-1", name: "Gus", avatar: "G", presence: "online" }} inbox={<EmptyInbox />} unreadCount={3} inboxOpen={false} onInboxOpenChange={fn()} onEditProfile={fn()} /></div> }
export const InboxTodoDesktop: Story = { render: () => <div className="p-4"><InteractiveTodoInbox surface="desktop" includeUnreads={false} /></div> }
async function assertInboxTodoHeaderGeometry(canvasElement: HTMLElement) {
  const prevFontSize = document.documentElement.style.fontSize
  document.documentElement.style.fontSize = "20px"
  try {
    await waitFor(async () => {
      const card = canvasElement.querySelector<HTMLElement>('[data-slot="inbox-deck-card"]:not([data-preview-only="true"])')
      if (!card) throw new Error("Waiting for active Inbox todo card")
      const header = card.querySelector<HTMLElement>("header")!
      const identity = header.querySelector<HTMLElement>('[data-slot="badge"]')!
      const dismiss = card.querySelector<HTMLElement>('[data-testid^="community-inbox-todo-dismiss-"]')
      const avatar = identity.querySelector<HTMLElement>(
        '[data-slot="server-icon"], [data-slot="avatar"], [data-slot="group-dm-avatar"]',
      )
      await expect(dismiss).not.toBeNull()
      await expect(avatar).not.toBeNull()
      await expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1)
      await expect(identity.getBoundingClientRect().right).toBeLessThanOrEqual(
        dismiss!.getBoundingClientRect().left + 1,
      )
      const avRect = avatar!.getBoundingClientRect()
      await expect(avRect.width).toBeGreaterThanOrEqual(31)
      await expect(Math.abs(avRect.width - avRect.height)).toBeLessThanOrEqual(1)
    })
  } finally {
    document.documentElement.style.fontSize = prevFontSize
  }
}

export const InboxTodoMobile: Story = {
  render: () => <div className="p-3"><InteractiveTodoInbox surface="mobile" includeUnreads={false} /></div>,
  play: async ({ canvasElement }) => assertInboxTodoHeaderGeometry(canvasElement),
}
export const InboxUnreadsDesktop: Story = { render: () => <div className="p-4"><InteractiveTodoInbox surface="desktop" /></div> }
export const InboxUnreadsMobile: Story = { render: () => <div className="p-3"><InteractiveTodoInbox surface="mobile" /></div> }
export const InboxBotDmMemoryUpdateLight: Story = {
  parameters: { layout: "fullscreen" },
  render: () => <InboxBotDmMemoryUpdateShowcase />,
  play: async ({ canvasElement }) => assertInboxBotDmMemoryUpdateCards(canvasElement),
}
export const InboxBotDmMemoryUpdateDark: Story = {
  globals: { theme: "dark" },
  parameters: { layout: "fullscreen" },
  render: () => <InboxBotDmMemoryUpdateShowcase />,
  play: async ({ canvasElement }) => assertInboxBotDmMemoryUpdateCards(canvasElement, "dark"),
}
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
