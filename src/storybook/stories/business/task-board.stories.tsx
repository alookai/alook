import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, waitFor } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { CommunityPreviewProfileOwner } from "@/stores/community/profile-preview"
import { CommunityShellLayout } from "@/components/community/shell/community-shell-layout"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { RailLowerMenuView, RailStatusDockView } from "@/components/community/shell/rail/rail-status-dock"
import { InboxDockTrigger } from "@/components/community/shell/inbox/inbox-dock-trigger"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import { resolveCommunityUserBarClearancePx } from "@/components/community/shell/shell-frame-geometry"
import { DesktopChatPane } from "@/components/community/shell/desktop-tabs/desktop-chat-pane"
import { useOpenDesktopPane } from "@/contexts/community/desktop-pane-context"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { MessageList } from "@/components/community/messages/list/message-list"
import { Composer } from "@/components/community/messages/composer/composer"
import { ConversationFooterShell, ConversationFooterSlotProvider } from "@/components/community/messages/composer/conversation-footer-shell"
import { AppSurface } from "@/components/ui/app-surface"
import { DEMO_CHANNELS, DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import { createThemeScope } from "@/lib/theme/pack-contract"
import { EMPTY_ACTIVE_SESSIONS_SNAPSHOT, type ActiveSessionsSnapshot } from "@/lib/community/rail/active-sessions-model"
import { TaskDetailSheet } from "@/components/community/tasks/task-detail-sheet"
import type { TaskReplySendInput } from "@/components/community/tasks/task-detail-view"
import { presentMessageAttachment } from "@/lib/community/media/attachment-presentation"
import { toOptimisticReplyPreview } from "@/lib/community/messages/reply-preview"
import { formatTaskPlainText, type BotTask, type BotTaskDetailResponse, type BotTaskEvent, type TaskDetailMsg } from "@/lib/community/models/bot-task"
import type { Msg } from "@/lib/community/models/message"
import type { CommunityProfile, Member } from "@/lib/community/models/people"

const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString()

const DEMO_USERS: CommunityProfile[] = [
  { id: "tb-maya", name: "Maya", avatar: "avatar:beam:Maya", discriminator: "1001", presence: "online", aboutMe: "Product lead." },
  { id: "tb-jordan", name: "Jordan", avatar: "avatar:beam:Jordan", discriminator: "1002", presence: "online", aboutMe: "Frontend systems." },
  { id: "tb-alli", name: "Alli", avatar: "avatar:beam:Alli", discriminator: "1003", presence: "online", aboutMe: "Design bot." },
  { id: "tb-alex", name: "Claudette", avatar: "avatar:beam:Alex", discriminator: "1004", presence: "online", aboutMe: "Release bot." },
  { id: "tb-sam", name: "Cecilia", avatar: "avatar:beam:Sam", discriminator: "1005", presence: "online", aboutMe: "Architecture bot." },
]

const PROFILES = new Map(DEMO_USERS.map((p) => [p.id, p]))
const MEMBERS: Member[] = DEMO_USERS.map((p) => ({
  id: p.id, userId: p.id, name: p.name!, avatar: p.avatar!, avatarVersion: 0,
  discriminator: p.discriminator ?? "", status: p.presence ?? "online", sub: p.aboutMe ?? "",
  role: p.id === "tb-maya" ? "owner" : "member",
}))

const LIVE_SNAPSHOT: ActiveSessionsSnapshot = {
  total: 2,
  tier: "warm",
  botGroups: [
    {
      botId: "tb-alli", name: "Alli", avatar: "avatar:beam:Alli", isWorking: true, modelProvider: "agy", modelLabel: "gemini-4-neon",
      tasks: [{ id: "clone-alli-1", purpose: "Audit dark-mode hairline contrast across 390px and 1440px", status: "working", createdAt: ago(12), workingSince: ago(8), backend: "agy", model: "gemini-4-neon" }],
    },
  ],
}

const CHANNEL_MESSAGES: Msg[] = [
  { id: "msg-standup", type: "chat", seq: 38, authorId: "tb-maya", authorName: "Maya", content: "Morning standup notes are pinned above — drop any blockers before noon.", createdAt: ago(120) },
  { id: "msg-empty-state", type: "chat", seq: 39, authorId: "tb-maya", authorName: "Maya", content: "Thanks for trimming the onboarding empty-state copy down to one calm sentence.", createdAt: ago(95) },
  { id: "msg-hold-billing", type: "chat", seq: 36, authorId: "tb-maya", authorName: "Maya", content: "Pause the enterprise invoice export rewrite until after Q1 pricing lands.", createdAt: ago(70) },
  { id: "msg-release-prep", type: "chat", seq: 40, authorId: "tb-maya", authorName: "Maya", content: "Let's prep the **v0.1.111** release notes and run the web bundle check before we merge.", createdAt: ago(36) },
  {
    id: "msg-header-audit", type: "chat", seq: 41, authorId: "tb-maya", authorName: "Maya",
    content: "@Alli#6011 @Cecilia#7971 Fix **`Tasks` card** mobile swipe clipping and `TaskDetail` optimistic send",
    thread: {
      id: "th-header-discussion", name: "Tasks card and detail redesign", messageCount: 3, lastReplyAt: ago(14),
      participants: [
        { id: "tb-maya", name: "Maya", avatar: "avatar:beam:Maya", avatarVersion: 0 },
        { id: "tb-jordan", name: "Jordan", avatar: "avatar:beam:Jordan", avatarVersion: 0 },
      ],
      participantCount: 2,
    },
    createdAt: ago(28),
  },
  {
    id: "msg-header-reply-1", type: "chat", seq: 42, authorId: "tb-jordan", authorName: "Jordan",
    content: "Watch out for `overflow-x: clip` at 390px — swiping right slices the card edge clean off.",
    replyTo: { id: "msg-header-audit", authorId: "tb-maya", authorName: "Maya", text: "Fix Tasks card mobile swipe clipping and TaskDetail optimistic send" },
    createdAt: ago(18),
  },
]

const BLOCKER_VIEWER = { id: "demo-gus", name: "Lin", avatar: "/landing/people/lin.webp" }
const BLOCKER_JORDAN = { id: "tb-jordan", name: "Jordan", avatar: "avatar:beam:Jordan" }
const BLOCKER_MAYA = { id: "tb-maya", name: "Maya", avatar: "avatar:beam:Maya" }
const BLOCKER_CECILIA = { id: "tb-sam", name: "Cecilia", avatar: "avatar:beam:Sam" }

const ALL_BOTS_TASKS: BotTask[] = [
  {
    id: "msg-header-audit", messageId: "msg-header-audit", channelId: "demo-design-review", channelName: "design-review",
    serverId: "demo-studio", serverName: "Studio", messageSeq: 41,
    title: "Fix **`Tasks` card** swipe clipping",
    author: BLOCKER_VIEWER,
    status: "blocked", latestNote: "Need visual sign-off on `Blocked by you` section",
    blockedBy: [BLOCKER_VIEWER],
    createdAt: ago(26), updatedAt: ago(3),
    participants: [
      { botId: "tb-alli", botName: "Mira", botAvatar: "avatar:beam:Mira", status: "blocked", latestNote: "Need visual sign-off on `Blocked by you` section", blockedBy: [BLOCKER_VIEWER], createdAt: ago(26), updatedAt: ago(3) },
      { botId: "tb-sam", botName: "Sam", botAvatar: "avatar:beam:Sam", status: "done", latestNote: "Verified 390px `scrollWidth === 390` (0px overflow)", createdAt: ago(22), updatedAt: ago(9) },
    ],
  },
  {
    id: "msg-release-prep", messageId: "msg-release-prep", channelId: "demo-design-review", channelName: "release-ops",
    serverId: "demo-studio", serverName: "Studio", messageSeq: 40,
    title: "Sync **`v0.1.112`** desktop release notes",
    author: BLOCKER_MAYA,
    status: "blocked", latestNote: "Waiting on macOS signing check before tagging",
    blockedBy: [BLOCKER_VIEWER, BLOCKER_JORDAN],
    createdAt: ago(34), updatedAt: ago(6),
    participants: [{ botId: "tb-alex", botName: "Alex", botAvatar: "avatar:beam:Alex", status: "blocked", latestNote: "Waiting on macOS signing check before tagging", blockedBy: [BLOCKER_VIEWER, BLOCKER_JORDAN], createdAt: ago(34), updatedAt: ago(6) }],
  },
  {
    id: "msg-media-cache",
    messageId: "msg-media-cache",
    channelId: "demo-design-review",
    channelName: "media-perf",
    serverId: "demo-studio",
    serverName: "Studio",
    messageSeq: 42,
    // cjk-fixture
    title: "优化视频播放器首帧加载与缓存策略，确保弱网环境下流畅拖动进度条",
    author: BLOCKER_JORDAN,
    status: "blocked",
    latestNote: "Media range cache track green and ready for review",
    blockedBy: [BLOCKER_CECILIA],
    createdAt: ago(42),
    updatedAt: ago(24),
    participants: [
      {
        botId: "tb-alex",
        botName: "Alex",
        botAvatar: "avatar:beam:Alex",
        status: "blocked",
        latestNote: "Media range cache track green and ready for review",
        blockedBy: [BLOCKER_CECILIA],
        createdAt: ago(42),
        updatedAt: ago(24),
      },
      {
        botId: "tb-sam",
        botName: "Sam",
        botAvatar: "avatar:beam:Sam",
        status: "running",
        latestNote: "Auditing range cache headers",
        createdAt: ago(40),
        updatedAt: ago(18),
      },
    ],
  },
  {
    id: "msg-standup", messageId: "msg-standup", channelId: "demo-design-review", channelName: "ops-alerts",
    serverId: "demo-studio", serverName: "Studio", messageSeq: 38,
    title: "Upgrade acme.dev to monthly plan",
    author: BLOCKER_MAYA,
    status: "running", latestNote: "Confirming Stripe webhook before updating plan",
    createdAt: ago(58), updatedAt: ago(14),
    participants: [
      {
        botId: "tb-sam",
        botName: "Sam",
        botAvatar: "avatar:beam:Sam",
        status: "running",
        latestNote: "Confirming Stripe webhook before updating plan",
        createdAt: ago(58),
        updatedAt: ago(14),
      },
      {
        botId: "tb-alli",
        botName: "Mira",
        botAvatar: "avatar:beam:Mira",
        status: "running",
        latestNote: "Auditing billing retry logs",
        createdAt: ago(55),
        updatedAt: ago(15),
      },
      {
        botId: "tb-alex",
        botName: "Alex",
        botAvatar: "avatar:beam:Alex",
        status: "running",
        latestNote: "Checking invoice webhook signature",
        createdAt: ago(50),
        updatedAt: ago(16),
      },
      {
        botId: "tb-elwira",
        botName: "Elwira",
        botAvatar: "avatar:beam:Elwira",
        status: "running",
        latestNote: "Verifying daemon sync",
        createdAt: ago(48),
        updatedAt: ago(17),
      },
    ],
  },
  {
    id: "msg-r2-cache",
    messageId: "msg-r2-cache",
    channelId: "demo-design-review",
    channelName: "media-perf",
    serverId: "demo-studio",
    serverName: "Studio",
    messageSeq: 43,
    title: "Audit range cache hit ratio across mobile sessions",
    author: BLOCKER_JORDAN,
    status: "running",
    latestNote: null,
    createdAt: ago(32),
    updatedAt: ago(9),
    participants: [
      {
        botId: "tb-alli",
        botName: "Mira",
        botAvatar: "avatar:beam:Mira",
        status: "running",
        latestNote: null,
        createdAt: ago(32),
        updatedAt: ago(9),
      },
    ],
  },
  {
    id: "msg-hold-billing", messageId: "msg-hold-billing", channelId: "demo-design-review", channelName: "billing",
    serverId: "demo-studio", serverName: "Studio", messageSeq: 36,
    title: "Rewrite enterprise invoice PDF export",
    author: BLOCKER_VIEWER,
    status: "hold", latestNote: "Deferred until after Q1 pricing lands",
    holdBy: [BLOCKER_VIEWER],
    createdAt: ago(240), updatedAt: ago(70),
    participants: [{ botId: "tb-alli", botName: "Mira", botAvatar: "avatar:beam:Mira", status: "hold", latestNote: "Deferred until after Q1 pricing lands", holdBy: [BLOCKER_VIEWER], createdAt: ago(240), updatedAt: ago(70) }],
  },
  {
    id: "msg-hold-theme", messageId: "msg-hold-theme", channelId: "demo-design-review", channelName: "design-review",
    serverId: "demo-studio", serverName: "Studio", messageSeq: 35,
    title: "Explore seasonal soundpack for notifications",
    author: BLOCKER_MAYA,
    status: "hold", latestNote: "Revisit after mobile release wraps",
    holdBy: [BLOCKER_MAYA],
    createdAt: ago(360), updatedAt: ago(180),
    participants: [{ botId: "tb-alex", botName: "Alex", botAvatar: "avatar:beam:Alex", status: "hold", latestNote: "Revisit after mobile release wraps", holdBy: [BLOCKER_MAYA], createdAt: ago(360), updatedAt: ago(180) }],
  },
  {
    id: "msg-empty-state", messageId: "msg-empty-state", channelId: "demo-design-review", channelName: "design-review",
    serverId: "demo-studio", serverName: "Studio", messageSeq: 39, title: "Simplify onboarding empty-state copy",
    author: BLOCKER_MAYA,
    status: "done", latestNote: "Merged cleanly after light & dark review",
    createdAt: ago(130), updatedAt: ago(96),
    participants: [{ botId: "tb-alli", botName: "Mira", botAvatar: "avatar:beam:Mira", status: "done", latestNote: "Merged cleanly after light & dark review", createdAt: ago(130), updatedAt: ago(96) }],
  },
]

const TASK_EVENTS: Record<string, BotTaskEvent[]> = {
  "msg-header-audit": [
    { id: "e-alli-1", botId: "tb-alli", botName: "Mira", botAvatar: "avatar:beam:Mira", kind: "marked", note: "Started redesigning `BotTasksOverview` card and `TaskDetailView` header to match `DESIGN.md` 8/16px spacing.", createdAt: ago(25) },
    { id: "e-sam-1", botId: "tb-sam", botName: "Sam", botAvatar: "avatar:beam:Sam", kind: "marked", note: "Auditing `390px` horizontal overflow and touch-gesture clipping across mobile drawers.", createdAt: ago(22) },
    { id: "e-alli-2", botId: "tb-alli", botName: "Mira", botAvatar: "avatar:beam:Mira", kind: "progress", note: "Removed `By Bot` tab and grouped open tasks into `Blocked by you`, `Blocked`, and `Running` tiers.", createdAt: ago(15) },
    { id: "e-sam-2", botId: "tb-sam", botName: "Sam", botAvatar: "avatar:beam:Sam", kind: "done", note: "Verified 390px `scrollWidth === 390` and `0px` horizontal clipping during mid-swipe.", createdAt: ago(9) },
    {
      id: "e-alli-3",
      botId: "tb-alli",
      botName: "Mira",
      botAvatar: "avatar:beam:Mira",
      kind: "blocked",
      note: "Waiting on @Maya#1001 sign-off for /Studio#1001/design-review#41",
      blockedBy: [BLOCKER_VIEWER],
      createdAt: ago(3),
    },
  ],
  "msg-hold-billing": [
    { id: "e-hold-1", botId: "tb-alli", botName: "Mira", botAvatar: "avatar:beam:Mira", kind: "marked", note: "Drafted invoice PDF layout spec and table pagination rules.", createdAt: ago(235) },
    { id: "e-hold-2", botId: "tb-alli", botName: "Mira", botAvatar: "avatar:beam:Mira", kind: "progress", note: "Prototyped header logo and VAT breakdown columns.", createdAt: ago(150) },
    { id: "e-hold-3", botId: "tb-alli", botName: "Mira", botAvatar: "avatar:beam:Mira", kind: "hold", note: "Deferred until after Q1 pricing lands", holdBy: [BLOCKER_VIEWER], createdAt: ago(70) },
  ],
}

function previewDetailFor(messageId: string | null): BotTaskDetailResponse | undefined {
  const task = messageId ? ALL_BOTS_TASKS.find((t) => t.messageId === messageId) : undefined
  if (!task) return undefined
  return {
    task,
    sourceMessage: CHANNEL_MESSAGES.find((m) => m.id === task.messageId) ?? CHANNEL_MESSAGES[0]!,
    replies: CHANNEL_MESSAGES.filter((m) => m.replyTo?.id === task.messageId),
    events: TASK_EVENTS[task.id] ?? [],
    canReply: true,
  }
}

const PREVIEW_VIEWER = { id: "tb-maya", name: "Maya", avatar: "avatar:beam:Maya" }

function PreviewTaskDetailSheet({
  messageId, open, embedded, onOpenChange,
}: {
  messageId: string | null; open: boolean; embedded?: boolean; onOpenChange: (open: boolean) => void
}) {
  const [extraReplies, setExtraReplies] = useState<TaskDetailMsg[]>([])
  const createdUrlsRef = useRef<string[]>([])
  useEffect(() => () => {
    for (const url of createdUrlsRef.current.splice(0)) URL.revokeObjectURL(url)
  }, [])
  const base = useMemo(() => previewDetailFor(messageId), [messageId])
  const previewData = useMemo<BotTaskDetailResponse | undefined>(
    () => (base ? { ...base, replies: [...base.replies, ...extraReplies] } : undefined),
    [base, extraReplies],
  )
  const handlePreviewSend = useCallback((input: TaskReplySendInput) => {
    const attachments = input.attachments?.map((att) => {
      const url = att.previewObjectUrl ?? (typeof URL !== "undefined" && typeof URL.createObjectURL === "function" ? (() => { const u = URL.createObjectURL(att.file); createdUrlsRef.current.push(u); return u })() : "")
      return presentMessageAttachment({ name: att.file.name, url, contentType: att.file.type, sizeBytes: att.file.size, width: att.width, height: att.height, ...(att.displayMode != null ? { displayMode: att.displayMode } : {}) })
    })
    setExtraReplies((prev) => [...prev, {
      id: `preview-${Date.now()}-${prev.length}`,
      channelId: input.targetChannelId ?? base?.task.channelId,
      type: "chat",
      authorId: PREVIEW_VIEWER.id,
      authorName: PREVIEW_VIEWER.name,
      authorAvatar: PREVIEW_VIEWER.avatar,
      content: input.content,
      ...(input.replyTo ? { replyTo: toOptimisticReplyPreview(input.replyTo) } : {}),
      ...(attachments?.length ? { attachments } : {}),
      createdAt: new Date().toISOString(),
    }])
    return true
  }, [base?.task.channelId])
  return (
    <TaskDetailSheet
      messageId={messageId}
      previewData={previewData}
      previewMembers={MEMBERS}
      previewViewer={PREVIEW_VIEWER}
      open={open}
      embedded={embedded}
      onPreviewSend={handlePreviewSend}
      onOpenChange={onOpenChange}
    />
  )
}

function DesktopChannelPaneContent({
  initialPaneTaskId, registerOpener,
}: {
  initialPaneTaskId?: string | null
  registerOpener: (fn: (task: BotTask) => void) => void
}) {
  const openDesktopPane = useOpenDesktopPane()
  const openedRef = useRef(false)
  const openTaskTab = useCallback((task: BotTask) => {
    openDesktopPane?.({
      key: `task:${task.id}`,
      title: formatTaskPlainText(task.title, task.participants.map((p) => p.botName)),
      icon: "tasks",
      body: (dismiss) => <PreviewTaskDetailSheet messageId={task.messageId} open embedded onOpenChange={(next) => { if (!next) dismiss() }} />,
    })
  }, [openDesktopPane])

  useEffect(() => { registerOpener(openTaskTab) }, [openTaskTab, registerOpener])
  useEffect(() => {
    if (!initialPaneTaskId || openedRef.current || !openDesktopPane) return
    const target = ALL_BOTS_TASKS.find((t) => t.id === initialPaneTaskId)
    if (!target) return
    openedRef.current = true
    openTaskTab(target)
  }, [initialPaneTaskId, openDesktopPane, openTaskTab])

  const tasksByMessageId = useMemo(() => new Map(ALL_BOTS_TASKS.map((t) => [t.messageId, t])), [])

  return (
    <AppSurface className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-(--shell-radius)">
      <ChannelHeader channel="design-review" kind="text" rightPanel={null} onToggle={fn()} onSetNotifLevel={fn()} />
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <ConversationFooterSlotProvider reserveAccessorySlot>
          <div data-slot="community-message-list-clip" className="relative z-1 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <MessageList
              channelId="demo-design-review" channel="design-review" messages={CHANNEL_MESSAGES}
              viewerUserId="tb-maya" historyStartKnown tasksByMessageId={tasksByMessageId}
              onOpenTask={openTaskTab} onOpenThread={fn()} onReply={fn()} onCopy={fn()}
            />
          </div>
          <ConversationFooterShell className="relative z-1">
            <Composer channel="design-review" context="channel" members={MEMBERS} sendContract="accepted" autoFocus={false} onAcceptSend={() => true} />
          </ConversationFooterShell>
        </ConversationFooterSlotProvider>
      </div>
    </AppSurface>
  )
}

const OVERFLOW_SERVERS = Array.from({ length: 15 }, (_, idx) => ({
  id: idx < DEMO_SERVERS.length ? DEMO_SERVERS[idx]!.id : `demo-extra-${idx + 1}`,
  name: idx < DEMO_SERVERS.length ? DEMO_SERVERS[idx]!.name : `Workspace ${idx + 1}`,
  initial: idx < DEMO_SERVERS.length ? DEMO_SERVERS[idx]!.initial : `W${idx + 1}`,
  active: idx === 0,
  unread: idx === 1,
  mentions: idx === 1 ? 2 : 0,
}))

function TaskBoardScene({
  breakpoint = "desktop", themeMode = "light", snapshot = LIVE_SNAPSHOT,
  initialComboOpen = false, initialTasksOpen = false, initialTaskId = null,
  overflowRail = false, tasks = ALL_BOTS_TASKS,
}: {
  breakpoint?: "desktop" | "mobile"; themeMode?: "light" | "dark"; snapshot?: ActiveSessionsSnapshot
  initialComboOpen?: boolean; initialTasksOpen?: boolean; initialTaskId?: string | null
  overflowRail?: boolean; tasks?: BotTask[]
}) {
  const [activeChannel, setActiveChannel] = useState("demo-design-review")
  const [showCombo, setShowCombo] = useState(true)
  const [showTasks, setShowTasks] = useState(true)
  const [mobileTaskId, setMobileTaskId] = useState<string | null>(breakpoint === "mobile" ? initialTaskId : null)
  const openPaneTaskRef = useRef<((task: BotTask) => void) | null>(null)
  const shellThemeScope = useMemo(() => createThemeScope({ scopeId: `storybook-tb-${breakpoint}-${themeMode}`, packId: "technostalgia", mode: themeMode }), [breakpoint, themeMode])
  const clearancePx = resolveCommunityUserBarClearancePx(breakpoint)
  const servers = overflowRail
    ? OVERFLOW_SERVERS
    : DEMO_SERVERS.map((s, i) => ({ ...s, active: i === 0, unread: i === 1, mentions: i === 1 ? 2 : 0 }))

  const handleSelectTask = useCallback((task: BotTask) => {
    if (breakpoint === "mobile") setMobileTaskId(task.messageId)
    else openPaneTaskRef.current?.(task)
  }, [breakpoint])

  return (
    <CommunityPreviewProfileOwner profiles={PROFILES}>
      <div className={breakpoint === "mobile" ? "flex h-dvh w-screen overflow-hidden" : "flex h-screen w-screen overflow-hidden"}>
        <CommunityShellLayout
          breakpoint={breakpoint} surface="list" shellThemeScope={shellThemeScope} userBarClearancePx={clearancePx}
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
              onServer={fn()}
              onServerNavigate={fn()}
              footer={(
                <RailStatusDockView
                  snapshot={snapshot}
                  tasks={tasks}
                  showCombo={showCombo}
                  showTasks={showTasks}
                  initialComboOpen={initialComboOpen}
                  initialTasksOpen={initialTasksOpen}
                  onSelectTask={handleSelectTask}
                />
              )}
              renderLowerSection={(content) => (
                <RailLowerMenuView
                  showCombo={showCombo}
                  showTasks={showTasks}
                  onToggleCombo={setShowCombo}
                  onToggleTasks={setShowTasks}
                >
                  {content}
                </RailLowerMenuView>
              )}
            />
          )}
          sidebar={<ChannelSidebarTreeOwner scopeKey={`storybook:tb-${breakpoint}-${themeMode}`} categories={DEMO_CHANNELS["demo-studio"] ?? []} serverName="Studio" activeChannel={activeChannel} setActiveChannel={setActiveChannel} isAdmin currentUserId="tb-maya" serverId="demo-studio" onOpenSettings={fn()} onCreateChannel={fn()} onCreateCategory={fn()} onDeleteChannel={fn()} onDeleteCategory={fn()} onUpdateCategory={fn()} onRenameChannel={fn()} onReorderCategories={fn()} onReorderChannels={fn()} />}
          main={breakpoint === "desktop" ? (
            <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
              <DesktopChatPane slotId="task-board">
                <DesktopChannelPaneContent initialPaneTaskId={initialTaskId} registerOpener={(opener) => { openPaneTaskRef.current = opener }} />
              </DesktopChatPane>
            </div>
          ) : null}
          userBar={<UserBar breakpoint={breakpoint} user={{ id: "tb-maya", name: "Maya", avatar: "avatar:beam:Maya", presence: "online", runningBotCount: snapshot.botGroups.filter((g) => g.isWorking).length }} inboxBar={<InboxDockTrigger breakpoint={breakpoint} hasUnread unreadCount={3} todoCount={1} open={false} onOpenChange={fn()} />} hasUnread={false} inboxOpen={false} onInboxOpenChange={fn()} onOpenProfile={fn()} onEditProfile={fn()} />}
        />
        {breakpoint === "mobile" && (
          <PreviewTaskDetailSheet messageId={mobileTaskId} open={Boolean(mobileTaskId)} onOpenChange={(next) => { if (!next) setMobileTaskId(null) }} />
        )}
      </div>
    </CommunityPreviewProfileOwner>
  )
}

