import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, waitFor } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { CommunityPreviewProfileOwner } from "@/stores/community/profile-preview"
import { CommunityShellLayout } from "@/components/community/shell/community-shell-layout"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { ActiveSessionsRailCounterView } from "@/components/community/shell/rail/active-sessions-rail-counter"
import type { ActiveSessionsComboCard } from "@/components/community/shell/rail/active-sessions-popover-content"
import { InboxDockTrigger } from "@/components/community/shell/inbox/inbox-dock-trigger"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import { resolveCommunityUserBarClearancePx } from "@/components/community/shell/shell-frame-geometry"
import { DesktopChatPane } from "@/components/community/shell/desktop-tabs/desktop-chat-pane"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import { useOpenDesktopPane } from "@/contexts/community/desktop-pane-context"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { MessageList } from "@/components/community/messages/list/message-list"
import { Composer } from "@/components/community/messages/composer/composer"
import {
  ConversationFooterShell,
  ConversationFooterSlotProvider,
} from "@/components/community/messages/composer/conversation-footer-shell"
import { AppSurface } from "@/components/ui/app-surface"
import { DEMO_CHANNELS, DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import { createThemeScope } from "@/lib/theme/pack-contract"
import {
  EMPTY_ACTIVE_SESSIONS_SNAPSHOT,
  type ActiveSessionsSnapshot,
} from "@/lib/community/rail/active-sessions-model"
import { TaskDetailView, type BotTask, type TaskOverviewGroupBy } from "@/components/community/tasks"
import type { Msg } from "@/lib/community/models/message"
import type { CommunityProfile, Member } from "@/lib/community/models/people"

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString()
}

const DEMO_USERS: CommunityProfile[] = [
  {
    id: "tb-maya",
    name: "Maya",
    avatar: "avatar:beam:Maya",
    discriminator: "1001",
    presence: "online",
    aboutMe: "Product lead focused on collaboration workflows.",
  },
  {
    id: "tb-jordan",
    name: "Jordan",
    avatar: "avatar:beam:Jordan",
    discriminator: "1002",
    presence: "online",
    aboutMe: "Frontend systems and mobile interaction.",
  },
  {
    id: "tb-alli",
    name: "Alli",
    avatar: "avatar:beam:Alli",
    discriminator: "1003",
    presence: "online",
    aboutMe: "Design partner bot.",
  },
  {
    id: "tb-alex",
    name: "Alex",
    avatar: "avatar:beam:Alex",
    discriminator: "1004",
    presence: "online",
    aboutMe: "Release & checks bot.",
  },
  {
    id: "tb-sam",
    name: "Sam",
    avatar: "avatar:beam:Sam",
    discriminator: "1005",
    presence: "online",
    aboutMe: "QA verification bot.",
  },
]

const TASK_BOARD_PROFILES = new Map<string, CommunityProfile>(
  DEMO_USERS.map((profile) => [profile.id, profile]),
)

const TASK_BOARD_MEMBERS: Member[] = DEMO_USERS.map((profile) => ({
  id: profile.id,
  userId: profile.id,
  name: profile.name!,
  avatar: profile.avatar!,
  avatarVersion: 0,
  discriminator: profile.discriminator ?? "",
  status: profile.presence ?? "online",
  sub: profile.aboutMe ?? "",
  role: profile.id === "tb-maya" ? "owner" : "member",
}))

const LIVE_SNAPSHOT: ActiveSessionsSnapshot = {
  total: 5,
  tier: "charged",
  botGroups: [
    {
      botId: "tb-alli",
      name: "Alli",
      avatar: "avatar:beam:Alli",
      isWorking: true,
      modelProvider: "agy",
      modelLabel: "gemini-4-neon",
      tasks: [
        {
          id: "clone-alli-1",
          purpose: "Audit dark-mode hairline contrast across 390px and 1440px",
          status: "working",
          createdAt: minutesAgo(12),
          workingSince: minutesAgo(8),
          backend: "agy",
          model: "gemini-4-neon",
        },
        {
          id: "clone-alli-2",
          purpose: "Standby: watch PR #2433 review comments",
          status: "idle",
          createdAt: minutesAgo(20),
          model: null,
        },
      ],
    },
    {
      botId: "tb-alex",
      name: "Alex",
      avatar: "avatar:beam:Alex",
      isWorking: false,
      modelProvider: "codex-cli",
      modelLabel: "gpt-5.4",
      tasks: [
        {
          id: "clone-alex-1",
          purpose: "Measure /c boot bundle diff on PR #2436",
          status: "working",
          createdAt: minutesAgo(14),
          workingSince: minutesAgo(10),
          backend: "codex-cli",
          model: "gpt-5.4",
        },
      ],
    },
  ],
  workbenchGroups: [
    {
      projectKey: "proj-alook",
      projectName: "alook",
      threads: [
        {
          channelId: "wt-combo",
          title: "Merge Bot Tasks overview into Combo popover",
          modelProvider: "claude",
          modelLabel: "claude-opus-4-6",
        },
        {
          channelId: "wt-mobile",
          title: "Verify 390px touch targets and scroll-fade masks",
          modelProvider: "agy",
          modelLabel: "gemini-4-neon",
        },
      ],
    },
  ],
}

