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
import { resolveCommunityUserBarClearancePx } from "@/components/community/shell/shell-frame-geometry"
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
  const idleGroup = document.querySelector<HTMLElement>(
    `[data-testid="${tid.serverRailActiveSessionsBotGroup("bot-claudette")}"]`,
  )
  const idleFolder = document.querySelector<HTMLElement>(
    `[data-testid="${tid.serverRailActiveSessionsBotTasksFolder("bot-claudette")}"]`,
  )
  const workingStatus = group?.querySelector<HTMLElement>('[data-slot="active-sessions-bot-status"]')
  const idleStatus = idleGroup?.querySelector<HTMLElement>('[data-slot="active-sessions-bot-status"]')
  const name = group?.querySelector<HTMLElement>('[data-slot="active-sessions-bot-row"] .truncate')
  const modelIcon = group?.querySelector<HTMLElement>('[data-slot="active-sessions-bot-meta"] [data-slot="active-sessions-model-icon"]')
  const list = folder.querySelector<HTMLElement>('[data-slot="dm-bot-tasks-list"]')
  const childIndicator = folder.querySelector<HTMLElement>('[data-slot="dm-bot-task-spinner"]')?.parentElement
  const idleChildIndicator = idleFolder?.querySelector<HTMLElement>('[data-slot="dm-bot-task-spinner"]')?.parentElement
  const purpose = folder.querySelector<HTMLElement>('[data-slot="dm-bot-tasks-purpose"]')
  await expect(document.querySelector('[data-slot="active-sessions-bot-working-ring"]')).toBeNull()
  await expect(workingStatus).toHaveAttribute("data-status", "working")
  await expect(workingStatus?.querySelector('[data-slot="dm-bot-task-spinner"]')).not.toBeNull()
  await expect(idleStatus).toHaveAttribute("data-status", "idle")
  await expect(idleStatus?.querySelector('[data-slot="active-sessions-bot-idle-icon"]')).not.toBeNull()
  await expect(name).not.toBeNull()
  await expect(modelIcon).not.toBeNull()
  await expect(list).not.toBeNull()
  await expect(childIndicator).not.toBeNull()
  await expect(idleChildIndicator).not.toBeNull()
  await expect(purpose).not.toBeNull()
  await expect(parseFloat(getComputedStyle(list!).borderLeftWidth)).toBe(0)
  await expect(
    Math.abs(workingStatus!.getBoundingClientRect().left - childIndicator!.getBoundingClientRect().left),
  ).toBeLessThanOrEqual(0.5)
  await expect(
    Math.abs(idleStatus!.getBoundingClientRect().left - idleChildIndicator!.getBoundingClientRect().left),
  ).toBeLessThanOrEqual(0.5)
  await expect(
    Math.abs(childIndicator!.getBoundingClientRect().left - name!.getBoundingClientRect().left),
  ).toBeLessThanOrEqual(0.5)
  await expect(
    Math.abs(modelIcon!.getBoundingClientRect().left - purpose!.getBoundingClientRect().left),
  ).toBeLessThanOrEqual(0.5)
  await expect(
    purpose!.getBoundingClientRect().left - name!.getBoundingClientRect().left,
  ).toBeGreaterThanOrEqual(16)

  const popover = document.querySelector<HTMLElement>(`[data-testid="${tid.serverRailActiveSessionsPopover}"]`)
  const rightAxisEls = [
    popover?.querySelector<HTMLElement>('[data-slot="active-sessions-close"]'),
    popover?.querySelector<HTMLElement>('[data-slot="dm-bot-tasks-toggle"]'),
    popover?.querySelector<HTMLElement>('[data-slot="active-sessions-project-count"]'),
  ].filter((el): el is HTMLElement => Boolean(el))
  await expect(rightAxisEls.length).toBeGreaterThanOrEqual(2)
  const centers = rightAxisEls.map((el) => {
    const r = el.getBoundingClientRect()
    return r.left + r.width / 2
  })
  await expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(0.5)
}

const STORY_NOW_MS = Date.parse("2026-12-15T12:58:00.000Z")
const minsAgo = (mins: number) => new Date(STORY_NOW_MS - mins * 60_000).toISOString()

