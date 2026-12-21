import { useMemo, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, waitFor } from "storybook/test"
import { http, HttpResponse } from "msw"
import type { WorkProjectSummary, WorkThreadSummary } from "@alook/shared"
import { AccountFixtures } from "../../preview/business-fixtures"
import { fixtureMachine } from "../../preview/machine-fixture"
import { readHandlers } from "../../preview/read-handlers"
import { CommunityShellLayout } from "@/components/community/shell/community-shell-layout"
import { createThemeScope } from "@/lib/theme/pack-contract"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { ActiveSessionsRailCounterView } from "@/components/community/shell/rail/active-sessions-rail-counter"
import { DaemonUpdateRailAlert } from "@/components/community/shell/rail/daemon-update-rail-alert"
import { InboxDockTrigger } from "@/components/community/shell/inbox/inbox-dock-trigger"
import { InboxPopover, type InboxTab } from "@/components/community/shell/inbox/community-inbox-popover"
import { ForumPostItem } from "@/components/community/channels/forum/forum-post-item"
import { ForumPostListItem } from "@/components/community/channels/forum/forum-post-list"
import { resolveCommunityUserBarClearancePx } from "@/components/community/shell/shell-frame-geometry"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import type { UserBarExtensionKind } from "@/components/community/shell/user-bar/user-bar-extension-state"
import { ProfileCard } from "@/components/community/social/profile-card"
import { tid } from "@/lib/community/testids"
import { DmSidebar } from "@/components/community/channels/dm/dm-sidebar"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { WorkThreadsSidebar } from "@/components/community/work/work-threads-sidebar"
import { DmHeader } from "@/components/community/channels/dm/dm-header"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { MessageHeader } from "@/components/community/channels/message-header"
import { Avatar } from "@/components/community/community-avatar"
import { DEMO_ACTIVE_SESSIONS_SNAPSHOT, DEMO_CHANNELS, DEMO_DMS, DEMO_PROFILES, DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import type { InboxPinnedDm } from "@/lib/community/models/inbox"
import { cn } from "@/lib/utils"
import type { Breakpoint } from "@/hooks/use-mobile"
import {
  createSamplePinnedDms,
  createSampleTodos,
  SAMPLE_FORUM_UNREADS,
  SAMPLE_FRIEND_REQUESTS,
  SAMPLE_FRIEND_SCENARIO_DMS,
  SAMPLE_INBOX_FORUM_POSTS,
  SAMPLE_INBOX_MESSAGES,
  SAMPLE_MAIN_MESSAGES,
  SAMPLE_TRIAGE_OVERFLOW_DMS,
  SAMPLE_TRIAGE_OVERFLOW_UNREADS,
  SAMPLE_UNREAD_DMS,
  SAMPLE_UNREADS,
  SAMPLE_UPDATE_STATE,
} from "./inbox-dock-and-rail-unread.fixtures"

export function ShellPreview({
  mode,
  themeMode = "light",
  breakpoint = "desktop",
  homeUnreadCount = 5,
  serverMentions = 3,
  inboxUnreadCount = 4,
  inboxTodoCount = 1,
  friendRequestCount = 0,
  constrainMobileFrame = false,
  initialInboxOpen = false,
  initialExtension,
  showUpdateBadge = false,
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
  friendRequestCount?: number
  constrainMobileFrame?: boolean
  initialInboxOpen?: boolean
  initialExtension?: UserBarExtensionKind
  showUpdateBadge?: boolean
  initialInboxTab?: InboxTab
  inboxScenario?: "default" | "forum-archived" | "single-unread" | "friend-requests" | "triage-overflow"
}) {
  const [triageDismissed, setTriageDismissed] = useState(false)
  const [triagePending, setTriagePending] = useState(false)
  const [activeExtension, setActiveExtension] = useState<UserBarExtensionKind>(
    initialExtension ?? (initialInboxOpen ? "inbox" : "none"),
  )
  const inboxOpen = activeExtension === "inbox"
  const setInboxOpen = (open: boolean) => setActiveExtension(open ? "inbox" : "none")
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
  const clearancePx = resolveCommunityUserBarClearancePx(breakpoint)

  const friendRequests = friendRequestCount > 0 ? SAMPLE_FRIEND_REQUESTS.slice(0, friendRequestCount) : []
  const scenarioUnreadDms = inboxScenario === "triage-overflow"
    ? SAMPLE_TRIAGE_OVERFLOW_DMS
    : inboxScenario === "friend-requests"
      ? inboxUnreadCount >= 4
        ? SAMPLE_FRIEND_SCENARIO_DMS
        : inboxUnreadCount >= 1
          ? SAMPLE_FRIEND_SCENARIO_DMS.slice(0, 1)
          : []
      : inboxUnreadCount > 0 && inboxScenario === "default"
        ? SAMPLE_UNREAD_DMS
        : []
  const scenarioUnreads = inboxScenario === "triage-overflow"
    ? SAMPLE_TRIAGE_OVERFLOW_UNREADS
    : inboxScenario === "friend-requests"
      ? inboxUnreadCount >= 3
        ? SAMPLE_UNREADS
        : inboxUnreadCount === 2
          ? [{ ...SAMPLE_UNREADS[0]!, channels: SAMPLE_UNREADS[0]!.channels.slice(0, 1) }]
          : []
      : inboxUnreadCount > 0
        ? inboxScenario === "forum-archived"
          ? SAMPLE_FORUM_UNREADS
          : inboxScenario === "single-unread"
            ? [{ ...SAMPLE_UNREADS[0]!, channels: SAMPLE_UNREADS[0]!.channels.slice(0, 1) }]
            : SAMPLE_UNREADS
        : []

  const inboxPopover = (
    <InboxPopover
      surface="extension"
      showBackdrop={breakpoint !== "desktop"}
      showHeaderTitle={false}
      activeTab={activeTab}
      onActiveTabChange={setActiveTab}
      friendRequests={friendRequests}
      onOpenFriendRequests={fn()}
      onAcceptFriendRequest={fn()}
      onRejectFriendRequest={fn()}
      pinnedDms={pinnedDms}
      onOpenPinnedDm={(dm) => {
        setActiveDm(dm.channelId)
        setInboxOpen(false)
      }}
      onUnpinDm={(channelId) => {
        setPinnedDms((current) => current.filter((item) => item.channelId !== channelId))
      }}
      todos={inboxScenario === "default" || inboxScenario === "triage-overflow" ? todos : []}
      unreads={scenarioUnreads}
      unreadDms={scenarioUnreadDms}
      triage={inboxScenario === "triage-overflow" ? {
        available: !triageDismissed,
        pending: triagePending,
        onAccept: () => setTriagePending(true),
        onDismiss: () => setTriageDismissed(true),
        onMute: () => setTriageDismissed(true),
      } : undefined}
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
    <div
      className={cn(
        "relative flex h-screen overflow-hidden",
        constrainMobileFrame ? "mx-auto w-full max-w-97.5 transform-gpu" : "w-screen",
      )}
    >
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
            footer={(
              <>
                <DaemonUpdateRailAlert
                  update={showUpdateBadge || activeExtension === "update" ? SAMPLE_UPDATE_STATE : null}
                  eligibleMachines={[{ ...fixtureMachine, displayName: "MacBook Pro" }]}
                  open={activeExtension === "update"}
                  onOpenChange={(nextOpen) => setActiveExtension(nextOpen ? "update" : "none")}
                  onRequestUpdate={fn()}
                />
                <ActiveSessionsRailCounterView snapshot={DEMO_ACTIVE_SESSIONS_SNAPSHOT} />
              </>
            )}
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
            onOpenProfile={() => setActiveExtension((cur) => (cur === "profile" ? "none" : "profile"))}
            onEditProfile={fn()}
            extension={{
              active: activeExtension === "inbox" || activeExtension === "profile" ? activeExtension : "none",
              inbox: inboxOpen ? inboxPopover : null,
              profile: activeExtension === "profile" ? (
                <ProfileCard
                  data={{
                    userId: viewerId,
                    name: viewerName,
                    discriminator: "1813",
                    avatar: viewerAvatar,
                    presence: "online",
                    about: "Building Alook — always-on agent workspace.",
                  }}
                  x={0}
                  y={0}
                  bp={breakpoint}
                  onClose={() => setActiveExtension("none")}
                  isSelf
                  initialStatusEmoji="⚡"
                  initialStatusText="Polishing UI"
                  extension
                />
              ) : null,
              onDismiss: () => setActiveExtension("none"),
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
    title: "Audit inline Inbox contrast",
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
  excludeStories: ["ShellPreview"],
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
    inboxUnreadCount: 1,
    inboxTodoCount: 0,
    initialInboxOpen: false,
    showUpdateBadge: true,
  },
  play: async ({ canvasElement }) => {
    const trigger = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.inboxTrigger}"]`)!
    const surface = trigger.querySelector<HTMLElement>('[data-slot="inbox-action-surface"]')!
    const icon = trigger.querySelector<HTMLElement>('[data-slot="inbox-action-icon"]')!
    const circle = trigger.querySelector<HTMLElement>('[data-slot="inbox-unread-circle"]')!
    const settings = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.userSettingsOpen}"]`)!
    const buttonBox = trigger.getBoundingClientRect()
    const surfaceBox = surface.getBoundingClientRect()
    await expect(trigger.querySelector("kbd")).toBeNull()
    await expect(icon.getBoundingClientRect().width).toBeGreaterThan(0)
    await expect(circle.getBoundingClientRect().width).toBeGreaterThan(0)
    await expect(surfaceBox.width).toBeGreaterThan(34)
    if (window.matchMedia("(min-width: 640px)").matches) {
      await expect(buttonBox.height).toBe(34)
      await expect(surfaceBox.height).toBe(34)
      await expect(surfaceBox.left).toBeCloseTo(buttonBox.left)
      await expect(surfaceBox.right).toBeCloseTo(buttonBox.right)
    } else {
      await expect(buttonBox.height).toBe(44)
      await expect(buttonBox.width).toBeGreaterThanOrEqual(44)
      await expect(surfaceBox.height).toBe(36)
      await expect(surfaceBox.top - buttonBox.top).toBeCloseTo(4)
    }
    await expect(settings.getBoundingClientRect().top).toBeCloseTo(buttonBox.top)
  },
}

async function assertJoinedMobileExtensionGeometry(canvasElement: HTMLElement) {
  await waitFor(async () => {
    const ext = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.userBarExtension}"]`)
    const base = canvasElement.querySelector<HTMLElement>('[data-slot="community-user-bar-base"]')
    await expect(ext).not.toBeNull()
    await expect(base).toHaveAttribute("data-extension-joined", "true")
    await expect(base!.querySelectorAll(`[data-testid="${tid.inboxTrigger}"]`)).toHaveLength(1)
    const extRect = ext!.getBoundingClientRect()
    const baseRect = base!.getBoundingClientRect()
    await expect(Math.abs(extRect.left - baseRect.left)).toBeLessThanOrEqual(0.5)
    await expect(Math.abs(extRect.right - baseRect.right)).toBeLessThanOrEqual(0.5)
    await expect(Math.abs(baseRect.top - extRect.bottom)).toBeLessThanOrEqual(0.5)
    const profileCard = ext!.querySelector<HTMLElement>(`[data-testid="${tid.profileCard}"]`)
    if (profileCard) {
      const refEl = document.createElement("div")
      refEl.className = "border border-border/40"
      refEl.style.position = "fixed"
      refEl.style.visibility = "hidden"
      ;(profileCard.parentElement ?? document.body).appendChild(refEl)
      const expectedBorder = getComputedStyle(refEl).borderTopColor
      refEl.remove()
      await expect(getComputedStyle(profileCard).borderTopColor).toBe(expectedBorder)
    }
  })
}

