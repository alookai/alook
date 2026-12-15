import { useMemo, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { http, HttpResponse } from "msw"
import {
  buildDecisionCardEmbed,
  DecisionCardInputSchema,
  type WorkProjectSummary,
  type WorkThreadSummary,
} from "@alook/shared"
import { AccountFixtures } from "../../preview/business-fixtures"
import { fixtureMachine } from "../../preview/machine-fixture"
import { readHandlers } from "../../preview/read-handlers"
import { CommunityShellLayout } from "@/components/community/shell/community-shell-layout"
import { createThemeScope } from "@/lib/theme/pack-contract"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { InboxDockTrigger } from "@/components/community/shell/inbox/inbox-dock-trigger"
import { InboxPopover, type InboxTab } from "@/components/community/shell/inbox/community-inbox-popover"
import { ForumPostItem } from "@/components/community/channels/forum/forum-post-item"
import { ForumPostListItem } from "@/components/community/channels/forum/forum-post-list"
import { COMMUNITY_USER_BAR_WITH_INBOX_HEIGHT } from "@/components/community/shell/shell-frame-geometry"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import { DmSidebar } from "@/components/community/channels/dm/dm-sidebar"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { WorkThreadsSidebar } from "@/components/community/work/work-threads-sidebar"
import { DmHeader } from "@/components/community/channels/dm/dm-header"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { MessageHeader } from "@/components/community/channels/message-header"
import { Avatar } from "@/components/community/community-avatar"
import { DEMO_CHANNELS, DEMO_DMS, DEMO_PROFILES, DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import type { InboxPinnedDm, InboxTodo, UnreadDm, UnreadServer } from "@/lib/community/models/inbox"
import type { ForumThread, RenderMsg } from "@/lib/community/models/message"
import { cn } from "@/lib/utils"
import type { Breakpoint } from "@/hooks/use-mobile"

function createSampleTodos(): InboxTodo[] {
  const card = buildDecisionCardEmbed(
    DecisionCardInputSchema.parse({
      summary: "Confirm Inbox dock & Server Rail DM badge polish",
      questions: [
        {
          id: "placement",
          header: "Placement",
          question: "Should Inbox live as a calm dedicated bar right above UserBar?",
          options: [
            { id: "above-user-bar", label: "Calm bar above UserBar", description: "Always visible, zero top-layout disruption, upward deck continuity", recommended: true },
            { id: "inside-user-bar", label: "Compact UserBar icon", description: "Keep tucked next to Settings" },
          ],
        },
      ],
    }),
    [{ userId: "demo-viewer", handle: "maya#1001" }],
  )
  return [
    {
      id: "question:todo-inbox-1",
      messageId: "todo-inbox-1",
      channelId: "ch-design-review",
      serverId: "demo-studio",
      server: "Alook",
      channel: "design-review",
      parentChannelId: null,
      createdAt: "2026-12-14T09:10:00.000Z",
      m: {
        id: "todo-inbox-1",
        type: "question",
        seq: 42,
        authorId: "demo-aria",
        authorName: "Aria",
        createdAt: "2026-12-14T09:10:00.000Z",
        content: "Confirm Inbox dock & Server Rail DM badge polish",
        decisionCard: card,
      },
    },
  ]
}

const SAMPLE_UNREADS: UnreadServer[] = [
  {
    serverId: "demo-studio",
    serverName: "Alook",
    channels: [
      {
        channelId: "ch-design-review",
        channelName: "design-review",
        type: "text",
        lastMessageAt: "2026-12-14T09:12:00.000Z",
        lastUnreadSeq: 43,
        unreadCount: 3,
        mentionCount: 1,
        hasDirectUnread: true,
        children: [],
      },
      {
        channelId: "ch-release-notes",
        channelName: "release-notes",
        type: "text",
        lastMessageAt: "2026-12-14T09:04:00.000Z",
        lastUnreadSeq: 18,
        unreadCount: 2,
        mentionCount: 0,
        hasDirectUnread: true,
        children: [],
      },
    ],
  },
]

const SAMPLE_FORUM_UNREADS: UnreadServer[] = [
  {
    serverId: "demo-studio",
    serverName: "Alook",
    channels: [
      {
        channelId: "ch-fixes",
        channelName: "fixes",
        type: "forum",
        lastMessageAt: "2026-12-14T09:14:00.000Z",
        lastUnreadSeq: 652,
        unreadCount: 3,
        mentionCount: 0,
        hasDirectUnread: true,
        children: [],
        forumOpeners: [
          {
            channelId: "post-active-652",
            channelName: "Improve keyboard navigation in stacked Inbox deck",
            type: "thread",
            lastMessageAt: "2026-12-14T09:14:00.000Z",
            mentionCount: 0,
            parentChannelId: "ch-fixes",
            openerMessageId: "op-652",
            openerSeq: 652,
            openerUnread: true,
          },
          {
            channelId: "post-archived-651",
            channelName: "Weekly release room recap",
            type: "thread",
            lastMessageAt: "2026-12-14T08:42:00.000Z",
            mentionCount: 0,
            parentChannelId: "ch-fixes",
            openerMessageId: "op-651",
            openerSeq: 651,
            openerUnread: true,
          },
          {
            channelId: "post-archived-649",
            channelName: "Audit archived forum post hydration and focus geometry on narrow mobile screens",
            type: "thread",
            lastMessageAt: "2026-12-14T07:15:00.000Z",
            mentionCount: 0,
            parentChannelId: "ch-fixes",
            openerMessageId: "op-649",
            openerSeq: 649,
            openerUnread: true,
          },
        ],
      },
      {
        channelId: "ch-design-review",
        channelName: "design-review",
        type: "text",
        lastMessageAt: "2026-12-14T09:04:00.000Z",
        lastUnreadSeq: 43,
        unreadCount: 1,
        mentionCount: 0,
        hasDirectUnread: true,
        children: [],
      },
    ],
  },
]

const SAMPLE_INBOX_FORUM_POSTS: ForumThread[] = (() => {
  const profiles = [...DEMO_PROFILES.values()]
  const authorA = profiles[0]
  const authorB = profiles[1] ?? authorA
  const authorC = profiles[2] ?? authorA
  const toParticipant = (profile: typeof authorA) => ({
    id: profile?.id ?? "demo-aria",
    name: profile?.name ?? "Aria",
    avatar: profile?.avatar ?? "A",
    avatarVersion: 0,
  })
  const now = Date.now()
  return [
    {
      id: "post-active-652",
      name: "Improve keyboard navigation in stacked Inbox deck",
      authorId: authorA?.id ?? "demo-gus",
      authorAvatar: authorA?.avatar ?? "G",
      authorAvatarVersion: 0,
      openerMessageId: "op-652",
      parentSeq: 652,
      archived: false,
      tags: ["inbox", "ui"],
      preview: "Keep card focus and swipe velocity consistent across desktop and narrow mobile panes.",
      parent: { authorId: authorA?.id, authorName: authorA?.name ?? "Gus", text: "Keep card focus and swipe velocity consistent across desktop and narrow mobile panes." },
      lastMessageAt: new Date(now - 5 * 60_000).toISOString(),
      messageCount: 5,
      participants: [authorA, authorB, authorC].filter(Boolean).map(toParticipant),
      participantCount: 3,
    },
    {
      id: "post-archived-651",
      name: "Weekly release room recap",
      authorId: authorB?.id ?? "demo-shelly",
      authorAvatar: authorB?.avatar ?? "S",
      authorAvatarVersion: 0,
      openerMessageId: "op-651",
      parentSeq: 651,
      archived: true,
      tags: ["release", "archived"],
      preview: "Shipped the unified Inbox dock and frameless dialogs across desktop and mobile.",
      parent: { authorId: authorB?.id, authorName: authorB?.name ?? "Shelly", text: "Shipped the unified Inbox dock and frameless dialogs across desktop and mobile." },
      lastMessageAt: new Date(now - 42 * 60_000).toISOString(),
      messageCount: 4,
      participants: [authorB, authorC].filter(Boolean).map(toParticipant),
      participantCount: 2,
    },
    {
      id: "post-archived-649",
      name: "Audit archived forum post hydration and focus geometry on narrow mobile screens",
      authorId: authorC?.id ?? "demo-alli",
      authorAvatar: authorC?.avatar ?? "A",
      authorAvatarVersion: 0,
      openerMessageId: "op-649",
      parentSeq: 649,
      archived: true,
      tags: ["bug", "mobile", "archived"],
      preview: "Verified live entry proof and zero sidebar leakage when archived posts stay unread.",
      parent: { authorId: authorC?.id, authorName: authorC?.name ?? "Alli", text: "Verified live entry proof and zero sidebar leakage when archived posts stay unread." },
      lastMessageAt: new Date(now - 3 * 3600_000).toISOString(),
      messageCount: 7,
      participants: profiles.slice(0, 4).map(toParticipant),
      participantCount: 4,
    },
  ]
})()

const SAMPLE_UNREAD_DMS: UnreadDm[] = [
  {
    channelId: "dm-aria",
    otherUserId: "demo-aria",
    otherUserName: "Aria",
    otherUserDiscriminator: "1024",
    otherUserAvatar: "avatar:beam:Aria",
    otherUserAvatarVersion: 0,
    unreadCount: 3,
    lastUnreadSeq: 12,
    lastMessageAt: "2026-12-14T09:14:00.000Z",
  },
  {
    channelId: "dm-liam",
    otherUserId: "demo-liam",
    otherUserName: "Liam",
    otherUserDiscriminator: "2048",
    otherUserAvatar: "avatar:beam:Liam",
    otherUserAvatarVersion: 0,
    unreadCount: 2,
    lastUnreadSeq: 8,
    lastMessageAt: "2026-12-14T09:08:00.000Z",
  },
]

const SAMPLE_INBOX_MESSAGES: Record<string, RenderMsg[]> = {
  "dm-aria": [
    {
      id: "msg-dm-1",
      type: "chat",
      seq: 11,
      authorId: "demo-aria",
      authorName: "Aria",
      createdAt: "2026-12-14T09:12:00.000Z",
      content: "Server Rail Home DM badge is wired directly to attentionScopes with 99+ cap.",
      grouped: false,
    },
    {
      id: "msg-dm-2",
      type: "chat",
      seq: 12,
      authorId: "demo-aria",
      authorName: "Aria",
      createdAt: "2026-12-14T09:14:00.000Z",
      content: "Ready for full-surface desktop and mobile review whenever you are.",
      grouped: true,
    },
  ],
  "ch-design-review": [
    {
      id: "msg-ch-1",
      type: "chat",
      seq: 43,
      authorId: "demo-noah",
      authorName: "Noah",
      createdAt: "2026-12-14T09:12:00.000Z",
      content: "Unified bottom-left Inbox dock keeps top headers aligned across every workspace.",
      grouped: false,
    },
  ],
}

const SAMPLE_MAIN_MESSAGES = [
  {
    id: "m1",
    authorId: "demo-aria",
    authorName: "Aria",
    avatar: "avatar:beam:Aria",
    time: "09:10",
    body: "DM unreads now show a crisp numeric count badge right on the Home icon in Server Rail — matching servers 1:1.",
  },
  {
    id: "m2",
    authorId: "demo-noah",
    authorName: "Noah",
    avatar: "avatar:beam:Noah",
    time: "09:12",
    body: "And placing a calm matte Inbox bar directly above UserBar separates triage from Settings without disrupting the top headers.",
  },
  {
    id: "m3",
    authorId: "demo-liam",
    authorName: "Liam",
    avatar: "avatar:beam:Liam",
    time: "09:14",
    body: "Press ⌘I anywhere outside an editor to open the fanned triage deck without losing your active thread.",
  },
]

function createSamplePinnedDms(): InboxPinnedDm[] {
  const now = Date.now()
  return [
    {
      channelId: "dm-aria",
      kind: "dm",
      name: "Aria",
      userId: "demo-aria",
      discriminator: "1024",
      avatar: "avatar:beam:Aria",
      presence: "online",
      preview: "Pinned tab now lives right inside Inbox with previews and timestamps.",
      activityAt: new Date(now - 2 * 60_000).toISOString(),
      pinnedAt: new Date(now - 60 * 60_000).toISOString(),
      unread: true,
      unreadCount: 3,
    },
    {
      channelId: "dm-liam",
      kind: "dm",
      name: "Liam",
      userId: "demo-liam",
      discriminator: "2048",
      avatar: "avatar:beam:Liam",
      presence: "online",
      preview: "Zero vertical line peeking through between Inbox and UserBar now.",
      activityAt: new Date(now - 18 * 60_000).toISOString(),
      pinnedAt: new Date(now - 2 * 60 * 60_000).toISOString(),
      unread: true,
    },
    {
      channelId: "dm-group-design",
      kind: "group_dm",
      name: "Design Craft Crew",
      userId: "",
      avatar: "",
      memberCount: 4,
      memberPreviews: [
        { id: "demo-aria", name: "Aria", avatar: "avatar:beam:Aria", avatarVersion: 0 },
        { id: "demo-noah", name: "Noah", avatar: "avatar:beam:Noah", avatarVersion: 0 },
        { id: "demo-liam", name: "Liam", avatar: "avatar:beam:Liam", avatarVersion: 0 },
      ],
      preview: "Noah: Keeping the dock strictly 2-tier saves 64px on mobile.",
      activityAt: new Date(now - 2 * 60 * 60_000).toISOString(),
      pinnedAt: new Date(now - 5 * 60 * 60_000).toISOString(),
      unread: false,
    },
    {
      channelId: "dm-devin",
      kind: "dm",
      name: "Devin",
      userId: "demo-devin",
      discriminator: "4412",
      avatar: "avatar:beam:Devin",
      presence: "offline",
      preview: "Pushed the ServerRail unread projection contract test.",
      activityAt: new Date(now - 26 * 60 * 60_000).toISOString(),
      pinnedAt: new Date(now - 24 * 60 * 60_000).toISOString(),
      unread: false,
    },
  ]
}

function ShellPreview({
  mode,
  themeMode = "light",
  breakpoint = "desktop",
  homeUnreadCount = 5,
  serverMentions = 3,
  inboxUnreadCount = 4,
  inboxTodoCount = 1,
  initialInboxOpen = false,
  initialInboxTab = "unreads",
  inboxScenario = "default",
}: {
  mode: "home" | "server" | "workbench"
  themeMode?: "light" | "dark"
  breakpoint?: Breakpoint
  homeUnreadCount?: number
  serverMentions?: number
  inboxUnreadCount?: number
  inboxTodoCount?: number
  initialInboxOpen?: boolean
  initialInboxTab?: InboxTab
  inboxScenario?: "default" | "forum-archived"
}) {
  const [inboxOpen, setInboxOpen] = useState(initialInboxOpen)
  const [activeTab, setActiveTab] = useState<InboxTab>(initialInboxTab)
  const [pinnedDms, setPinnedDms] = useState<InboxPinnedDm[]>(() => createSamplePinnedDms())
  const [activeChannel, setActiveChannel] = useState("demo-general")
  const [activeDm, setActiveDm] = useState(DEMO_DMS[0]?.id ?? "dm-aria")
  const shellThemeScope = useMemo(
    () => createThemeScope({ scopeId: `storybook-inbox-rail-${themeMode}`, packId: "technostalgia", mode: themeMode }),
    [themeMode],
  )
  const viewerProfile = DEMO_PROFILES.values().next().value
  const viewerId = viewerProfile?.id ?? "demo-viewer"
  const viewerName = viewerProfile?.name ?? "Maya"
  const viewerAvatar = viewerProfile?.avatar ?? "M"
  const todos = inboxTodoCount > 0 ? createSampleTodos() : []
  const servers = DEMO_SERVERS.map((server, index) => ({
    ...server,
    active: mode === "server" && index === 0,
    unread: index === 1 || (index === 0 && serverMentions > 0),
    mentions: index === 0 ? serverMentions : index === 1 ? 1 : 0,
  }))
  const baseDms = DEMO_DMS.map((dm, index) => ({
    ...dm,
    unread: index < 2 && homeUnreadCount > 0,
  }))
  const dms = [
    ...baseDms,
    { id: "dm-extra-1", userId: "demo-alex", name: "Alex", discriminator: "3101", avatar: "avatar:beam:Alex", avatarVersion: 0, status: "online" as const, preview: "", unread: false },
    { id: "dm-extra-2", userId: "demo-nora", name: "Nora", discriminator: "3102", avatar: "avatar:beam:Nora", avatarVersion: 0, status: "online" as const, preview: "", unread: false },
    { id: "dm-extra-3", userId: "demo-sam", name: "Sam", discriminator: "3103", avatar: "avatar:beam:Sam", avatarVersion: 0, status: "offline" as const, preview: "", unread: false },
    { id: "dm-extra-4", userId: "demo-kai", name: "Kai", discriminator: "3104", avatar: "avatar:beam:Kai", avatarVersion: 0, status: "offline" as const, preview: "", unread: false },
  ]
  const clearancePx = COMMUNITY_USER_BAR_WITH_INBOX_HEIGHT

  const inboxPopover = (
    <InboxPopover
      surface="extension"
      showBackdrop={breakpoint !== "desktop"}
      showHeaderTitle={false}
      activeTab={activeTab}
      onActiveTabChange={setActiveTab}
      pinnedDms={pinnedDms}
      onOpenPinnedDm={(dm) => {
        setActiveDm(dm.channelId)
        setInboxOpen(false)
      }}
      onUnpinDm={(channelId) => {
        setPinnedDms((current) => current.filter((item) => item.channelId !== channelId))
      }}
      todos={inboxScenario === "forum-archived" ? [] : todos}
      unreads={inboxUnreadCount > 0 ? (inboxScenario === "forum-archived" ? SAMPLE_FORUM_UNREADS : SAMPLE_UNREADS) : []}
      unreadDms={inboxUnreadCount > 0 && inboxScenario !== "forum-archived" ? SAMPLE_UNREAD_DMS : []}
      mentions={[]}
      marked={[]}
      hasProjectedUnreads={inboxUnreadCount > 0}
      hasProjectedMentions={false}
      viewerUserId={viewerId}
      renderUnreadMessages={({ channelId }) => (
        inboxScenario === "forum-archived" && channelId === "ch-fixes" ? (
          <div data-slot="inbox-card-messages" className="flex min-w-0 flex-col gap-1">
            {SAMPLE_INBOX_FORUM_POSTS.map((post, index) => (
              <div
                key={post.id}
                className={cn("-mx-1", index === SAMPLE_INBOX_FORUM_POSTS.length - 1 && "pb-1")}
                onClick={(event) => event.stopPropagation()}
              >
                <ForumPostListItem first={index === 0} onActivate={fn()}>
                  <ForumPostItem
                    post={post}
                    profilesByUserId={DEMO_PROFILES}
                    onOpen={fn()}
                    showArchivedBadge
                  />
                </ForumPostListItem>
              </div>
            ))}
          </div>
        ) : (
          <div className="space-y-2.5 p-3">
            {(SAMPLE_INBOX_MESSAGES[channelId] ?? SAMPLE_INBOX_MESSAGES["dm-aria"]!).map((msg) => (
              <div key={msg.id} className="flex items-start gap-2.5 text-sm">
                <Avatar label={msg.authorName?.[0] ?? "A"} seed={msg.authorId} size={28} />
                <div className="min-w-0 flex-1">
                  <div className="font-medium leading-tight text-foreground">{msg.authorName}</div>
                  <p className="mt-0.5 text-sm leading-snug text-foreground/85">{msg.content}</p>
                </div>
              </div>
            ))}
          </div>
        )
      )}
      onMarkChannelRead={fn()}
      onMarkAllRead={fn()}
      onOpenChannel={fn()}
      onOpenDm={fn()}
      onOpenTodo={fn()}
      onSubmitTodo={fn()}
      onDismissTodo={fn()}
    />
  )

  const sidebar = mode === "home" ? (
    <DmSidebar
      dms={dms}
      activeDm={activeDm}
      onPickDm={setActiveDm}
      onCreateGroupDm={fn()}
      onShowFriends={fn()}
      onShowMachines={fn()}
      onShowBots={fn()}
      onShowSchedule={fn()}
      onShowPrivacy={fn()}
      friendRequestCount={1}
    />
  ) : mode === "server" ? (
    <ChannelSidebarTreeOwner
      scopeKey="storybook:inbox-dock-server"
      categories={DEMO_CHANNELS["demo-studio"] ?? []}
      serverName="Alook"
      activeChannel={activeChannel}
      setActiveChannel={setActiveChannel}
      isAdmin
      currentUserId={viewerId}
      serverId="demo-studio"
      onOpenSettings={fn()}
      onCreateChannel={fn()}
      onCreateCategory={fn()}
      onDeleteChannel={fn()}
      onDeleteCategory={fn()}
      onUpdateCategory={fn()}
      onRenameChannel={fn()}
      onReorderCategories={fn()}
      onReorderChannels={fn()}
    />
  ) : (
    <WorkThreadsSidebar activeChannelId="wt-1" onSelectThread={fn()} />
  )

  const activeDmObj = dms.find((dm) => dm.id === activeDm) ?? dms[0]!
  const main = (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      {mode === "home" ? (
        <DmHeader dm={activeDmObj} notifLevel="All Messages" onSetNotifLevel={fn()} />
      ) : mode === "server" ? (
        <ChannelHeader channel="design-system" kind="text" rightPanel={null} onToggle={fn()} />
      ) : (
        <MessageHeader
          identity={<span className="truncate text-sm font-semibold text-foreground">Refactor ServerRail unread projection</span>}
        />
      )}
      <div className="flex-1 space-y-5 overflow-hidden px-5 py-5">
        {SAMPLE_MAIN_MESSAGES.map((msg) => (
          <div key={msg.id} className="flex items-start gap-3">
            <Avatar label={msg.avatar} seed={msg.authorId} size={36} presence="online" />
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2">
                <span className="text-sm font-semibold text-foreground">{msg.authorName}</span>
                <span className="text-xs text-muted-foreground">{msg.time}</span>
              </div>
              <p className="mt-0.5 text-[15px] leading-relaxed text-foreground/90">{msg.body}</p>
            </div>
          </div>
        ))}
      </div>
    </div>
  )

  return (
    <div className="flex h-screen w-screen overflow-hidden">
      <CommunityShellLayout
        breakpoint={breakpoint}
        surface="list"
        shellThemeScope={shellThemeScope}
        userBarClearancePx={clearancePx}
        rail={(
          <ServerRail
            servers={servers}
            folders={[]}
            activeServerId={mode === "server" ? "demo-studio" : ""}
            view={mode === "home" ? "dm" : mode === "workbench" ? "threads" : "server"}
            homeUnread={homeUnreadCount > 0}
            homeUnreadCount={homeUnreadCount}
            bottomInset={clearancePx}
            onHome={fn()}
            onThreads={fn()}
            onServer={fn()}
            onServerNavigate={fn()}
          />
        )}
        sidebar={sidebar}
        main={main}
        userBar={(
          <UserBar
            breakpoint={breakpoint}
            user={{
              id: viewerId,
              name: viewerName,
              avatar: viewerAvatar,
              presence: "online",
              runningBotCount: 1,
            }}
            inboxBar={(
              <InboxDockTrigger
                breakpoint={breakpoint}
                hasUnread={inboxUnreadCount > 0}
                unreadCount={inboxUnreadCount}
                todoCount={inboxTodoCount}
                open={inboxOpen}
                onOpenChange={setInboxOpen}
              />
            )}
            hasUnread={false}
            inboxOpen={inboxOpen}
            onInboxOpenChange={setInboxOpen}
            onOpenProfile={fn()}
            onEditProfile={fn()}
            extension={{
              active: inboxOpen ? "inbox" : "none",
              inbox: inboxOpen ? inboxPopover : null,
              profile: null,
              update: null,
              updateBadgePhase: null,
              eligibleMachines: [],
              onOpenUpdate: fn(),
              onRequestUpdate: fn(),
              onDismiss: () => setInboxOpen(false),
            }}
          />
        )}
      />
    </div>
  )
}

const WORK_PROJECTS: WorkProjectSummary[] = [
  {
    id: "proj-alook",
    machineId: "mach-1",
    name: "alook",
    cwd: "/workspace/alook",
    gitBranch: "feat/rail-dm-unread-inbox",
    defaultRuntime: "claude",
    defaultModel: "claude-sonnet-4-6",
    defaultEffort: "medium",
    createdAt: "2026-12-12T08:00:00.000Z",
    updatedAt: "2026-12-14T09:00:00.000Z",
  },
]

const WORK_THREADS: WorkThreadSummary[] = [
  {
    channelId: "wt-1",
    title: "Refactor ServerRail unread projection",
    projectId: "proj-alook",
    machineId: "mach-1",
    cwd: "/workspace/alook",
    gitBranch: "feat/rail-dm-unread-inbox",
    runtime: "claude",
    model: "claude-sonnet-4-6",
    effort: "medium",
    status: "idle",
    activeTurnId: null,
    lastError: null,
    lastMessageAt: "2026-12-14T09:12:00.000Z",
    createdAt: "2026-12-14T08:40:00.000Z",
    updatedAt: "2026-12-14T09:12:00.000Z",
  },
  {
    channelId: "wt-2",
    title: "Audit top-of-sidebar Inbox dock contrast",
    projectId: null,
    machineId: "mach-1",
    cwd: "/workspace/alook",
    gitBranch: null,
    runtime: "codex",
    model: "gpt-5.3-codex",
    effort: "high",
    status: "idle",
    activeTurnId: null,
    lastError: null,
    lastMessageAt: "2026-12-14T08:55:00.000Z",
    createdAt: "2026-12-14T08:20:00.000Z",
    updatedAt: "2026-12-14T08:55:00.000Z",
  },
]

const meta = {
  title: "Web/Business/InboxDockAndRailUnread",
  component: ShellPreview,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    msw: {
      handlers: [
        ...readHandlers,
        http.get("/api/work/projects", () => HttpResponse.json({ projects: WORK_PROJECTS })),
        http.get("/api/work/threads", () => HttpResponse.json({ threads: WORK_THREADS })),
        http.get("/api/community/machines", () => HttpResponse.json({
          machines: [{ ...fixtureMachine, id: "mach-1", displayName: "MacBook Pro" }],
        })),
      ],
    },
  },
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
} satisfies Meta<typeof ShellPreview>

export default meta
type Story = StoryObj<typeof meta>

export const DesktopLightUnreadHome: Story = {
  args: {
    mode: "home",
    themeMode: "light",
    breakpoint: "desktop",
    homeUnreadCount: 5,
    serverMentions: 3,
    inboxUnreadCount: 4,
    inboxTodoCount: 1,
    initialInboxOpen: false,
  },
}

export const DesktopDarkUnreadServer: Story = {
  globals: { theme: "dark" },
  args: {
    mode: "server",
    themeMode: "dark",
    breakpoint: "desktop",
    homeUnreadCount: 12,
    serverMentions: 3,
    inboxUnreadCount: 6,
    inboxTodoCount: 1,
    initialInboxOpen: false,
  },
}

export const DesktopLightIdleServer: Story = {
  args: {
    mode: "server",
    themeMode: "light",
    breakpoint: "desktop",
    homeUnreadCount: 0,
    serverMentions: 0,
    inboxUnreadCount: 0,
    inboxTodoCount: 0,
    initialInboxOpen: false,
  },
}

export const DesktopLightInboxUnreads: Story = {
  args: {
    mode: "home",
    themeMode: "light",
    breakpoint: "desktop",
    homeUnreadCount: 5,
    serverMentions: 3,
    inboxUnreadCount: 4,
    inboxTodoCount: 1,
    initialInboxOpen: true,
    initialInboxTab: "unreads",
  },
}

export const DesktopLightInboxPinned: Story = {
  args: {
    mode: "home",
    themeMode: "light",
    breakpoint: "desktop",
    homeUnreadCount: 5,
    serverMentions: 3,
    inboxUnreadCount: 4,
    inboxTodoCount: 1,
    initialInboxOpen: true,
    initialInboxTab: "pinned",
  },
}

export const DesktopDarkInboxPinned: Story = {
  globals: { theme: "dark" },
  args: {
    mode: "server",
    themeMode: "dark",
    breakpoint: "desktop",
    homeUnreadCount: 12,
    serverMentions: 3,
    inboxUnreadCount: 6,
    inboxTodoCount: 1,
    initialInboxOpen: true,
    initialInboxTab: "pinned",
  },
}

export const MobileLightInboxPinned: Story = {
  args: {
    mode: "home",
    themeMode: "light",
    breakpoint: "mobile",
    homeUnreadCount: 5,
    serverMentions: 3,
    inboxUnreadCount: 4,
    inboxTodoCount: 1,
    initialInboxOpen: true,
    initialInboxTab: "pinned",
  },
}

export const MobileDarkUnread: Story = {
  globals: { theme: "dark" },
  args: {
    mode: "server",
    themeMode: "dark",
    breakpoint: "mobile",
    homeUnreadCount: 12,
    serverMentions: 3,
    inboxUnreadCount: 6,
    inboxTodoCount: 1,
    initialInboxOpen: false,
  },
}

export const DesktopLightInboxForumArchived: Story = {
  args: {
    mode: "server",
    themeMode: "light",
    breakpoint: "desktop",
    homeUnreadCount: 2,
    serverMentions: 0,
    inboxUnreadCount: 3,
    inboxTodoCount: 0,
    initialInboxOpen: true,
    initialInboxTab: "unreads",
    inboxScenario: "forum-archived",
  },
}

export const DesktopDarkInboxForumArchived: Story = {
  globals: { theme: "dark" },
  args: {
    mode: "server",
    themeMode: "dark",
    breakpoint: "desktop",
    homeUnreadCount: 2,
    serverMentions: 0,
    inboxUnreadCount: 3,
    inboxTodoCount: 0,
    initialInboxOpen: true,
    initialInboxTab: "unreads",
    inboxScenario: "forum-archived",
  },
}

export const MobileLightInboxForumArchived: Story = {
  args: {
    mode: "server",
    themeMode: "light",
    breakpoint: "mobile",
    homeUnreadCount: 2,
    serverMentions: 0,
    inboxUnreadCount: 3,
    inboxTodoCount: 0,
    initialInboxOpen: true,
    initialInboxTab: "unreads",
    inboxScenario: "forum-archived",
  },
}

export const MobileDarkInboxForumArchived: Story = {
  globals: { theme: "dark" },
  args: {
    mode: "server",
    themeMode: "dark",
    breakpoint: "mobile",
    homeUnreadCount: 2,
    serverMentions: 0,
    inboxUnreadCount: 3,
    inboxTodoCount: 0,
    initialInboxOpen: true,
    initialInboxTab: "unreads",
    inboxScenario: "forum-archived",
  },
}