const meta = {
  title: "Web/Business/Task board",
  component: TaskBoardScene,
  tags: ["ai-generated"],
  parameters: { layout: "fullscreen" },
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
} satisfies Meta<typeof TaskBoardScene>

export default meta
type Story = StoryObj<typeof meta>

export const DesktopComboAndSidePanelLight: Story = {
  args: { breakpoint: "desktop", themeMode: "light", initialComboOpen: true, initialTasksOpen: false, initialTaskId: "msg-header-audit" },
  render: (args) => <TaskBoardScene {...args} />,
}
async function assertTaskDetailOptionBGeometry(root: HTMLElement) {
  const header = root.querySelector<HTMLElement>('[data-slot="task-detail-header"]')!
  await expect(header).not.toBeNull()
  await expect(getComputedStyle(header).borderBottomWidth).toBe("0px")
  await expect(header.querySelector("h2")).toBeNull()

  const rootRect = root.getBoundingClientRect()
  for (const timeEl of root.querySelectorAll<HTMLElement>("time")) {
    const tr = timeEl.getBoundingClientRect()
    await expect(tr.right).toBeLessThanOrEqual(rootRect.right + 1)
    await expect(getComputedStyle(timeEl).fontFamily.toLowerCase()).not.toContain("mono")
  }

  const sourceAuthor = root.querySelector<HTMLElement>(
    '[data-slot="task-source-message"] [data-message-author-line]',
  )!
  await expect(sourceAuthor).not.toBeNull()
  const sourceLeft = sourceAuthor.getBoundingClientRect().left

  const events = [...root.querySelectorAll<HTMLElement>('[data-slot="task-progress-event"]')]
  await expect(events.length).toBeGreaterThanOrEqual(3)
  for (const ev of events) {
    const statusLane = ev.querySelector<HTMLElement>('[data-slot="task-event-status"]')!
    const evHeader = ev.querySelector<HTMLElement>('[data-slot="task-event-header"]')!
    const evNote = ev.querySelector<HTMLElement>('[data-slot="task-event-note"]')!
    await expect(statusLane.querySelector("[data-task-status-glyph]")).not.toBeNull()
    await expect(statusLane.querySelector('[data-slot="task-event-bot-avatar"]')).toBeNull()
    await expect(evHeader.querySelector('[data-slot="task-event-bot-avatar"]')).not.toBeNull()
    await expect(Math.abs(evHeader.getBoundingClientRect().left - sourceLeft)).toBeLessThanOrEqual(1)
    await expect(Math.abs(evNote.getBoundingClientRect().left - sourceLeft)).toBeLessThanOrEqual(1)
    const verticalGap = evNote.getBoundingClientRect().top - evHeader.getBoundingClientRect().bottom
    await expect(verticalGap).toBeGreaterThanOrEqual(1)
    await expect(verticalGap).toBeLessThanOrEqual(8)
  }
}

