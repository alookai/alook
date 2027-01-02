import { useMemo, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { http } from "msw"
import { expect, fn, userEvent, waitFor } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { communityJson } from "../../preview/community-response"
import { CommunityShellLayout } from "@/components/community/shell/community-shell-layout"
import { CommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { RailStatusDockView } from "@/components/community/shell/rail/rail-status-dock"
import {
  FeedbackDotMatrix,
  ZenFeedbackCardBody,
} from "@/components/community/shell/rail/feedback-rail-popover-body"
import { FeedbackRailTriggerView } from "@/components/community/shell/rail/feedback-rail-trigger"
import type { UserFeedbackReply } from "@alook/shared"
import { InboxDockTrigger } from "@/components/community/shell/inbox/inbox-dock-trigger"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import { resolveCommunityUserBarClearancePx } from "@/components/community/shell/shell-frame-geometry"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { Avatar } from "@/components/community/community-avatar"
import {
  DEMO_CHANNELS,
  DEMO_PROFILES,
  DEMO_SERVERS,
} from "@/components/home/landing-interactive-shell-data"
import { createThemeScope } from "@/lib/theme/pack-contract"
import type { ActiveSessionsSnapshot } from "@/lib/community/rail/active-sessions-model"
import type { BotTask } from "@/lib/community/models/bot-task"
import type { Breakpoint } from "@/hooks/use-mobile"
import styles from "@/components/community/shell/rail/feedback-rail-trigger.module.css"
import { cn } from "@/lib/utils"

const DEMO_SNAPSHOT: ActiveSessionsSnapshot = {
  total: 4,
  tier: "charged",
  botGroups: [
    {
      botId: "bot-evan",
      name: "Evan You",
      avatar: "avatar:beam:Evan",
      isWorking: true,
      modelProvider: "agy",
      modelLabel: "gemini-4-neon",
      tasks: [],
    },
  ],
}

const DEMO_TASKS: readonly BotTask[] = [
  {
    id: "task-zen-1",
    messageId: "m-zen-1",
    channelId: "ch-uiux",
    channelName: "gus-uiux",
    channelType: "text",
    serverId: "demo-studio",
    serverName: "Alook",
    title: "Polish Server Rail feedback flow",
    status: "running",
    latestNote: "Refining Phase 2",
    blockedBy: [],
    updatedAt: "2026-12-29T11:30:00.000Z",
    createdAt: "2026-12-29T10:45:00.000Z",
    participants: [
      {
        botId: "bot-evan",
        botName: "Evan You",
        botAvatar: "avatar:beam:Evan",
        status: "running",
        latestNote: "Refining Phase 2",
        updatedAt: "2026-12-29T11:30:00.000Z",
        createdAt: "2026-12-29T10:45:00.000Z",
      },
    ],
  },
]

const SAMPLE_MESSAGES = [
  {
    id: "m1",
    authorId: "demo-aria",
    authorName: "Aria",
    avatar: "avatar:beam:Aria",
    time: "18:54",
    body: "Switch tabs feel super crisp now — the concentric 2px pill well sits flush in both light and dark.",
  },
  {
    id: "m2",
    authorId: "demo-noah",
    authorName: "Noah",
    avatar: "avatar:beam:Noah",
    time: "18:59",
    body: "Tasks dot-matrix now sweeps full-grid on state transitions just like Combo Number.",
  },
  {
    id: "m3",
    authorId: "demo-liam",
    authorName: "Liam",
    avatar: "avatar:beam:Liam",
    time: "19:06",
    body: "The feedback button sits right below Search — click it anytime without leaving your conversation.",
  },
]

const FULL_DRAFT_EXAMPLE =
  "The server rail feels so calm now. Adding a quick way to search inside one thread would make mornings effortless."

const SAMPLE_TEAM_REPLY: UserFeedbackReply = {
  id: "fb-reply-1",
  feedbackText: "Adding a quick way to search inside one thread would make mornings effortless.",
  replyText: "Just shipped in-thread search — press ⌘F inside any thread to filter messages right away. Thanks for nudging us on this!",
  repliedAt: "2h\u00A0ago",
  unread: true,
}

const STAGES_5 = [
  {
    badge: "0/28 · Empty",
    caption: "0 chars · dim 7×4 LED wells",
    draft: "",
    litDots: 0,
    sent: false,
  },
  {
    badge: "5/28 · Early typing",
    caption: "12 chars · warm amber ignition",
    draft: "Love the new",
    litDots: 5,
    sent: false,
  },
  {
    badge: "15/28 · Mid typing",
    caption: "36 chars · cobalt phosphor wave",
    draft: "Switching channels feels super crisp",
    litDots: 15,
    sent: false,
  },
  {
    badge: "28/28 · Full matrix",
    caption: "68+ chars · full emerald + sparks",
    draft: FULL_DRAFT_EXAMPLE,
    litDots: 28,
    sent: false,
  },
  {
    badge: "Sent! · 7×7 Check",
    caption: "620ms sweep · postcard payoff",
    draft: "",
    litDots: 28,
    sent: true,
  },
] as const

function RailFeedbackShellPreview({
  themeMode = "light",
  breakpoint = "desktop",
  latestReply = null,
}: {
  themeMode?: "light" | "dark"
  breakpoint?: Breakpoint
  latestReply?: UserFeedbackReply | null
}) {
  const [activeChannel, setActiveChannel] = useState("demo-general")
  const shellThemeScope = useMemo(
    () => createThemeScope({
      scopeId: `storybook-rail-feedback-v3-${themeMode}`,
      packId: "technostalgia",
      mode: themeMode,
    }),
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
    <AccountFixtures>
      <div className="flex h-screen w-screen overflow-hidden">
        <CommunityShellLayout
          breakpoint={breakpoint}
          surface="list"
          shellThemeScope={shellThemeScope}
          userBarClearancePx={clearancePx}
          rail={(
            <CommunityPreviewNavigation value={false}>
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
                feedbackSlot={latestReply
                  ? <FeedbackRailTriggerView latestReply={latestReply} />
                  : undefined}
                footer={(
                  <RailStatusDockView
                    snapshot={DEMO_SNAPSHOT}
                    tasks={DEMO_TASKS}
                    showCombo
                    showTasks
                  />
                )}
              />
            </CommunityPreviewNavigation>
          )}
          sidebar={(
            <ChannelSidebarTreeOwner
              scopeKey={`storybook:rail-feedback-v3-${themeMode}-${breakpoint}`}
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
                runningBotCount: 1,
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
    </AccountFixtures>
  )
}

function DotMatrixGallery({ themeMode }: { themeMode: "light" | "dark" }) {
  const isDark = themeMode === "dark"
  return (
    <div
      className={cn(
        "min-h-screen w-full px-8 py-7",
        isDark ? "bg-[#070709] text-foreground" : "bg-[#e8dfcf] text-foreground",
      )}
    >
      <div className="mb-5 flex items-baseline justify-between">
        <div>
          <h1 className="font-heading text-lg font-semibold tracking-[-0.015em] text-foreground">
            7×4 Hardware LED Dot-Matrix · Dot-by-Dot Typing Ignition ({isDark ? "Dark" : "Light"})
          </h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            28 circular LEDs illuminate diagonally every ~2–3 chars
            (amber → Alook cobalt → emerald + rising sparks)
          </p>
        </div>
      </div>

      <div className="grid grid-cols-5 items-start gap-4">
        {STAGES_5.map((stage) => (
          <div key={stage.badge} className="flex flex-col gap-2">
            <div className="px-1">
              <div className="font-mono text-[11px] font-semibold text-foreground">{stage.badge}</div>
              <div className="text-[11px] text-muted-foreground">{stage.caption}</div>
            </div>
            <div
              data-slot="popover-content"
              className={cn(
                styles.card,
                "relative overflow-hidden w-full px-5.5 pt-5 pb-4.5 text-popover-foreground",
              )}
            >
              <ZenFeedbackCardBody
                draft={stage.draft}
                sent={stage.sent}
                autoFocus={false}
                staticSparks
              />
            </div>
          </div>
        ))}
      </div>

      <div className="mt-7">
        <div className="mb-3 px-1 font-mono text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
          3× Macro Close-Up · 7×4 LED Matrix (28 circular phosphor pixels)
        </div>
        <div className="grid grid-cols-4 gap-4">
          {STAGES_5.slice(0, 4).map((stage) => (
            <div
              key={stage.badge}
              className={cn(
                styles.card,
                "relative overflow-visible! flex items-center justify-between px-6 py-8",
              )}
            >
              <div>
                <div className="font-mono text-xs font-semibold text-foreground">{stage.badge}</div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">{stage.caption}</div>
              </div>
              <div className="origin-right scale-[2.4] pr-1">
                <FeedbackDotMatrix litDots={stage.litDots} staticSparks />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

const meta: Meta = {
  title: "Web/Business/Server Rail Zen Feedback",
  parameters: {
    layout: "fullscreen",
  },
}

export default meta
type Story = StoryObj

async function openFeedbackWithDraft(draft: string) {
  const trigger = await waitFor(() => {
    const el = document.querySelector<HTMLButtonElement>('[data-testid="community-server-rail-feedback"]')
    if (!el) throw new Error("feedback trigger not mounted")
    return el
  })
  await userEvent.click(trigger)
  const textarea = await waitFor(() => {
    const el = document.querySelector<HTMLTextAreaElement>('[data-slot="zen-feedback-composer"] textarea')
    if (!el) throw new Error("feedback composer not mounted")
    return el
  })
  await userEvent.click(textarea)
  await userEvent.type(textarea, draft)
  await waitFor(async () => {
    const dots = document.querySelector('[data-slot="feedback-dot-matrix"]')
    const sendBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="community-server-rail-feedback-popover"] button[type="button"]',
    )
    await expect(textarea.value).toBe(draft)
    await expect(Number(dots?.getAttribute("data-lit-dots") ?? "0")).toBeGreaterThan(0)
    await expect(sendBtn).not.toBeDisabled()
  })
}

export const DesktopLight: Story = {
  globals: { theme: "light" },
  render: () => <RailFeedbackShellPreview themeMode="light" />,
  play: async () => {
    await openFeedbackWithDraft("Switching channels feels super crisp")
  },
}

export const DesktopDark: Story = {
  globals: { theme: "dark" },
  render: () => <RailFeedbackShellPreview themeMode="dark" />,
  play: async () => {
    await openFeedbackWithDraft("Switching channels feels super crisp")
  },
}

export const SubmittedLight: Story = {
  globals: { theme: "light" },
  parameters: {
    msw: {
      handlers: [
        http.post("*/api/community/platform/user-feedback", () =>
          communityJson({ kind: "user_feedback", createdAt: "2026-12-29T12:00:00.000Z" }, { status: 201 }),
        ),
      ],
    },
  },
  render: () => <RailFeedbackShellPreview themeMode="light" />,
  play: async () => {
    await openFeedbackWithDraft("Switching channels feels super crisp")
    const sendBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="community-server-rail-feedback-popover"] button[type="button"]',
    )
    if (!sendBtn) throw new Error("feedback send button not mounted")
    await userEvent.click(sendBtn)
    const sent = await waitFor(() => {
      const el = document.querySelector('[data-slot="feedback-sent-confirmation"]')
      if (!el) throw new Error("feedback sent confirmation not mounted")
      return el
    })
    const flashes = [...sent.querySelectorAll<SVGCircleElement>('svg circle[class*="matrixFlash"]')]
    await expect(flashes).toHaveLength(37)
    for (const circle of flashes) {
      for (const animation of circle.getAnimations()) animation.finish()
      await expect(getComputedStyle(circle).opacity).toBe("0")
      circle.style.animation = "none"
      await expect(getComputedStyle(circle).opacity).toBe("0")
    }
    const heading = sent.querySelector<HTMLElement>("p")
    await expect(heading).not.toBeNull()
    const prevFontSize = document.documentElement.style.fontSize
    document.documentElement.style.fontSize = "125%"
    try {
      await waitFor(async () => {
        const style = getComputedStyle(heading!)
        const fontSize = parseFloat(style.fontSize)
        const lineHeight = parseFloat(style.lineHeight)
        await expect(fontSize).toBeGreaterThanOrEqual(35)
        await expect(lineHeight / fontSize).toBeGreaterThanOrEqual(1.2)
      })
    } finally {
      document.documentElement.style.fontSize = prevFontSize
    }
  },
}

export const DotMatrixLight: Story = {
  globals: { theme: "light" },
  render: () => <DotMatrixGallery themeMode="light" />,
}

export const DotMatrixDark: Story = {
  globals: { theme: "dark" },
  render: () => <DotMatrixGallery themeMode="dark" />,
}

export const MobileLight: Story = {
  globals: { theme: "light" },
  render: () => <RailFeedbackShellPreview themeMode="light" breakpoint="mobile" />,
  play: async () => {
    await openFeedbackWithDraft(FULL_DRAFT_EXAMPLE)
  },
}

export const MobileDark: Story = {
  globals: { theme: "dark" },
  render: () => <RailFeedbackShellPreview themeMode="dark" breakpoint="mobile" />,
  play: async () => {
    await openFeedbackWithDraft(FULL_DRAFT_EXAMPLE)
  },
}

async function openFeedbackPopover() {
  const trigger = await waitFor(() => {
    const el = document.querySelector<HTMLButtonElement>('[data-testid="community-server-rail-feedback"]')
    if (!el) throw new Error("feedback trigger not mounted")
    return el
  })
  await userEvent.click(trigger)
  await waitFor(() => {
    const el = document.querySelector('[data-slot="feedback-team-reply"]')
    if (!el) throw new Error("feedback team reply not mounted")
    return el
  })
}

export const ReplyDesktopLight: Story = {
  globals: { theme: "light" },
  render: () => <RailFeedbackShellPreview themeMode="light" latestReply={SAMPLE_TEAM_REPLY} />,
  play: async () => {
    await openFeedbackPopover()
  },
}

export const ReplyDesktopDark: Story = {
  globals: { theme: "dark" },
  render: () => <RailFeedbackShellPreview themeMode="dark" latestReply={SAMPLE_TEAM_REPLY} />,
  play: async () => {
    await openFeedbackPopover()
  },
}

export const ReplyMobileLight: Story = {
  globals: { theme: "light", viewport: { value: "mobile1" } },
  render: () => <RailFeedbackShellPreview themeMode="light" breakpoint="mobile" latestReply={SAMPLE_TEAM_REPLY} />,
  play: async () => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    await openFeedbackPopover()
    const popover = document.querySelector<HTMLElement>('[data-testid="community-server-rail-feedback-popover"]')
    await expect(popover).not.toBeNull()
    await waitFor(async () => {
      const running = popover!.getAnimations({ subtree: true }).some((anim) => anim.playState === "running")
      await expect(running).toBe(false)
    })
    const dismissBtn = document.querySelector<HTMLButtonElement>('[data-slot="feedback-reply-dismiss"]')
    await expect(dismissBtn).not.toBeNull()
    const rect = dismissBtn!.getBoundingClientRect()
    const before = getComputedStyle(dismissBtn!, "::before")
    const topInset = before.content !== "none" ? (parseFloat(before.top) || 0) : 0
    const bottomInset = before.content !== "none" ? (parseFloat(before.bottom) || 0) : 0
    const leftInset = before.content !== "none" ? (parseFloat(before.left) || 0) : 0
    const rightInset = before.content !== "none" ? (parseFloat(before.right) || 0) : 0
    await expect(rect.height - topInset - bottomInset).toBeGreaterThanOrEqual(44)
    await expect(rect.width - leftInset - rightInset).toBeGreaterThanOrEqual(44)
  },
}

export const ReplyMobileDark: Story = {
  globals: { theme: "dark", viewport: { value: "mobile1" } },
  render: () => <RailFeedbackShellPreview themeMode="dark" breakpoint="mobile" latestReply={SAMPLE_TEAM_REPLY} />,
  play: async () => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    await openFeedbackPopover()
  },
}