export const MobileDarkProfile: Story = {
  globals: { theme: "dark" },
  args: {
    mode: "server",
    themeMode: "dark",
    breakpoint: "mobile",
    homeUnreadCount: 12,
    serverMentions: 3,
    inboxUnreadCount: 1,
    inboxTodoCount: 0,
    initialExtension: "profile",
    showUpdateBadge: true,
  },
  play: async ({ canvasElement }) => {
    await assertJoinedMobileExtensionGeometry(canvasElement)
  },
}

export const MobileDarkUpdate: Story = {
  globals: { theme: "dark" },
  args: {
    mode: "server",
    themeMode: "dark",
    breakpoint: "mobile",
    homeUnreadCount: 12,
    serverMentions: 3,
    inboxUnreadCount: 1,
    inboxTodoCount: 0,
    initialExtension: "update",
  },
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(canvasElement.querySelector(`[data-testid="${tid.daemonUpdateBadge}"]`)).not.toBeNull()
      await expect(document.querySelector(`[data-testid="${tid.serverRailDaemonUpdatePopover}"]`)).not.toBeNull()
      await expect(document.querySelector(`[data-testid="${tid.daemonUpdateNotice}"]`)).not.toBeNull()
      await expect(canvasElement.querySelector(`[data-testid="${tid.userBarExtension}"]`)).toBeNull()
    })
  },
}