const INITIAL_CHANNEL_MESSAGES: Msg[] = [
  {
    id: "msg-empty-state",
    type: "chat",
    seq: 39,
    authorId: "tb-maya",
    authorName: "Maya",
    content: "Thanks for trimming the onboarding empty-state copy down to one calm sentence.",
    createdAt: minutesAgo(95),
  },
  {
    id: "msg-release-prep",
    type: "chat",
    seq: 40,
    authorId: "tb-maya",
    authorName: "Maya",
    content: "Let's prep the **v0.1.111** release notes and run the web bundle check before we merge.",
    createdAt: minutesAgo(36),
  },
  {
    id: "msg-header-audit",
    type: "chat",
    seq: 41,
    authorId: "tb-maya",
    authorName: "Maya",
    content: "Can we tighten the mobile header touch targets and audit dark-mode contrast before tomorrow's beta cut?",
    thread: {
      id: "th-header-discussion",
      name: "Mobile header touch-target notes",
      messageCount: 3,
      lastReplyAt: minutesAgo(14),
      participants: [
        { id: "tb-maya", name: "Maya", avatar: "avatar:beam:Maya", avatarVersion: 0 },
        { id: "tb-jordan", name: "Jordan", avatar: "avatar:beam:Jordan", avatarVersion: 0 },
      ],
      participantCount: 2,
    },
    createdAt: minutesAgo(28),
  },
  {
    id: "msg-header-reply-1",
    type: "chat",
    seq: 42,
    authorId: "tb-jordan",
    authorName: "Jordan",
    content: "Watch out for the 390px breakpoint—last time the negative inset on action buttons nudged `scrollWidth` by 2px.",
    replyTo: {
      id: "msg-header-audit",
      authorId: "tb-maya",
      authorName: "Maya",
      text: "Can we tighten the mobile header touch targets and audit dark-mode contrast before tomorrow's beta cut?",
    },
    createdAt: minutesAgo(18),
  },
]