export const DesktopSidePanelTabDark: Story = {
  globals: { theme: "dark" },
  args: { breakpoint: "desktop", themeMode: "dark", initialComboOpen: false, initialTasksOpen: false, initialTaskId: "msg-header-audit" },
  render: (args) => <TaskBoardScene {...args} />,
  play: async ({ canvasElement }) => {
    const detail = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-slot="task-detail-view"]')
      if (!el?.querySelector('[data-slot="task-progress-event"]')) throw new Error("Waiting for TaskDetailView")
      return el
    })
    await expect(
      document.documentElement.classList.contains("dark")
      || Boolean(canvasElement.closest('[data-tn-mode="dark"]')),
    ).toBe(true)
    await assertTaskDetailOptionBGeometry(detail)
  },
}
export const DesktopIdleTasksLight: Story = {
  render: () => <TaskBoardScene breakpoint="desktop" themeMode="light" snapshot={EMPTY_ACTIVE_SESSIONS_SNAPSHOT} initialTasksOpen />,
}
function measureTextBaselineY(el: HTMLElement): number {
  const probe = document.createElement("span")
  probe.setAttribute("aria-hidden", "true")
  probe.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline;overflow:hidden"
  el.appendChild(probe)
  try {
    return probe.getBoundingClientRect().bottom
  } finally {
    probe.remove()
  }
}