export const MobileLightProfile: Story = {
  args: {
    mode: "home",
    themeMode: "light",
    breakpoint: "mobile",
    homeUnreadCount: 5,
    serverMentions: 3,
    inboxUnreadCount: 1,
    inboxTodoCount: 0,
    initialExtension: "profile",
    showUpdateBadge: true,
  },
  play: async ({ canvasElement }) => {
    await assertJoinedMobileExtensionGeometry(canvasElement)
  },
}

export const MobileLightUpdate: Story = {
  args: {
    mode: "home",
    themeMode: "light",
    breakpoint: "mobile",
    homeUnreadCount: 5,
    serverMentions: 3,
    inboxUnreadCount: 1,
    inboxTodoCount: 0,
    initialExtension: "update",
  },
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(canvasElement.querySelector(`[data-testid="${tid.daemonUpdateBadge}"]`)).not.toBeNull()
      await expect(document.querySelector(`[data-testid="${tid.serverRailDaemonUpdatePopover}"]`)).not.toBeNull()
      await expect(document.querySelector(`[data-testid="${tid.daemonUpdateNotice}"]`)).not.toBeNull()
      await expect(canvasElement.querySelector(`[data-testid="${tid.userBarExtension}"]`)).toBeNull()
    })
  },
}

export const MobileDarkInboxPinned: Story = {
  globals: { theme: "dark" },
  args: {
    mode: "server",
    themeMode: "dark",
    breakpoint: "mobile",
    homeUnreadCount: 12,
    serverMentions: 3,
    inboxUnreadCount: 6,
    inboxTodoCount: 1,
    initialInboxOpen: true,
    initialInboxTab: "pinned",
  },
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      const tabList = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.inboxTabList}"]`)
      await expect(tabList).not.toBeNull()
      const pinnedTab = Array.from(tabList!.querySelectorAll<HTMLElement>('[role="tab"]'))
        .find((el) => el.textContent?.trim().startsWith("Pinned"))
      await expect(pinnedTab).not.toBeNull()
      await expect(pinnedTab!.textContent?.trim()).toBe("Pinned")
      await expect(pinnedTab!.querySelector('[data-slot="tabs-count"]')).toBeNull()
      const row = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.inboxPinnedRow("dm-aria")}"]`)
      await expect(row).not.toBeNull()
      const timeEl = row!.querySelector<HTMLElement>('[data-slot="inbox-pinned-time"]')
      const unpinBtn = row!.querySelector<HTMLElement>(`[data-testid="${tid.inboxPinnedUnpin("dm-aria")}"]`)
      await expect(timeEl).not.toBeNull()
      await expect(unpinBtn).not.toBeNull()
      const timeBox = timeEl!.getBoundingClientRect()
      const unpinBox = unpinBtn!.getBoundingClientRect()
      await expect(Math.abs((timeBox.top + timeBox.height / 2) - (unpinBox.top + unpinBox.height / 2))).toBeLessThanOrEqual(1)
    })
  },
}