const ALL_BOTS_TASKS: BotTask[] = [
  {
    id: "task-alli-header",
    botId: "tb-alli",
    botName: "Alli",
    botAvatar: "avatar:beam:Alli",
    channelId: "demo-design-review",
    channelName: "design-review",
    messageId: "msg-header-audit",
    messageSeq: 41,
    title: "Mobile header touch targets & dark contrast",
    status: "needs_you",
    latestNote: "Ready for your sign-off on PR #2433 before merging",
    entryCount: 3,
    createdAt: minutesAgo(26),
    updatedAt: minutesAgo(5),
    entries: [
      {
        id: "e-alli-1",
        status: "working",
        text: "Auditing header touch targets and dark-mode contrast across 375px and 390px.",
        createdAt: minutesAgo(25),
      },
      {
        id: "e-alli-2",
        text: "Updated 44×44px mobile hit areas and dark rim opacity (verified 0px overflow on 390px).",
        createdAt: minutesAgo(12),
      },
      {
        id: "e-alli-3",
        status: "needs_you",
        text: "Keep dark secondary actions at 72% opacity or raise to 85% before merging?",
        createdAt: minutesAgo(5),
      },
    ],
  },
  {
    id: "task-sam-onboarding-bug",
    botId: "tb-sam",
    botName: "Sam",
    botAvatar: "avatar:beam:Sam",
    channelId: "demo-customer-notes",
    channelName: "customer-notes",
    messageId: "msg-header-audit",
    messageSeq: 18,
    title: "Confirm Safari invite link redirect copy",
    status: "needs_you",
    latestNote: "Two copy options ready — pick which one ships to beta",
    entryCount: 2,
    createdAt: minutesAgo(45),
    updatedAt: minutesAgo(9),
    entries: [
      {
        id: "e-sam-ob-1",
        status: "working",
        text: "Reproduced the Safari redirect edge case and drafted two concise fallback strings.",
        createdAt: minutesAgo(38),
      },
      {
        id: "e-sam-ob-2",
        status: "needs_you",
        text: "Prefer 'Open in Alook' or 'Continue in browser' as the primary fallback button?",
        createdAt: minutesAgo(9),
      },
    ],
  },
  {
    id: "task-alex-release",
    botId: "tb-alex",
    botName: "Alex",
    botAvatar: "avatar:beam:Alex",
    channelId: "demo-design-review",
    channelName: "design-review",
    messageId: "msg-release-prep",
    messageSeq: 40,
    title: "Run web bundle checks for v0.1.111",
    status: "working",
    latestNote: "Running checks on PR #2436 (boot chunk +1.2 KB)",
    entryCount: 2,
    createdAt: minutesAgo(34),
    updatedAt: minutesAgo(2),
    entries: [
      {
        id: "e-alex-1",
        status: "working",
        text: "Measuring first-paint CSS and main bundle size on the release branch.",
        createdAt: minutesAgo(34),
      },
      {
        id: "e-alex-2",
        text: "Chunk diff looks clean (+1.2 KB); waiting for the final Playwright pass to finish.",
        createdAt: minutesAgo(2),
      },
    ],
  },
  {
    id: "task-alli-release-banner",
    botId: "tb-alli",
    botName: "Alli",
    botAvatar: "avatar:beam:Alli",
    channelId: "demo-release-room",
    channelName: "release-room",
    messageId: "msg-release-prep",
    messageSeq: 12,
    title: "Verify release banner typography at 2x",
    status: "working",
    latestNote: "Checking DM Sans tracking across 1440px and 390px",
    entryCount: 2,
    createdAt: minutesAgo(28),
    updatedAt: minutesAgo(4),
    entries: [
      {
        id: "e-alli-rb-1",
        status: "working",
        text: "Auditing release banner spacing and dark surface contrast.",
        createdAt: minutesAgo(28),
      },
      {
        id: "e-alli-rb-2",
        text: "Verified 2x specimen alignment on 1440px and 390px viewports.",
        createdAt: minutesAgo(4),
      },
    ],
  },
  {
    id: "task-sam-release-notes",
    botId: "tb-sam",
    botName: "Sam",
    botAvatar: "avatar:beam:Sam",
    channelId: "demo-design-review",
    channelName: "design-review",
    messageId: "msg-release-prep",
    messageSeq: 40,
    title: "Draft v0.1.111 changelog highlights",
    status: "waiting",
    latestNote: "Waiting for PR #2433 merge to finalize screenshots",
    entryCount: 2,
    createdAt: minutesAgo(33),
    updatedAt: minutesAgo(11),
    entries: [
      {
        id: "e-sam-1",
        status: "working",
        text: "Collected merged user-facing changes since v0.1.110.",
        createdAt: minutesAgo(29),
      },
      {
        id: "e-sam-2",
        status: "waiting",
        text: "Paused on final screenshots until PR #2433 lands.",
        createdAt: minutesAgo(11),
      },
    ],
  },
  {
    id: "task-alli-dm-tokens",
    botId: "tb-alli",
    botName: "Alli",
    botAvatar: "avatar:beam:Alli",
    channelId: "dm-alli",
    messageId: "msg-header-audit",
    messageSeq: 7,
    title: "Prepare dark theme surface token guide",
    status: "waiting",
    latestNote: "Waiting for Jordan's sign-off on dark hairline alpha",
    entryCount: 1,
    createdAt: minutesAgo(55),
    updatedAt: minutesAgo(22),
    entries: [
      {
        id: "e-alli-dm-1",
        status: "waiting",
        text: "Draft ready; waiting on Jordan's final sign-off on the dark hairline alpha.",
        createdAt: minutesAgo(22),
      },
    ],
  },
  {
    id: "task-alli-empty-copy",
    botId: "tb-alli",
    botName: "Alli",
    botAvatar: "avatar:beam:Alli",
    channelId: "demo-design-review",
    channelName: "design-review",
    messageId: "msg-empty-state",
    messageSeq: 39,
    title: "Simplify onboarding empty-state copy",
    status: "done",
    latestNote: "Merged to main with updated light & dark checks",
    entryCount: 2,
    createdAt: minutesAgo(130),
    updatedAt: minutesAgo(96),
    entries: [
      {
        id: "e-alli-done-1",
        status: "working",
        text: "Shortened onboarding prompt to a single clear sentence.",
        createdAt: minutesAgo(125),
      },
      {
        id: "e-alli-done-2",
        status: "done",
        text: "Merged cleanly after light & dark review.",
        createdAt: minutesAgo(96),
      },
    ],
  },
  {
    id: "task-alex-ci-cache",
    botId: "tb-alex",
    botName: "Alex",
    botAvatar: "avatar:beam:Alex",
    channelId: "demo-release-room",
    channelName: "release-room",
    messageId: "msg-empty-state",
    messageSeq: 9,
    title: "Trim duplicate CI cache step in workflow",
    status: "done",
    latestNote: "Cut average build duration by 1m 40s",
    entryCount: 2,
    createdAt: minutesAgo(160),
    updatedAt: minutesAgo(110),
    entries: [
      {
        id: "e-alex-ci-1",
        status: "done",
        text: "Consolidated duplicate cache restore and verified green release pipeline.",
        createdAt: minutesAgo(110),
      },
    ],
  },
]

