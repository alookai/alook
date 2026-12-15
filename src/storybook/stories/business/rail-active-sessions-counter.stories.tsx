import { useMemo, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, waitFor } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { readHandlers } from "../../preview/read-handlers"
import { CommunityShellLayout } from "@/components/community/shell/community-shell-layout"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { ActiveSessionsRailCounterView } from "@/components/community/shell/rail/active-sessions-rail-counter"
import { InboxDockTrigger } from "@/components/community/shell/inbox/inbox-dock-trigger"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import { COMMUNITY_USER_BAR_WITH_INBOX_HEIGHT } from "@/components/community/shell/shell-frame-geometry"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { Avatar } from "@/components/community/community-avatar"
import { DEMO_CHANNELS, DEMO_PROFILES, DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import { createThemeScope } from "@/lib/theme/pack-contract"
import {
  resolveActiveSessionsHeatTier,
  type ActiveSessionsSnapshot,
} from "@/lib/community/rail/active-sessions-model"
import { tid } from "@/lib/community/testids"
import type { Breakpoint } from "@/hooks/use-mobile"

async function assertPopoverBotTasksAlignment() {
  const folder = await waitFor(() => {
    const el = document.querySelector<HTMLElement>(
      `[data-testid="${tid.serverRailActiveSessionsBotTasksFolder("bot-alli")}"]`,
    )
    if (!el) throw new Error("Waiting for bot-alli tasks folder inside Active Sessions popover")
    return el
  })
  const group = document.querySelector<HTMLElement>(
    `[data-testid="${tid.serverRailActiveSessionsBotGroup("bot-alli")}"]`,
  )
  const avatar = group?.querySelector<HTMLElement>('[data-slot="active-sessions-bot-avatar"] [data-slot="avatar"]')
  const name = group?.querySelector<HTMLElement>('[data-slot="active-sessions-bot-row"] .truncate')
  const spinner = folder.querySelector<HTMLElement>('[data-slot="dm-bot-task-spinner"]')
  const purpose = folder.querySelector<HTMLElement>('[data-slot="dm-bot-tasks-purpose"]')
  await expect(avatar).not.toBeNull()
  await expect(name).not.toBeNull()
  await expect(spinner).not.toBeNull()
  await expect(purpose).not.toBeNull()
  await expect(parseFloat(getComputedStyle(folder).borderLeftWidth)).toBe(0)
  const avatarRect = avatar!.getBoundingClientRect()
  const spinnerRect = spinner!.getBoundingClientRect()
  await expect(
    Math.abs((spinnerRect.left + spinnerRect.width / 2) - (avatarRect.left + avatarRect.width / 2)),
  ).toBeLessThanOrEqual(0.5)
  await expect(
    Math.abs(purpose!.getBoundingClientRect().left - name!.getBoundingClientRect().left),
  ).toBeLessThanOrEqual(0.5)
}

const STORY_NOW_MS = Date.parse("2026-12-15T12:58:00.000Z")
const minsAgo = (mins: number) => new Date(STORY_NOW_MS - mins * 60_000).toISOString()

const OVERDRIVE_SNAPSHOT: ActiveSessionsSnapshot = {
  total: 8,
  tier: "overdrive",
  botGroups: [
    {
      botId: "bot-alli",
      name: "Alli",
      avatar: "avatar:beam:Alli",
      isWorking: true,
      statusEmoji: "🛠️",
      statusText: "Cooking",
      tasks: [
        {
          id: "task-7802",
          purpose: "Build ServerRail bottom-left concurrency counter & grouped read-only popover",
          status: "working",
          createdAt: minsAgo(8),
          workingSince: minsAgo(6),
          model: "gemini-pro",
        },
        {
          id: "task-9007",
          purpose: "Audit Technostalgia dark-mode popover surface contrast & mobile 390px geometry",
          status: "working",
          createdAt: minsAgo(5),
          workingSince: minsAgo(3),
          model: "claude-sonnet-4-6",
        },
      ],
    },
    {
      botId: "bot-claudette",
      name: "Claudette",
      avatar: "avatar:beam:Claudette",
      isWorking: true,
      statusEmoji: "🧠",
      statusText: "Thinking",
      tasks: [
        {
          id: "task-4410",
          purpose: "Verify /c cold-boot API budget and chunk isolation contract",
          status: "working",
          createdAt: minsAgo(14),
          workingSince: minsAgo(11),
          model: "claude-opus-4-6",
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
          channelId: "wt-rail",
          title: "Rail active sessions counter & heat tiers",
        },
        {
          channelId: "wt-perf",
          title: "Trim /c boot JS chunk budget under 47",
        },
      ],
    },
    {
      projectKey: "proj-memobase",
      projectName: "memobase-sdk",
      threads: [
        {
          channelId: "wt-sdk",
          title: "Stream retry jitter telemetry for worker pool",
        },
      ],
    },
  ],
}

function makeTierSnapshot(total: number): ActiveSessionsSnapshot {
  if (total <= 0) {
    return {
      total: 0,
      tier: "warm",
      botGroups: [],
      workbenchGroups: [],
    }
  }
  return {
    ...OVERDRIVE_SNAPSHOT,
    total,
    tier: resolveActiveSessionsHeatTier(total),
  }
}

const SAMPLE_MESSAGES = [
  {
    id: "m1",
    authorId: "demo-aria",
    authorName: "Aria",
    avatar: "avatar:beam:Aria",
    time: "12:51",
    body: "Bottom-left counter climbs through Warm (1–2), Charged (3–5), and Overdrive (6+) as bots, parallel tasks, and Workbench threads spin up.",
  },
  {
    id: "m2",
    authorId: "demo-noah",
    authorName: "Noah",
    avatar: "avatar:beam:Noah",
    time: "12:54",
    body: "Hover on desktop or tap on mobile to inspect every active session grouped into Bots and Workbench — zero page navigation.",
  },
  {
    id: "m3",
    authorId: "demo-liam",
    authorName: "Liam",
    avatar: "avatar:beam:Liam",
    time: "12:57",
    body: "Zero sessions hides the number completely so the ServerRail footer collapses cleanly with zero dead space.",
  },
]

function RailShellSpecimen({
  themeMode = "light",
  breakpoint = "desktop",
  snapshot = OVERDRIVE_SNAPSHOT,
  initialOpen = true,
}: {
  themeMode?: "light" | "dark"
  breakpoint?: Breakpoint
  snapshot?: ActiveSessionsSnapshot
  initialOpen?: boolean
}) {
  const [activeChannel, setActiveChannel] = useState("demo-general")
  const shellThemeScope = useMemo(
    () => createThemeScope({ scopeId: `storybook-rail-active-${themeMode}`, packId: "technostalgia", mode: themeMode }),
    [themeMode],
  )
  const viewerProfile = DEMO_PROFILES.values().next().value
  const viewerId = viewerProfile?.id ?? "demo-viewer"
  const viewerName = viewerProfile?.name ?? "Gus"
  const viewerAvatar = viewerProfile?.avatar ?? "G"
  const clearancePx = COMMUNITY_USER_BAR_WITH_INBOX_HEIGHT
  const servers = DEMO_SERVERS.map((server, index) => ({
    ...server,
    active: index === 0,
    unread: index === 1,
    mentions: index === 1 ? 2 : 0,
  }))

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
                initialOpen={initialOpen}
              />
            )}
          />
        )}
        sidebar={(
          <ChannelSidebarTreeOwner
            scopeKey={`storybook:rail-active-${themeMode}-${breakpoint}`}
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
        )}
        main={(
          <div className="flex min-h-0 flex-1 flex-col bg-background">
            <ChannelHeader channel="gus-uiux" kind="text" rightPanel={null} onToggle={fn()} />
            <div className="flex-1 space-y-5 overflow-hidden px-5 py-5">
              {SAMPLE_MESSAGES.map((msg) => (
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
        )}
        userBar={(
          <UserBar
            breakpoint={breakpoint}
            user={{
              id: viewerId,
              name: viewerName,
              avatar: viewerAvatar,
              presence: "online",
              runningBotCount: snapshot.botGroups.filter((group) => group.isWorking).length,
            }}
            inboxBar={(
              <InboxDockTrigger
                breakpoint={breakpoint}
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
  )
}

function TierColumn({
  count,
  label,
  tierHint,
}: {
  count: number
  label: string
  tierHint: string
}) {
  return (
    <div className="flex flex-col items-center gap-2">
      <div className="flex h-16 w-14 flex-col items-center justify-center rounded-2xl border border-border/45 bg-(--tn-paper)">
        {count === 0 ? (
          <span className="font-mono text-[10px] text-muted-foreground/60">hidden</span>
        ) : (
          <ActiveSessionsRailCounterView
            snapshot={makeTierSnapshot(count)}
            initialOpen={false}
          />
        )}
      </div>
      <div className="flex flex-col items-center gap-0.5 text-center">
        <span className="font-mono text-xs font-semibold text-foreground tabular-nums">{label}</span>
        <span className="text-[11px] text-muted-foreground">{tierHint}</span>
      </div>
    </div>
  )
}

function TiersComparisonBoard() {
  const tiers = [
    { count: 0, label: "0", tierHint: "Hidden" },
    { count: 1, label: "1", tierHint: "Warm" },
    { count: 4, label: "4", tierHint: "Charged" },
    { count: 8, label: "8", tierHint: "Overdrive" },
    { count: 12, label: "12", tierHint: "Overdrive 2d" },
    { count: 104, label: "99+", tierHint: "Cap fit" },
  ]

  return (
    <div className="flex min-h-screen flex-col justify-center gap-5 bg-background p-7">
      {(["light", "dark"] as const).map((mode) => (
        <div
          key={mode}
          data-tn-mode={mode}
          data-theme-mode={mode}
          className={`alook-tn ${mode === "dark" ? "dark" : ""} rounded-3xl border border-border bg-(--tn-paper) p-5 text-foreground`}
        >
          <div className="mb-4 flex items-baseline justify-between gap-4">
            <h2 className="text-sm font-semibold tracking-tight text-foreground">
              {mode === "light" ? "Light — Alook 5×7 Matte Dot-Matrix Numeral" : "Dark — Alook 5×7 Matte Dot-Matrix Numeral"}
            </h2>
            <span className="font-mono text-xs text-muted-foreground">
              zero box · zero border · zero glow
            </span>
          </div>
          <div className="grid grid-cols-6 gap-4">
            {tiers.map((item) => (
              <TierColumn key={`${mode}-${item.label}`} {...item} />
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

const meta = {
  title: "Web/Business/RailActiveSessionsCounter",
  component: RailShellSpecimen,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    msw: {
      handlers: [...readHandlers],
    },
  },
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
} satisfies Meta<typeof RailShellSpecimen>

export default meta
type Story = StoryObj<typeof meta>

export const DesktopLightPopover: Story = {
  args: {
    themeMode: "light",
    breakpoint: "desktop",
    snapshot: OVERDRIVE_SNAPSHOT,
    initialOpen: true,
  },
}

export const DesktopDarkPopover: Story = {
  globals: { theme: "dark" },
  args: {
    themeMode: "dark",
    breakpoint: "desktop",
    snapshot: OVERDRIVE_SNAPSHOT,
    initialOpen: true,
  },
  play: async ({ canvasElement }) => {
    const darkScope = canvasElement.querySelector('[data-tn-mode="dark"]')
    await expect(darkScope).not.toBeNull()
    await assertPopoverBotTasksAlignment()
  },
}

export const TiersShowcaseLightDark: Story = {
  render: () => <TiersComparisonBoard />,
}

export const MobileLightPopover: Story = {
  args: {
    themeMode: "light",
    breakpoint: "mobile",
    snapshot: OVERDRIVE_SNAPSHOT,
    initialOpen: true,
  },
}

export const MobileDarkPopover: Story = {
  globals: { theme: "dark" },
  args: {
    themeMode: "dark",
    breakpoint: "mobile",
    snapshot: OVERDRIVE_SNAPSHOT,
    initialOpen: true,
  },
  play: async ({ canvasElement }) => {
    const darkScope = canvasElement.querySelector('[data-tn-mode="dark"]')
    await expect(darkScope).not.toBeNull()
    await assertPopoverBotTasksAlignment()
  },
}