export const MobileDarkSingleUnread: Story = {
  globals: { theme: "dark" },
  args: {
    mode: "server",
    themeMode: "dark",
    breakpoint: "mobile",
    homeUnreadCount: 0,
    serverMentions: 1,
    inboxUnreadCount: 1,
    inboxTodoCount: 0,
    initialInboxOpen: true,
    initialInboxTab: "unreads",
    inboxScenario: "single-unread",
  },
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      const activeSlot = canvasElement.querySelector<HTMLElement>('[data-deck-active="true"]')
      const dots = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.inboxDeckDots}"]`)
      const header = canvasElement.querySelector<HTMLElement>('[data-slot="inbox-header"]')
      await expect(activeSlot).not.toBeNull()
      await expect(dots).not.toBeNull()
      await expect(header).not.toBeNull()
      await expect(dots).toHaveAttribute("aria-label", "Unread card 1 of 1")
      await expect(dots!.querySelectorAll("button")).toHaveLength(1)
      const cardRect = activeSlot!.getBoundingClientRect()
      const dotsRect = dots!.getBoundingClientRect()
      const headerRect = header!.getBoundingClientRect()
      const dotBtn = dots!.querySelector<HTMLButtonElement>("button")!
      const dotRect = dotBtn.getBoundingClientRect()
      const hitEl = document.elementFromPoint(dotRect.left + dotRect.width / 2, dotRect.top + dotRect.height / 2)
      await expect(hitEl).toBe(dotBtn)
      await expect(dotsRect.top - cardRect.bottom).toBeLessThanOrEqual(8)
      await expect(headerRect.top - dotsRect.bottom).toBeLessThanOrEqual(8)
    })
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