const CHANNEL_TASKS = ALL_BOTS_TASKS.filter((task) => task.channelId === "demo-design-review")

type DesktopTaskDetailContextValue = {
  tasksById: ReadonlyMap<string, BotTask>
  messages: readonly Msg[]
  onJumpToMessage: (task: BotTask) => void
  onReplyToTask: (task: BotTask, text: string) => void
}

const DesktopTaskDetailContext = createContext<DesktopTaskDetailContextValue | null>(null)

function DesktopPaneTaskDetailHost({ taskId }: { taskId: string }) {
  const ctx = useContext(DesktopTaskDetailContext)
  const task = ctx?.tasksById.get(taskId)
  if (!ctx || !task) return null
  return (
    <TaskDetailView
      task={task}
      channelMessages={ctx.messages}
      members={TASK_BOARD_MEMBERS}
      viewerUserId="tb-maya"
      onJumpToMessage={ctx.onJumpToMessage}
      onReply={ctx.onReplyToTask}
    />
  )
}

function DesktopChannelPaneContent({
  messages,
  activeTaskId,
  scrollToMessageId,
  onScrollTargetConsumed,
  initialPaneTaskId,
  registerOpener,
}: {
  messages: readonly Msg[]
  activeTaskId: string | null
  scrollToMessageId: string | null
  onScrollTargetConsumed: () => void
  initialPaneTaskId?: string | null
  registerOpener: (fn: (task: BotTask) => void) => void
}) {
  const openDesktopPane = useOpenDesktopPane()
  const openedInitialRef = useRef(false)

  const openTaskTab = useCallback(
    (task: BotTask) => {
      openDesktopPane?.({
        key: `task:${task.id}`,
        title: task.title,
        icon: "tasks",
        body: <DesktopPaneTaskDetailHost taskId={task.id} />,
      })
    },
    [openDesktopPane],
  )

  useEffect(() => {
    registerOpener(openTaskTab)
  }, [openTaskTab, registerOpener])

  useEffect(() => {
    if (!initialPaneTaskId || openedInitialRef.current || !openDesktopPane) return
    const target = ALL_BOTS_TASKS.find((t) => t.id === initialPaneTaskId)
    if (!target) return
    openedInitialRef.current = true
    openTaskTab(target)
  }, [initialPaneTaskId, openDesktopPane, openTaskTab])

  const tasksByMessageId = useMemo(() => {
    const map = new Map<string, BotTask[]>()
    for (const task of CHANNEL_TASKS) {
      const list = map.get(task.messageId)
      if (list) list.push(task)
      else map.set(task.messageId, [task])
    }
    return map
  }, [])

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
          <div
            data-slot="community-message-list-clip"
            className="relative z-1 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          >
            <MessageList
              channelId="demo-design-review"
              channel="design-review"
              messages={messages as Msg[]}
              viewerUserId="tb-maya"
              historyStartKnown
              scrollToMessageId={scrollToMessageId}
              onScrollTargetConsumed={onScrollTargetConsumed}
              tasksByMessageId={tasksByMessageId}
              activeTaskId={activeTaskId}
              onOpenTask={openTaskTab}
              onOpenThread={fn()}
              onReply={fn()}
              onCopy={fn()}
            />
          </div>
          <ConversationFooterShell className="relative z-1">
            <Composer
              channel="design-review"
              context="channel"
              members={TASK_BOARD_MEMBERS}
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

function DesktopComboSidePanelScene({
  themeMode = "light",
  snapshot = LIVE_SNAPSHOT,
  initialComboOpen = false,
  initialCard = "live",
  initialGroupBy = "status",
  initialPaneTaskId = null,
}: {
  themeMode?: "light" | "dark"
  snapshot?: ActiveSessionsSnapshot
  initialComboOpen?: boolean
  initialCard?: ActiveSessionsComboCard
  initialGroupBy?: TaskOverviewGroupBy
  initialPaneTaskId?: string | null
}) {
  const [activeChannel, setActiveChannel] = useState("demo-design-review")
  const [messages, setMessages] = useState<Msg[]>(INITIAL_CHANNEL_MESSAGES)
  const [activeTaskId, setActiveTaskId] = useState<string | null>(initialPaneTaskId)
  const [scrollToMessageId, setScrollToMessageId] = useState<string | null>(null)
  const openPaneTaskRef = useRef<((task: BotTask) => void) | null>(null)

  const shellThemeScope = useMemo(
    () => createThemeScope({ scopeId: `storybook-combo-v5-${themeMode}`, packId: "technostalgia", mode: themeMode }),
    [themeMode],
  )
  const clearancePx = resolveCommunityUserBarClearancePx("desktop")
  const servers = DEMO_SERVERS.map((server, index) => ({
    ...server,
    active: index === 0,
    unread: index === 1,
    mentions: index === 1 ? 2 : 0,
  }))
  const tasksById = useMemo(
    () => new Map(ALL_BOTS_TASKS.map((t) => [t.id, t])),
    [],
  )

  const handleReplyToTask = useCallback((task: BotTask, text: string) => {
    setMessages((prev) => {
      const source = prev.find((m) => m.id === task.messageId)
      const nextSeq = prev.reduce((max, m) => Math.max(max, m.seq ?? 0), 0) + 1
      return [
        ...prev,
        {
          id: `pane-reply-${Date.now()}`,
          type: "chat",
          seq: nextSeq,
          authorId: "tb-maya",
          authorName: "Maya",
          content: text,
          replyTo: {
            id: task.messageId,
            authorId: source?.authorId ?? "tb-maya",
            authorName: source?.authorName ?? "Maya",
            text: source?.content ?? task.title,
          },
          createdAt: new Date().toISOString(),
        },
      ]
    })
  }, [])

  const handleSelectTask = useCallback((task: BotTask) => {
    setActiveTaskId(task.id)
    openPaneTaskRef.current?.(task)
  }, [])

  const detailCtxValue = useMemo<DesktopTaskDetailContextValue>(
    () => ({
      tasksById,
      messages,
      onJumpToMessage: (task) => setScrollToMessageId(task.messageId),
      onReplyToTask: handleReplyToTask,
    }),
    [handleReplyToTask, messages, tasksById],
  )

  return (
    <CommunityPreviewProfileOwner profiles={TASK_BOARD_PROFILES}>
      <DesktopTaskDetailContext value={detailCtxValue}>
        <div className="flex h-screen w-screen overflow-hidden">
          <CommunityShellLayout
            breakpoint="desktop"
            surface="list"
            shellThemeScope={shellThemeScope}
            userBarClearancePx={clearancePx}
            rail={(
              <ServerRail
                servers={servers}
                folders={[]}
                activeServerId="demo-studio"
                view="server"
                homeUnread
                homeUnreadCount={3}
                bottomInset={clearancePx}
                onHome={fn()}
                onThreads={fn()}
                onServer={fn()}
                onServerNavigate={fn()}
                footer={(
                  <ActiveSessionsRailCounterView
                    snapshot={snapshot}
                    initialOpen={initialComboOpen}
                    tasks={ALL_BOTS_TASKS}
                    initialCard={initialCard}
                    initialGroupBy={initialGroupBy}
                    selectedTaskId={activeTaskId}
                    onSelectTask={handleSelectTask}
                  />
                )}
              />
            )}
            sidebar={(
              <ChannelSidebarTreeOwner
                scopeKey={`storybook:combo-v5-${themeMode}`}
                categories={DEMO_CHANNELS["demo-studio"] ?? []}
                serverName="Studio"
                activeChannel={activeChannel}
                setActiveChannel={setActiveChannel}
                isAdmin
                currentUserId="tb-maya"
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
            )}
            main={(
              <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
                <DesktopChatPane slotId="task-board-v5">
                  <DesktopChannelPaneContent
                    messages={messages}
                    activeTaskId={activeTaskId}
                    scrollToMessageId={scrollToMessageId}
                    onScrollTargetConsumed={() => setScrollToMessageId(null)}
                    initialPaneTaskId={initialPaneTaskId}
                    registerOpener={(opener) => { openPaneTaskRef.current = opener }}
                  />
                </DesktopChatPane>
              </div>
            )}
            userBar={(
              <UserBar
                breakpoint="desktop"
                user={{
                  id: "tb-maya",
                  name: "Maya",
                  avatar: "avatar:beam:Maya",
                  presence: "online",
                  runningBotCount: snapshot.botGroups.filter((group) => group.isWorking).length,
                }}
                inboxBar={(
                  <InboxDockTrigger
                    breakpoint="desktop"
                    hasUnread
                    unreadCount={3}
                    todoCount={1}
                    open={false}
                    onOpenChange={fn()}
                  />
                )}
                hasUnread={false}
                inboxOpen={false}
                onInboxOpenChange={fn()}
                onOpenProfile={fn()}
                onEditProfile={fn()}
              />
            )}
          />
        </div>
      </DesktopTaskDetailContext>
    </CommunityPreviewProfileOwner>
  )
}

function MobileTaskSheetScene({
  themeMode = "light",
  initialTaskId = "task-alli-header",
  initialComboOpen = false,
}: {
  themeMode?: "light" | "dark"
  initialTaskId?: string | null
  initialComboOpen?: boolean
}) {
  const [messages, setMessages] = useState<Msg[]>(INITIAL_CHANNEL_MESSAGES)
  const [activeTaskId, setActiveTaskId] = useState<string | null>(initialTaskId)
  const activeTask = useMemo(
    () => (activeTaskId ? ALL_BOTS_TASKS.find((t) => t.id === activeTaskId) ?? null : null),
    [activeTaskId],
  )
  const shellThemeScope = useMemo(
    () => createThemeScope({ scopeId: `storybook-mobile-v5-${themeMode}`, packId: "technostalgia", mode: themeMode }),
    [themeMode],
  )
  const clearancePx = resolveCommunityUserBarClearancePx("mobile")
  const servers = DEMO_SERVERS.map((server, index) => ({
    ...server,
    active: index === 0,
    unread: index === 1,
    mentions: index === 1 ? 2 : 0,
  }))

  const handleReply = useCallback((task: BotTask, text: string) => {
    setMessages((prev) => {
      const source = prev.find((m) => m.id === task.messageId)
      const nextSeq = prev.reduce((max, m) => Math.max(max, m.seq ?? 0), 0) + 1
      return [
        ...prev,
        {
          id: `mob-reply-${Date.now()}`,
          type: "chat",
          seq: nextSeq,
          authorId: "tb-maya",
          authorName: "Maya",
          content: text,
          replyTo: {
            id: task.messageId,
            authorId: source?.authorId ?? "tb-maya",
            authorName: source?.authorName ?? "Maya",
            text: source?.content ?? task.title,
          },
          createdAt: new Date().toISOString(),
        },
      ]
    })
  }, [])

  return (
    <CommunityPreviewProfileOwner profiles={TASK_BOARD_PROFILES}>
      <div className="flex h-dvh w-screen overflow-hidden">
        <CommunityShellLayout
          breakpoint="mobile"
          surface="list"
          shellThemeScope={shellThemeScope}
          userBarClearancePx={clearancePx}
          rail={(
            <ServerRail
              servers={servers}
              folders={[]}
              activeServerId="demo-studio"
              view="server"
              homeUnread
              homeUnreadCount={3}
              bottomInset={clearancePx}
              onHome={fn()}
              onThreads={fn()}
              onServer={fn()}
              onServerNavigate={fn()}
              footer={(
                <ActiveSessionsRailCounterView
                  snapshot={LIVE_SNAPSHOT}
                  initialOpen={initialComboOpen}
                  tasks={ALL_BOTS_TASKS}
                  initialCard="tasks"
                  onSelectTask={(task) => setActiveTaskId(task.id)}
                />
              )}
            />
          )}
          sidebar={(
            <ChannelSidebarTreeOwner
              scopeKey={`storybook:mobile-v5-${themeMode}`}
              categories={DEMO_CHANNELS["demo-studio"] ?? []}
              serverName="Studio"
              activeChannel="demo-design-review"
              setActiveChannel={fn()}
              isAdmin
              currentUserId="tb-maya"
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
          )}
          main={null}
          userBar={(
            <UserBar
              breakpoint="mobile"
              user={{
                id: "tb-maya",
                name: "Maya",
                avatar: "avatar:beam:Maya",
                presence: "online",
                runningBotCount: LIVE_SNAPSHOT.botGroups.filter((group) => group.isWorking).length,
              }}
              inboxBar={(
                <InboxDockTrigger
                  breakpoint="mobile"
                  hasUnread
                  unreadCount={3}
                  todoCount={1}
                  open={false}
                  onOpenChange={fn()}
                />
              )}
              hasUnread={false}
              inboxOpen={false}
              onInboxOpenChange={fn()}
              onOpenProfile={fn()}
              onEditProfile={fn()}
            />
          )}
        />

        <CommunitySheet
          open={Boolean(activeTask)}
          onOpenChange={(next) => { if (!next) setActiveTaskId(null) }}
          title="Task"
          bodyScrollable={false}
          bodyClassName="flex min-h-0 flex-1 flex-col p-0"
          contentTestId="mobile-task-sheet"
        >
          {activeTask && (
            <TaskDetailView
              task={activeTask}
              channelMessages={messages}
              members={TASK_BOARD_MEMBERS}
              viewerUserId="tb-maya"
              onJumpToMessage={() => setActiveTaskId(null)}
              onReply={handleReply}
            />
          )}
        </CommunitySheet>
      </div>
    </CommunityPreviewProfileOwner>
  )
}

const meta = {
  title: "Web/Business/Task board",
  tags: ["ai-generated"],
  parameters: { layout: "fullscreen" },
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const DesktopLiveCardCleanLight: Story = {
  render: () => (
    <DesktopComboSidePanelScene
      themeMode="light"
      snapshot={LIVE_SNAPSHOT}
      initialComboOpen
      initialCard="live"
    />
  ),
}

export const DesktopSidePanelTabLight: Story = {
  render: () => (
    <DesktopComboSidePanelScene
      themeMode="light"
      snapshot={LIVE_SNAPSHOT}
      initialComboOpen={false}
      initialPaneTaskId="task-alli-header"
    />
  ),
}

export const DesktopSidePanelTabDark: Story = {
  globals: { theme: "dark" },
  render: () => (
    <DesktopComboSidePanelScene
      themeMode="dark"
      snapshot={LIVE_SNAPSHOT}
      initialComboOpen={false}
      initialPaneTaskId="task-alli-header"
    />
  ),
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(
        document.documentElement.classList.contains("dark")
        || Boolean(canvasElement.closest('[data-tn-mode="dark"]')),
      ).toBe(true)
      await expect(document.querySelector('[data-slot="task-detail-view"]')).not.toBeNull()
    })
  },
}

export const DesktopComboTasksToPaneLight: Story = {
  render: () => (
    <DesktopComboSidePanelScene
      themeMode="light"
      snapshot={EMPTY_ACTIVE_SESSIONS_SNAPSHOT}
      initialComboOpen
      initialCard="tasks"
    />
  ),
}

export const MobileTaskSheetLight: Story = {
  render: () => (
    <MobileTaskSheetScene
      themeMode="light"
      initialTaskId="task-alli-header"
    />
  ),
}

export const MobileTaskSheetDark: Story = {
  globals: { theme: "dark" },
  render: () => (
    <MobileTaskSheetScene
      themeMode="dark"
      initialTaskId="task-alli-header"
    />
  ),
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(
        document.documentElement.classList.contains("dark")
        || Boolean(canvasElement.closest('[data-tn-mode="dark"]')),
      ).toBe(true)
      await expect(document.querySelector('[data-testid="mobile-task-sheet"]')).not.toBeNull()
    })
  },
}

export const MobileComboToSheetLight: Story = {
  render: () => (
    <MobileTaskSheetScene
      themeMode="light"
      initialTaskId={null}
      initialComboOpen
    />
  ),
}