async function assertSwitchTabBaselineAtCurrentScale(tabsList: HTMLElement): Promise<void> {
  const rootFontSizePx = parseFloat(getComputedStyle(document.documentElement).fontSize)
  await expect(tabsList.scrollWidth).toBeLessThanOrEqual(tabsList.clientWidth + 1)
  for (const tabId of ["overview-tab-needs_you", "overview-tab-active", "overview-tab-hold"]) {
    const trigger = tabsList.querySelector<HTMLElement>(`[data-testid="${tabId}"]`)!
    await expect(trigger).not.toBeNull()
    await expect(trigger.scrollWidth).toBeLessThanOrEqual(trigger.clientWidth + 1)
    const labelGroup = trigger.querySelector<HTMLElement>('[data-slot="overview-switch-label"]')!
    await expect(labelGroup).not.toBeNull()
    await expect(labelGroup.parentElement).toBe(trigger)
    await expect(getComputedStyle(labelGroup).alignItems).toBe("baseline")
    const labelSpan = labelGroup.children[0] as HTMLElement
    const countSpan = labelGroup.children[1] as HTMLElement
    const labelCs = getComputedStyle(labelSpan)
    const countCs = getComputedStyle(countSpan)
    await expect(countCs.fontFamily).toBe(labelCs.fontFamily)
    await expect(Math.abs(parseFloat(countCs.fontSize) - 0.6875 * rootFontSizePx)).toBeLessThanOrEqual(0.15)
    await expect(countCs.transform).toBe("none")
    const baselineDelta = Math.abs(measureTextBaselineY(countSpan) - measureTextBaselineY(labelSpan))
    await expect(baselineDelta).toBeLessThanOrEqual(0.5)
    if (tabId === "overview-tab-needs_you") {
      const dot = [...trigger.children].find((child) => child !== labelGroup) as HTMLElement | undefined
      await expect(dot).toBeDefined()
      const triggerRect = trigger.getBoundingClientRect()
      const dotRect = dot!.getBoundingClientRect()
      const triggerCenterY = triggerRect.top + triggerRect.height / 2
      const dotCenterY = dotRect.top + dotRect.height / 2
      await expect(Math.abs(dotCenterY - triggerCenterY)).toBeLessThanOrEqual(1)
    }
  }
}