const OVERDRIVE_SNAPSHOT: ActiveSessionsSnapshot = {
  total: 7,
  tier: "charged",
  botGroups: [
    {
      botId: "bot-alli",
      name: "Cecilia",
      avatar: "avatar:beam:Cecilia",
      isWorking: true,
      modelProvider: "agy",
      modelLabel: "gemini-4-neon",
      tasks: [
        {
          id: "task-7801",
          purpose: "Audit inbox unread waterline after reconnect",
          status: "working",
          createdAt: minsAgo(10),
          workingSince: minsAgo(8),
          backend: "agy",
          model: "gemini-4-neon",
        },
        {
          id: "task-7802",
          purpose: "Build ServerRail bottom-left concurrency counter & popover",
          status: "working",
          createdAt: minsAgo(8),
          workingSince: minsAgo(6),
          backend: "claude",
          model: "claude-sonnet-4-5-20250929",
        },
        {
          id: "task-9120",
          purpose: "Standby: watch PR #2392 CI checks and codecov patch diff",
          status: "idle",
          createdAt: minsAgo(18),
          model: null,
        },
      ],
    },
    {
      botId: "bot-claudette",
      name: "Claudette",
      avatar: "avatar:beam:Claudette",
      isWorking: false,
      modelProvider: "agy",
      modelLabel: "gemini-4-neon",
      tasks: [
        {
          id: "task-4410",
          purpose: "Verify /c cold-boot API budget and chunk isolation contract",
          status: "working",
          createdAt: minsAgo(14),
          workingSince: minsAgo(11),
          backend: "agy",
          model: "gemini-4-neon",
        },
      ],
    },
    {
      botId: "bot-austina",
      name: "Austina",
      avatar: "avatar:beam:Austina",
      isWorking: true,
      modelProvider: "agy",
      modelLabel: "gemini-4-neon",
      tasks: [],
    },
  ],
  workbenchGroups: [
    {
      projectKey: "proj-alook",
      projectName: "alook",
      threads: [
        {
          channelId: "wt-perf",
          title: "Trim /c boot JS chunk budget under 47",
          modelProvider: "codex-cli",
          modelLabel: "gpt-5.4",
        },
        {
          channelId: "wt-rail",
          title: "Rail active sessions counter & heat tiers",
          modelProvider: "claude",
          modelLabel: "claude-opus-4-6",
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
    body: "Bottom-left counter climbs through Warm Ink (1–3), Theme Blue (4–9), Astral Gradient (10–19), and Space Liftoff (20+) as bots, parallel tasks, and Workbench threads spin up.",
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
  contained = false,
}: {
  themeMode?: "light" | "dark"
  breakpoint?: Breakpoint
  snapshot?: ActiveSessionsSnapshot
  initialOpen?: boolean
  contained?: boolean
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
  const clearancePx = resolveCommunityUserBarClearancePx(breakpoint)
  const servers = DEMO_SERVERS.map((server, index) => ({
    ...server,
    active: index === 0,
    unread: index === 1,
    mentions: index === 1 ? 2 : 0,
  }))

  return (
    <div className={contained ? "flex h-full w-full overflow-hidden" : "flex h-screen w-screen overflow-hidden"}>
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
  rangeHint,
  tierHint,
}: {
  count: number
  label: string
  rangeHint: string
  tierHint: string
}) {
  return (
    <div className="flex flex-col items-center gap-2">
      <div className="flex h-16 w-14 flex-col items-center justify-center rounded-2xl border border-border/55 bg-(--app-frame)">
        <ActiveSessionsRailCounterView
          snapshot={makeTierSnapshot(count)}
          initialOpen={false}
        />
      </div>
      <div className="flex flex-col items-center gap-0.5 text-center">
        <span className="font-mono text-xs font-semibold text-foreground tabular-nums">{label}</span>
        <span className="whitespace-nowrap font-mono text-[10px] text-muted-foreground/85 tabular-nums">{rangeHint}</span>
        <span className="whitespace-nowrap text-[11px] leading-tight text-muted-foreground">{tierHint}</span>
      </div>
    </div>
  )
}

function ComboLadderBoard({ modes }: { modes: readonly ("light" | "dark")[] }) {
  const tiers = [
    { count: 4, label: "4", rangeHint: "4–5 · 1 spark", tierHint: "Charged" },
    { count: 6, label: "6", rangeHint: "6–7 · 2 sparks", tierHint: "Energized" },
    { count: 8, label: "8", rangeHint: "8 · 3 sparks", tierHint: "Pre-Ignition" },
    { count: 9, label: "9", rangeHint: "9–11 · 4 sparks", tierHint: "Bottom Spark" },
    { count: 10, label: "10", rangeHint: "9–11 · 4 sparks", tierHint: "Bottom Spark" },
    { count: 12, label: "12", rangeHint: "12–14 · 6 sparks", tierHint: "Rising Flame" },
    { count: 15, label: "15", rangeHint: "15–17 · 8 sparks", tierHint: "Thruster Surge" },
    { count: 18, label: "18", rangeHint: "18–19 · 11 sparks", tierHint: "Full Burn" },
    { count: 20, label: "20", rangeHint: "20+ · 14 sparks", tierHint: "Liftoff" },
  ]

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-6">
      <div className="flex w-full max-w-5xl flex-col gap-5">
        {modes.map((mode) => (
          <div
            key={mode}
            data-testid={`combo-ladder-board-${mode}`}
            data-tn-mode={mode}
            data-theme-mode={mode}
            className={`alook-tn ${mode === "dark" ? "dark" : ""} rounded-3xl border border-border bg-(--tn-paper) p-6 text-foreground`}
          >
            <div className="mb-5 flex items-baseline justify-between gap-3">
              <h2 className="text-sm font-semibold tracking-tight text-foreground">
                {mode === "dark" ? "Dark — Active Sessions Combo Ladder (4 → 20)" : "Light — Active Sessions Combo Ladder (4 → 20)"}
              </h2>
              <span className="font-mono text-[11px] text-muted-foreground">
                4–8 blue · 9–11 base spark · 12–14 rising flame · 15–17 surge · 18–19 full burn · 20+ liftoff
              </span>
            </div>
            <div className="grid grid-cols-9 gap-3">
              {tiers.map((item) => (
                <TierColumn key={`${mode}-${item.label}`} {...item} />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

function RailContextDualBoard({ themeMode }: { themeMode: "light" | "dark" }) {
  const counts = [
    { count: 15, caption: "15 — Thruster Surge (8 sparks, clean rail)" },
    { count: 20, caption: "20 — Transcendent Liftoff (14 sparks, clean rail)" },
  ] as const

  return (
    <div
      data-testid={`rail-context-board-${themeMode}`}
      data-tn-mode={themeMode}
      data-theme-mode={themeMode}
      className={`alook-tn ${themeMode === "dark" ? "dark" : ""} flex min-h-screen items-center justify-center bg-(--tn-paper) p-6 text-foreground`}
    >
      <div
        data-testid={`rail-context-crop-${themeMode}`}
        className="inline-flex items-start gap-6 rounded-3xl bg-(--tn-paper) p-6"
      >
        {counts.map(({ count, caption }) => (
          <div key={count} className="flex flex-col gap-2">
            <span className="font-mono text-xs font-semibold text-foreground">{caption}</span>
            <div className="relative h-135 w-90 overflow-hidden rounded-2xl border border-border transform-[translateZ(0)]">
              <RailShellSpecimen themeMode={themeMode} breakpoint="desktop" snapshot={makeTierSnapshot(count)} initialOpen={false} contained />
            </div>
          </div>
        ))}
      </div>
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
  render: () => <ComboLadderBoard modes={["dark", "light"]} />,
}

export const RailContextLight15And20: Story = {
  render: () => <RailContextDualBoard themeMode="light" />,
}

export const RailContextDark15And20: Story = {
  globals: { theme: "dark" },
  render: () => <RailContextDualBoard themeMode="dark" />,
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

function DigitMotionBoard() {
  const [count, setCount] = useState(2)
  const snapshot = useMemo(() => makeTierSnapshot(count), [count])
  return (
    <div className="flex min-h-screen flex-col justify-center gap-6 bg-background p-8">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="dot-motion-dec"
          onClick={() => setCount((c) => Math.max(1, c - 1))}
          className="rounded-md border border-border bg-card px-3 py-1.5 font-mono text-xs text-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          -1
        </button>
        <button
          type="button"
          data-testid="dot-motion-inc"
          onClick={() => setCount((c) => c + 1)}
          className="rounded-md border border-border bg-card px-3 py-1.5 font-mono text-xs text-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          +1
        </button>
        {[
          { value: 2, label: "2" },
          { value: 4, label: "4" },
          { value: 6, label: "6" },
          { value: 8, label: "8" },
          { value: 9, label: "9" },
          { value: 12, label: "12" },
          { value: 15, label: "15" },
          { value: 18, label: "18" },
          { value: 20, label: "20" },
          { value: 100, label: "99+" },
        ].map((target) => (
          <button
            key={target.value}
            type="button"
            data-testid={`dot-motion-set-${target.value}`}
            onClick={() => setCount(target.value)}
            className="rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-xs text-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {target.label}
          </button>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-6">
        {(["dark", "light"] as const).map((mode) => (
          <div
            key={mode}
            data-tn-mode={mode}
            data-theme-mode={mode}
            className={`alook-tn ${mode === "dark" ? "dark" : ""} flex flex-col items-center gap-4 rounded-3xl border border-border bg-(--tn-paper) p-8 text-foreground`}
          >
            <span className="font-mono text-xs text-muted-foreground">
              {mode === "dark" ? "Dark — Cosmic Ascent Dot-Matrix" : "Light — Cosmic Ascent Dot-Matrix"}
            </span>
            <div className="flex h-20 w-20 items-center justify-center rounded-2xl border border-border/50 bg-background/40">
              <ActiveSessionsRailCounterView snapshot={snapshot} initialOpen={false} />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

export const DigitMotionShowcase: Story = {
  render: () => <DigitMotionBoard />,
  play: async ({ canvasElement }) => {
    const incBtn = canvasElement.querySelector<HTMLButtonElement>('[data-testid="dot-motion-inc"]')!
    incBtn.click()
    await waitFor(async () => {
      const matrices = canvasElement.querySelectorAll('[data-slot="active-sessions-dot-matrix"]')
      await expect(matrices.length).toBe(2)
      await expect(matrices[0]).toHaveAttribute("data-transition-direction", "up")
      await expect(matrices[0]!.querySelectorAll('circle[data-dot-phase="lit"]').length).toBeGreaterThan(0)
      await expect(matrices[0]!.querySelectorAll('circle[data-dot-phase="flash"]').length).toBeGreaterThan(0)
    })
  },
}