async function assertFriendRequestDeckAlignment(
  root: HTMLElement | Document,
  { minGapPx, maxGapPx }: { minGapPx: number; maxGapPx: number },
) {
  await waitFor(async () => {
    const requestCard = root.querySelector<HTMLElement>(`[data-testid="${tid.inboxFriendRequest("fr-tracy")}"]`)
    const viewport = root.querySelector<HTMLElement>("[data-deck-phase]")
    const activeSlot = root.querySelector<HTMLElement>('[data-deck-active="true"]')
    const slots = Array.from(root.querySelectorAll<HTMLElement>("[data-deck-slot]"))
    await expect(requestCard).not.toBeNull()
    await expect(viewport).not.toBeNull()
    await expect(activeSlot).not.toBeNull()
    await expect(slots.length).toBeGreaterThan(0)
    if (slots.length > 1) {
      await expect(viewport).not.toHaveAttribute("data-deck-entering")
    }
    const reqRect = requestCard!.getBoundingClientRect()
    const activeRect = activeSlot!.getBoundingClientRect()
    const topmostCardTop = Math.min(...slots.map((slot) => slot.getBoundingClientRect().top))
    const verticalGap = topmostCardTop - reqRect.bottom
    await expect(verticalGap).toBeGreaterThanOrEqual(minGapPx)
    await expect(verticalGap).toBeLessThanOrEqual(maxGapPx)
    await expect(Math.abs(reqRect.left - activeRect.left)).toBeLessThanOrEqual(0.5)
    await expect(Math.abs(reqRect.right - activeRect.right)).toBeLessThanOrEqual(0.5)
  })
}

export const MobileDarkFriendRequestSingleUnread: Story = {
  globals: { theme: "dark" },
  args: {
    mode: "server",
    themeMode: "dark",
    breakpoint: "mobile",
    constrainMobileFrame: true,
    homeUnreadCount: 1,
    serverMentions: 0,
    inboxUnreadCount: 1,
    inboxTodoCount: 0,
    friendRequestCount: 1,
    initialInboxOpen: true,
    initialInboxTab: "unreads",
    inboxScenario: "friend-requests",
  },
  play: async ({ canvasElement }) => {
    await expect(document.documentElement.classList.contains("dark")).toBe(true)
    await assertFriendRequestDeckAlignment(canvasElement, { minGapPx: 8, maxGapPx: 16 })
  },
}

export const MobileLightFriendRequestSingleUnread: Story = {
  args: {
    mode: "server",
    themeMode: "light",
    breakpoint: "mobile",
    constrainMobileFrame: true,
    homeUnreadCount: 1,
    serverMentions: 0,
    inboxUnreadCount: 1,
    inboxTodoCount: 0,
    friendRequestCount: 1,
    initialInboxOpen: true,
    initialInboxTab: "unreads",
    inboxScenario: "friend-requests",
  },
  play: async ({ canvasElement }) => {
    await assertFriendRequestDeckAlignment(canvasElement, { minGapPx: 8, maxGapPx: 16 })
  },
}

export const MobileDarkFriendRequestFannedUnreads: Story = {
  globals: { theme: "dark" },
  args: {
    mode: "server",
    themeMode: "dark",
    breakpoint: "mobile",
    constrainMobileFrame: true,
    homeUnreadCount: 1,
    serverMentions: 2,
    inboxUnreadCount: 3,
    inboxTodoCount: 0,
    friendRequestCount: 1,
    initialInboxOpen: true,
    initialInboxTab: "unreads",
    inboxScenario: "friend-requests",
  },
  play: async () => {
    await expect(document.documentElement.classList.contains("dark")).toBe(true)
    await assertFriendRequestDeckAlignment(document, { minGapPx: 8, maxGapPx: 32 })
  },
}

export const DesktopDarkFriendRequestFannedUnreads: Story = {
  globals: { theme: "dark" },
  args: {
    mode: "server",
    themeMode: "dark",
    breakpoint: "desktop",
    homeUnreadCount: 1,
    serverMentions: 2,
    inboxUnreadCount: 3,
    inboxTodoCount: 0,
    friendRequestCount: 1,
    initialInboxOpen: true,
    initialInboxTab: "unreads",
    inboxScenario: "friend-requests",
  },
  play: async () => {
    await expect(document.documentElement.classList.contains("dark")).toBe(true)
    await assertFriendRequestDeckAlignment(document, { minGapPx: 8, maxGapPx: 32 })
  },
}