async function assertSwitchTabBaselineAlignment(tabsList: HTMLElement): Promise<void> {
  await document.fonts?.ready
  await waitFor(async () => {
    await assertSwitchTabBaselineAtCurrentScale(tabsList)
  })
  const prevFontSize = document.documentElement.style.fontSize
  document.documentElement.style.fontSize = "20px"
  try {
    await waitFor(async () => {
      await assertSwitchTabBaselineAtCurrentScale(tabsList)
    })
  } finally {
    document.documentElement.style.fontSize = prevFontSize
  }
}

export const DesktopTasksCardLight: Story = {
  args: { breakpoint: "desktop", themeMode: "light", initialComboOpen: false, initialTasksOpen: true, initialTaskId: null },
  render: (args) => <TaskBoardScene {...args} />,
  play: async () => {
    const popover = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-testid="community-server-rail-tasks-popover"]')
      if (!el?.querySelector('[data-slot="bot-tasks-overview-header"]')) throw new Error("Waiting for Tasks popover")
      if (el.hasAttribute("data-starting-style")) throw new Error("Waiting for popover mount")
      if (getComputedStyle(el).transform !== "none") throw new Error("Waiting for popover entrance")
      return el
    })
    const header = popover.querySelector<HTMLElement>('[data-slot="bot-tasks-overview-header"]')!
    const heading = popover.querySelector<HTMLElement>('[data-slot="bot-tasks-overview-heading"]')!
    const tabsList = popover.querySelector<HTMLElement>('[data-testid="overview-status-tabs"]')!
    const needsYouTab = popover.querySelector<HTMLElement>('[data-testid="overview-tab-needs_you"]')!
    const activeTab = popover.querySelector<HTMLElement>('[data-testid="overview-tab-active"]')!
    const holdTab = popover.querySelector<HTMLElement>('[data-testid="overview-tab-hold"]')!
    await expect(popover.offsetWidth).toBe(320)
    await expect(header.textContent?.trim()).toBe("Tasks")
    const indicator = tabsList.querySelector<HTMLElement>('[data-slot="tabs-indicator"]')
    await expect(indicator).not.toBeNull()
    const prevHtmlMode = document.documentElement.getAttribute("data-tn-mode")
    const prevBodyMode = document.body.getAttribute("data-tn-mode")
    const prevPopoverMode = popover.getAttribute("data-tn-mode")
    document.documentElement.setAttribute("data-tn-mode", "dark")
    document.body.setAttribute("data-tn-mode", "dark")
    popover.setAttribute("data-tn-mode", "light")
    try {
      const lightBg = getComputedStyle(indicator!).backgroundImage
      await expect(lightBg).toContain("rgb(255, 254, 251)")
      await expect(lightBg).not.toContain("radial-gradient")
      await expect(lightBg).not.toContain("rgb(37, 39, 46)")
      await expect(getComputedStyle(tabsList).backgroundColor).toBe("rgb(239, 231, 216)")
      await expect(getComputedStyle(needsYouTab).color).toBe("rgb(31, 26, 21)")
    } finally {
      if (prevHtmlMode === null) document.documentElement.removeAttribute("data-tn-mode")
      else document.documentElement.setAttribute("data-tn-mode", prevHtmlMode)
      if (prevBodyMode === null) document.body.removeAttribute("data-tn-mode")
      else document.body.setAttribute("data-tn-mode", prevBodyMode)
      if (prevPopoverMode === null) popover.removeAttribute("data-tn-mode")
      else popover.setAttribute("data-tn-mode", prevPopoverMode)
    }
    await expect(getComputedStyle(header).borderBottomWidth).toBe("0px")
    await expect(needsYouTab.getAttribute("aria-selected")).toBe("true")
    await expect(tabsList.scrollWidth).toBeLessThanOrEqual(tabsList.clientWidth + 1)
    for (const trigger of tabsList.querySelectorAll<HTMLElement>('[role="tab"]')) {
      await expect(trigger.scrollWidth).toBeLessThanOrEqual(trigger.clientWidth + 1)
    }

    // Verify heading/row left alignment, centered 28px TabsList size="sm", and normal Needs-you row surface
    let basePopRect!: DOMRect
    let baseTabsRect!: DOMRect
    await waitFor(async () => {
      const firstRow = popover.querySelector<HTMLElement>('[data-slot="overview-task-row"]')!
      const popRect = popover.getBoundingClientRect()
      const tabsRect = tabsList.getBoundingClientRect()
      const headingLeft = heading.getBoundingClientRect().left
      const rowLeft = firstRow.getBoundingClientRect().left
      await expect(Math.abs(headingLeft - rowLeft)).toBeLessThanOrEqual(0.5)
      await expect(tabsList.dataset.size).toBe("sm")
      await expect(Math.abs(tabsRect.height - 28)).toBeLessThanOrEqual(0.5)
      await expect(tabsRect.width).toBeLessThan(popRect.width - 24)
      const popCenterX = popRect.left + popRect.width / 2
      const tabsCenterX = tabsRect.left + tabsRect.width / 2
      await expect(Math.abs(tabsCenterX - popCenterX)).toBeLessThanOrEqual(1)
      await expect(getComputedStyle(firstRow).backgroundColor).toBe("rgba(0, 0, 0, 0)")
      await expect(popover.querySelectorAll('hr, [data-slot="separator"]')).toHaveLength(0)
      basePopRect = popRect
      baseTabsRect = tabsRect
    })
    await assertSwitchTabBaselineAlignment(tabsList)

    // Switch to Active and verify 0.5px fixed-height + TabsList coordinate lock and #10099 row layout
    activeTab.click()
    const multiBotRow = await waitFor(() => {
      const row = popover.querySelector<HTMLElement>('[data-testid="overview-task-row-msg-standup"]')
      if (!row) throw new Error("Waiting for Active tab rows")
      return row
    })
    const activePopRect = popover.getBoundingClientRect()
    const activeTabsRect = tabsList.getBoundingClientRect()
    await expect(Math.abs(activePopRect.height - basePopRect.height)).toBeLessThanOrEqual(0.5)
    await expect(Math.abs(activeTabsRect.top - baseTabsRect.top)).toBeLessThanOrEqual(0.5)
    await expect(Math.abs(activeTabsRect.left - baseTabsRect.left)).toBeLessThanOrEqual(0.5)
    const locEl = multiBotRow.querySelector<HTMLElement>('[data-slot="overview-task-location"]')!
    const botsEl = multiBotRow.querySelector<HTMLElement>('[data-slot="overview-task-bots"]')!
    const titleEl = multiBotRow.querySelector<HTMLElement>('[data-slot="overview-task-title"]')!
    const locRect = locEl.getBoundingClientRect()
    const botsRect = botsEl.getBoundingClientRect()
    const titleRect = titleEl.getBoundingClientRect()
    const progressEl = multiBotRow.querySelector<HTMLElement>('[data-slot="overview-task-progress"]')!
    await expect(locRect.bottom).toBeLessThanOrEqual(titleRect.top + 1)
    await expect(botsRect.left).toBeGreaterThanOrEqual(locRect.right - 1)
    await expect(botsRect.bottom).toBeLessThanOrEqual(titleRect.top + 2)
    await expect(multiBotRow.querySelector('[data-slot="overview-task-actors"]')).toBeNull()
    await expect(
      multiBotRow.querySelector<HTMLElement>('[data-slot="overview-task-bots-extra"]')?.textContent,
    ).toBe("+1")
    const range = document.createRange()
    range.selectNodeContents(progressEl)
    const noteRects = [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1)
    const line2Rect = noteRects.find((r) => r.top > (noteRects[0]?.top ?? 0) + 6)
    if (line2Rect) {
      await expect(Math.abs(line2Rect.left - titleRect.left)).toBeLessThanOrEqual(0.5)
    }

    // Switch to On hold and back to Needs you — verify 0.5px fixed height & TabsList coordinate lock
    holdTab.click()
    await waitFor(async () => {
      await expect(holdTab.getAttribute("aria-selected")).toBe("true")
      await expect(popover.querySelector('[data-testid="overview-task-row-msg-hold-billing"]')).not.toBeNull()
      const holdPopRect = popover.getBoundingClientRect()
      const holdTabsRect = tabsList.getBoundingClientRect()
      await expect(Math.abs(holdPopRect.height - basePopRect.height)).toBeLessThanOrEqual(0.5)
      await expect(Math.abs(holdTabsRect.top - baseTabsRect.top)).toBeLessThanOrEqual(0.5)
      await expect(Math.abs(holdTabsRect.left - baseTabsRect.left)).toBeLessThanOrEqual(0.5)
    })
    needsYouTab.click()
    await waitFor(async () => {
      await expect(needsYouTab.getAttribute("aria-selected")).toBe("true")
    })
  },
}
export const DesktopTasksCardFixedHeightEmptyTabLight: Story = {
  args: {
    breakpoint: "desktop",
    themeMode: "light",
    initialComboOpen: false,
    initialTasksOpen: true,
    initialTaskId: null,
  },
  render: (args) => {
    const fixedHeightTasks: BotTask[] = [
      ALL_BOTS_TASKS[0]!,
      ALL_BOTS_TASKS[2]!,
      ALL_BOTS_TASKS[3]!,
      ALL_BOTS_TASKS[4]!,
      {
        ...ALL_BOTS_TASKS[3]!,
        id: "msg-fh-4",
        messageId: "msg-fh-4",
        channelName: "mobile-qa",
        title: "Verify mobile composer safe area",
      },
      {
        ...ALL_BOTS_TASKS[3]!,
        id: "msg-fh-5",
        messageId: "msg-fh-5",
        channelName: "infra",
        title: "Trim unread rollup query latency",
      },
    ]
    return <TaskBoardScene {...args} tasks={fixedHeightTasks} />
  },
  play: async () => {
    const popover = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-testid="community-server-rail-tasks-popover"]')
      if (!el?.querySelector('[data-testid="overview-status-tabs"]')) throw new Error("Waiting for Tasks popover")
      if (el.hasAttribute("data-starting-style")) throw new Error("Waiting for popover mount")
      if (getComputedStyle(el).transform !== "none") throw new Error("Waiting for popover entrance")
      return el
    })
    const tabsList = popover.querySelector<HTMLElement>('[data-testid="overview-status-tabs"]')!
    const activeTab = popover.querySelector<HTMLElement>('[data-testid="overview-tab-active"]')!
    const holdTab = popover.querySelector<HTMLElement>('[data-testid="overview-tab-hold"]')!
    const basePopRect = popover.getBoundingClientRect()
    const baseTabsRect = tabsList.getBoundingClientRect()
    await expect(Math.abs(baseTabsRect.height - 28)).toBeLessThanOrEqual(0.5)
    const tabsCenterX = baseTabsRect.left + baseTabsRect.width / 2
    const popCenterX = basePopRect.left + basePopRect.width / 2
    await expect(Math.abs(tabsCenterX - popCenterX)).toBeLessThanOrEqual(1)

    activeTab.click()
    await waitFor(async () => {
      await expect(activeTab.getAttribute("aria-selected")).toBe("true")
      await expect(Math.abs(popover.getBoundingClientRect().height - basePopRect.height)).toBeLessThanOrEqual(0.5)
      await expect(Math.abs(tabsList.getBoundingClientRect().top - baseTabsRect.top)).toBeLessThanOrEqual(0.5)
    })

    holdTab.click()
    await waitFor(async () => {
      await expect(holdTab.getAttribute("aria-selected")).toBe("true")
      const empty = popover.querySelector<HTMLElement>('[data-slot="empty-state"][data-compact]')
      await expect(empty).not.toBeNull()
      await expect(getComputedStyle(empty!, "::before").backgroundImage).toContain("radial-gradient")
      await expect(empty!.getBoundingClientRect().height).toBeGreaterThanOrEqual(280)
      await expect(Math.abs(popover.getBoundingClientRect().height - basePopRect.height)).toBeLessThanOrEqual(0.5)
      await expect(Math.abs(tabsList.getBoundingClientRect().top - baseTabsRect.top)).toBeLessThanOrEqual(0.5)
    })
  },
}
export const DesktopTasksCardTwoDigitCountsLight: Story = {
  args: {
    breakpoint: "desktop",
    themeMode: "light",
    initialComboOpen: false,
    initialTasksOpen: true,
    initialTaskId: null,
  },
  render: (args) => {
    const twoDigitTasks: BotTask[] = [
      ...Array.from({ length: 12 }, (_, idx) => ({
        ...ALL_BOTS_TASKS[0]!,
        id: `two-digit-by-you-${idx}`,
        messageId: `two-digit-by-you-${idx}`,
      })),
      ...Array.from({ length: 18 }, (_, idx) => ({
        ...ALL_BOTS_TASKS[3]!,
        id: `two-digit-active-${idx}`,
        messageId: `two-digit-active-${idx}`,
      })),
      ...Array.from({ length: 10 }, (_, idx) => ({
        ...ALL_BOTS_TASKS[5]!,
        id: `two-digit-hold-${idx}`,
        messageId: `two-digit-hold-${idx}`,
      })),
    ]
    return <TaskBoardScene {...args} tasks={twoDigitTasks} />
  },
  play: async () => {
    const popover = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-testid="community-server-rail-tasks-popover"]')
      if (!el?.querySelector('[data-testid="overview-status-tabs"]')) {
        throw new Error("Waiting for 2-digit Tasks popover")
      }
      return el
    })
    const tabsList = popover.querySelector<HTMLElement>('[data-testid="overview-status-tabs"]')!
    const needsYou = popover.querySelector<HTMLElement>('[data-testid="overview-tab-needs_you"]')!
    await expect(needsYou.textContent).toContain("12")
    await expect(tabsList.scrollWidth).toBeLessThanOrEqual(tabsList.clientWidth + 1)
    for (const trigger of tabsList.querySelectorAll<HTMLElement>('[role="tab"]')) {
      await expect(trigger.scrollWidth).toBeLessThanOrEqual(trigger.clientWidth + 1)
    }
  },
}
export const DesktopTasksCardDark: Story = {
  globals: { theme: "dark" },
  args: { breakpoint: "desktop", themeMode: "dark", initialComboOpen: false, initialTasksOpen: true, initialTaskId: null },
  render: (args) => <TaskBoardScene {...args} />,
  play: async ({ canvasElement }) => {
    const popover = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-testid="community-server-rail-tasks-popover"]')
      if (!el?.querySelector('[data-testid="overview-tab-needs_you"]')) {
        throw new Error("Waiting for dark Tasks popover")
      }
      return el
    })
    await expect(
      document.documentElement.classList.contains("dark") || Boolean(canvasElement.closest('[data-tn-mode="dark"]')),
    ).toBe(true)
    const tabsList = popover.querySelector<HTMLElement>('[data-testid="overview-status-tabs"]')!
    const needsYouTab = popover.querySelector<HTMLElement>('[data-testid="overview-tab-needs_you"]')!
    const indicator = tabsList.querySelector<HTMLElement>('[data-slot="tabs-indicator"]')
    await expect(indicator).not.toBeNull()
    const prevHtmlMode = document.documentElement.getAttribute("data-tn-mode")
    const prevBodyMode = document.body.getAttribute("data-tn-mode")
    const prevPopoverMode = popover.getAttribute("data-tn-mode")
    document.documentElement.setAttribute("data-tn-mode", "light")
    document.body.setAttribute("data-tn-mode", "light")
    popover.setAttribute("data-tn-mode", "dark")
    try {
      const darkBg = getComputedStyle(indicator!).backgroundImage
      await expect(darkBg).toContain("radial-gradient")
      await expect(darkBg).toContain("rgba(91, 124, 255,")
      await expect(darkBg).toContain("rgb(37, 39, 46)")
      await expect(darkBg).not.toContain("rgb(255, 254, 251)")
      await expect(getComputedStyle(tabsList).backgroundColor).toBe("rgb(5, 5, 5)")
      await expect(getComputedStyle(needsYouTab).color).toBe("rgb(237, 237, 237)")
    } finally {
      if (prevHtmlMode === null) document.documentElement.removeAttribute("data-tn-mode")
      else document.documentElement.setAttribute("data-tn-mode", prevHtmlMode)
      if (prevBodyMode === null) document.body.removeAttribute("data-tn-mode")
      else document.body.setAttribute("data-tn-mode", prevBodyMode)
      if (prevPopoverMode === null) popover.removeAttribute("data-tn-mode")
      else popover.setAttribute("data-tn-mode", prevPopoverMode)
    }
  },
}
export const MobileTasksCardLight: Story = {
  args: { breakpoint: "mobile", themeMode: "light", initialComboOpen: false, initialTasksOpen: true, initialTaskId: null },
  render: (args) => <TaskBoardScene {...args} />,
}
export const MobileTasksCardDark: Story = {
  globals: { theme: "dark", viewport: { value: "mobile2" } },
  args: { breakpoint: "mobile", themeMode: "dark", initialComboOpen: false, initialTasksOpen: true, initialTaskId: null },
  render: (args) => <TaskBoardScene {...args} />,
  play: async ({ canvasElement }) => {
    const popover = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-testid="community-server-rail-tasks-popover"]')
      if (!el?.querySelector('[data-slot="overview-task-row"]')) throw new Error("Waiting for mobile Tasks")
      if (el.hasAttribute("data-starting-style")) throw new Error("Waiting for popover mount")
      if (getComputedStyle(el).transform !== "none") throw new Error("Waiting for popover entrance")
      return el
    })
    await expect(window.innerWidth).toBeLessThan(640)
    await expect(
      document.documentElement.classList.contains("dark")
      || Boolean(canvasElement.closest('[data-tn-mode="dark"]')),
    ).toBe(true)

    const tabsList = popover.querySelector<HTMLElement>('[data-testid="overview-status-tabs"]')!
    const needsYouTab = popover.querySelector<HTMLElement>('[data-testid="overview-tab-needs_you"]')!
    const activeTab = popover.querySelector<HTMLElement>('[data-testid="overview-tab-active"]')!
    const rows = [...popover.querySelectorAll<HTMLElement>('[data-slot="overview-task-row"]')]
    const firstRow = rows[0]!
    const popRect = popover.getBoundingClientRect()
    const tabsRect = tabsList.getBoundingClientRect()
    const rowRect = firstRow.getBoundingClientRect()
    await expect(Math.abs(tabsRect.height - 28)).toBeLessThanOrEqual(0.5)
    await expect(needsYouTab.classList.contains("alook-tab-touch")).toBe(true)
    await expect(tabsList.scrollWidth).toBeLessThanOrEqual(tabsList.clientWidth + 1)
    for (const trigger of tabsList.querySelectorAll<HTMLElement>('[role="tab"]')) {
      await expect(trigger.scrollWidth).toBeLessThanOrEqual(trigger.clientWidth + 1)
    }

    await expect(tabsRect.bottom).toBeLessThanOrEqual(rowRect.top + 0.5)
    await expect(rowRect.bottom).toBeLessThanOrEqual(rows[1]!.getBoundingClientRect().top + 0.5)
    const rowTopHit = document.elementFromPoint(rowRect.left + 24, rowRect.top + 2)
    await expect(rowTopHit?.closest('[data-slot="overview-task-row"]')).toBe(firstRow)

    // Verify 100% + 125% (20px) baseline alignment, centered urgent dot, and 0px overflow on 390px mobile
    await assertSwitchTabBaselineAlignment(tabsList)

    // Switch between tabs cleanly on mobile touch viewport with 0.5px fixed-height + TabsList lock
    activeTab.click()
    await waitFor(async () => {
      await expect(activeTab.getAttribute("aria-selected")).toBe("true")
      await expect(popover.querySelector('[data-testid="overview-task-row-msg-standup"]')).not.toBeNull()
      await expect(Math.abs(popover.getBoundingClientRect().height - popRect.height)).toBeLessThanOrEqual(0.5)
      await expect(Math.abs(tabsList.getBoundingClientRect().top - tabsRect.top)).toBeLessThanOrEqual(0.5)
    })
    needsYouTab.click()
    await waitFor(async () => {
      await expect(needsYouTab.getAttribute("aria-selected")).toBe("true")
    })
  },
}
export const DesktopOverflowingRailLight: Story = {
  args: { breakpoint: "desktop", themeMode: "light", initialComboOpen: false, initialTasksOpen: false, initialTaskId: null, overflowRail: true },
  render: (args) => <TaskBoardScene {...args} />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      const scroll = canvasElement.querySelector<HTMLElement>('[data-testid="community-server-rail-scroll"]')
      const add = canvasElement.querySelector<HTMLElement>('[data-slot="community-server-rail-add"]')
      const lower = canvasElement.querySelector<HTMLElement>('[data-testid="community-server-rail-lower-section"]')
      const dock = canvasElement.querySelector<HTMLElement>('[data-testid="community-server-rail-status-dock"]')
      const bots = canvasElement.querySelector<HTMLElement>('[data-testid="community-server-rail-active-sessions"]')
      const tasks = canvasElement.querySelector<HTMLElement>('[data-testid="community-server-rail-tasks"]')
      const userBar = canvasElement.querySelector<HTMLElement>('[data-alook="user-bar"]')
      await expect(scroll).not.toBeNull()
      await expect(add).not.toBeNull()
      await expect(lower).not.toBeNull()
      await expect(dock).not.toBeNull()
      await expect(bots).not.toBeNull()
      await expect(tasks).not.toBeNull()
      await expect(userBar).not.toBeNull()
      await expect(scroll!.scrollHeight).toBeGreaterThan(scroll!.clientHeight)
      const userBarTop = userBar!.getBoundingClientRect().top
      await expect(lower!.getBoundingClientRect().height).toBeGreaterThanOrEqual(80)
      await expect(add!.getBoundingClientRect().bottom).toBeLessThanOrEqual(dock!.getBoundingClientRect().top + 1)
      await expect(bots!.getBoundingClientRect().bottom).toBeLessThanOrEqual(userBarTop)
      await expect(tasks!.getBoundingClientRect().bottom).toBeLessThanOrEqual(userBarTop)
    })
  },
}
export const MobileTaskSheetDark: Story = {
  globals: { theme: "dark", viewport: { value: "mobile2" } },
  args: { breakpoint: "mobile", themeMode: "dark", initialComboOpen: false, initialTasksOpen: false, initialTaskId: "msg-header-audit" },
  render: (args) => <TaskBoardScene {...args} />,
  play: async ({ canvasElement }) => {
    const detail = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-slot="task-detail-view"]')
      if (!el?.querySelector('[data-slot="task-progress-event"]')) throw new Error("Waiting for mobile TaskDetailView")
      return el
    })
    await expect(window.innerWidth).toBeLessThan(640)
    await expect(
      document.documentElement.classList.contains("dark")
      || Boolean(canvasElement.closest('[data-tn-mode="dark"]')),
    ).toBe(true)
    await assertTaskDetailOptionBGeometry(detail)
  },
}
