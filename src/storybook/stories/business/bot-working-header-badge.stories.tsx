import { useEffect, type ReactNode } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { ChevronRight } from "lucide-react"
import { expect, fn, userEvent, waitFor } from "storybook/test"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { CommunityPreviewNavigation } from "../../../web/src/components/community/shell/community-preview-navigation"
import { useOptionalCommunityDbRegistry } from "../../../web/src/lib/community-db/projections"
import { communityKeys } from "../../../web/src/lib/query-keys"
import type { BotsResourceResponse } from "../../../web/src/lib/community/bots/bots"
import { CommunityPreviewProfileOwner } from "../../../web/src/stores/community/profile-preview"
import { Message } from "../../../web/src/components/community/messages/message"
import { Avatar } from "../../../web/src/components/community/community-avatar"
import { ChannelHeader } from "../../../web/src/components/community/channels/channel-header"
import { DmSidebar } from "../../../web/src/components/community/channels/dm/dm-sidebar"
import { DmSidebarBotTasksFolder } from "../../../web/src/components/community/channels/dm/dm-sidebar-bot-tasks"
import { DmHeader } from "../../../web/src/components/community/channels/dm/dm-header"
import { BotWorkingBadgeView } from "../../../web/src/components/community/social/bot-working-badge"
import { BotParallelTasksList } from "../../../web/src/components/community/social/bot-parallel-tasks-list"
import { BotMarkStickerView } from "../../../web/src/components/community/social/bot-mark-sticker"
import { tid } from "../../../web/src/lib/community/testids"
import type { CommunityProfile, DM } from "../../../web/src/lib/community/models/people"
import type { RenderMsg } from "../../../web/src/lib/community/models/message"

const SHOWCASE_NOW_MS = Date.now()
const minsAgo = (mins: number) => new Date(SHOWCASE_NOW_MS - mins * 60_000).toISOString()

const SAMPLE_PARALLEL_TASKS = [
  {
    id: "c_0123456789abcdef",
    purpose: "Investigate & fix layout issues (#7050, #7052), persist default model selection, and capture before/after 2x screenshots",
    status: "working" as const,
    createdAt: minsAgo(6),
    workingSince: minsAgo(4),
    backend: "claude",
    model: "claude-sonnet-4-5-20250929",
  },
  {
    id: "c_1122334455667788",
    purpose: "Verify owner-only parallel task isolation & auth hydration",
    status: "working" as const,
    createdAt: minsAgo(4),
    workingSince: minsAgo(2),
    backend: "agy",
    model: "gemini-4-neon",
  },
  {
    id: "c_2233445566778899",
    purpose: "Audit descender legibility and dark-mode contrast tokens",
    status: "working" as const,
    createdAt: minsAgo(2),
    workingSince: minsAgo(1),
    backend: "codex-cli",
    model: "gpt-5.4",
  },
  {
    id: "c_fedcba9876543210",
    purpose: "Archive earlier Milestone 1 protocol audit notes",
    status: "idle" as const,
    createdAt: minsAgo(25),
    workingSince: null,
    model: null,
  },
  {
    id: "c_3344556677889900",
    purpose: "Prepare Storybook showcase visual regression checks",
    status: "idle" as const,
    createdAt: minsAgo(38),
    workingSince: null,
    backend: "claude",
    model: "claude-opus-4-6",
  },
  {
    id: "c_4455667788990011",
    purpose: "Verify virtualizer row height measurement on folder toggle",
    status: "idle" as const,
    createdAt: minsAgo(52),
    workingSince: null,
    model: null,
  },
  {
    id: "c_5566778899001122",
    purpose: "Document WS contract v17 additive event fingerprint",
    status: "idle" as const,
    createdAt: minsAgo(74),
    workingSince: null,
    model: null,
  },
]

const IDLE_BOT_TASKS = [
  {
    id: "c_idle000000000001",
    purpose: "Wait for follow-up review notes on PR #2043",
    status: "idle" as const,
    createdAt: minsAgo(18),
    workingSince: null,
    model: null,
  },
  {
    id: "c_idle000000000002",
    purpose: "Cached unit test timing baseline",
    status: "idle" as const,
    createdAt: minsAgo(45),
    workingSince: null,
    model: null,
  },
]

const NO_EMOJI_BOT_TASKS = [
  {
    id: "c_noemoji000000001",
    purpose: "Verify label-only working badge when statusEmoji is absent",
    status: "working" as const,
    createdAt: minsAgo(5),
    workingSince: minsAgo(3),
    model: null,
  },
]

const SAMPLE_MARKS = [
  {
    id: "mark-1",
    server: "Alook",
    serverId: "srv-1",
    channel: "gus-uiux",
    channelId: "ch-1",
    note: "Aligned **Parallel tasks** rows and **Bot log** with the canonical `Following` tray layout (`Running` / `Idle` badges, zero model clutter, DM sidebar + DM header only).",
    markedAt: minsAgo(12),
    noteUpdatedAt: minsAgo(10),
    m: {
      id: "msg-1",
      type: "chat" as const,
      authorId: "u_gus",
      authorName: "Gus",
      authorAvatar: "G",
      content: "Expand my own bot's DM sidebar row like a collapsible folder showing each task's description and working/idle state.",
      createdAt: minsAgo(15),
    },
  },
  {
    id: "mark-2",
    server: "Alook",
    serverId: "srv-1",
    channel: "engineering",
    channelId: "ch-2",
    note: "Bumped `BUSINESS_SCHEMA_VERSION` from `16` to `17` per the WS contract lock with `0` D1 migrations and strict owner-only WS routing.",
    markedAt: minsAgo(35),
    noteUpdatedAt: minsAgo(32),
    m: {
      id: "msg-2",
      type: "chat" as const,
      authorId: "u_gus",
      authorName: "Gus",
      authorAvatar: "G",
      content: "Make sure non-owners never receive clone purposes or counts over the wire.",
      createdAt: minsAgo(40),
    },
  },
]

const SHOWCASE_PROFILES: ReadonlyMap<string, CommunityProfile> = new Map([
  ["u_gus", {
    id: "u_gus",
    name: "Gus",
    discriminator: "1813",
    avatar: null,
    avatarVersion: 1,
    kind: "human",
    presence: "online",
  }],
  ["u_maya", {
    id: "u_maya",
    name: "Maya",
    discriminator: "2048",
    avatar: null,
    avatarVersion: 1,
    kind: "human",
    presence: "online",
  }],
  ["bot_evan", {
    id: "bot_evan",
    name: "Evan You",
    discriminator: "6524",
    avatar: null,
    avatarVersion: 1,
    kind: "bot",
    ownerUserId: "u_gus",
    ownedByViewer: true,
    botRuntime: "agy",
    presence: "online",
    statusEmoji: "🧠",
    statusText: "Thinking",
  }],
  ["bot_alli", {
    id: "bot_alli",
    name: "Alli",
    discriminator: "6011",
    avatar: null,
    avatarVersion: 1,
    kind: "bot",
    ownerUserId: "u_teammate",
    ownedByViewer: false,
    botRuntime: "claude",
    presence: "online",
    statusEmoji: "🛠️",
    statusText: "Cooking",
  }],
  ["bot_no_emoji", {
    id: "bot_no_emoji",
    name: "Build Runner",
    discriminator: "5102",
    avatar: null,
    avatarVersion: 1,
    kind: "bot",
    ownerUserId: "u_gus",
    ownedByViewer: true,
    botRuntime: "codex",
    presence: "online",
    statusEmoji: null,
    statusText: null,
  }],
  ["bot_idle", {
    id: "bot_idle",
    name: "Review Bot",
    discriminator: "4201",
    avatar: null,
    avatarVersion: 1,
    kind: "bot",
    ownerUserId: "u_gus",
    ownedByViewer: true,
    botRuntime: "codex",
    presence: "online",
    statusEmoji: null,
    statusText: null,
  }],
])

const SHOWCASE_DMS: DM[] = [
  {
    id: "dm_evan",
    userId: "bot_evan",
    peerKind: "bot",
    name: "Evan You",
    discriminator: "6524",
    avatar: "E",
    avatarVersion: 1,
    status: "online",
    preview: "Collapsible DM sidebar folder ready for visual QA",
    pinnedAt: minsAgo(60),
  },
  {
    id: "dm_no_emoji",
    userId: "bot_no_emoji",
    peerKind: "bot",
    name: "Build Runner",
    discriminator: "5102",
    avatar: "B",
    avatarVersion: 1,
    status: "online",
    preview: "Running queued build tasks",
    pinnedAt: minsAgo(75),
    unread: true,
  },
  {
    id: "dm_maya",
    userId: "u_maya",
    peerKind: "human",
    name: "Maya",
    discriminator: "2048",
    avatar: "M",
    avatarVersion: 1,
    status: "online",
    preview: "Looks clean on both themes",
    pinnedAt: minsAgo(90),
  },
  {
    id: "dm_idle",
    userId: "bot_idle",
    peerKind: "bot",
    name: "Review Bot",
    discriminator: "4201",
    avatar: "R",
    avatarVersion: 1,
    status: "online",
    preview: "All 33 contract checks passed",
  },
  {
    id: "dm_alli",
    userId: "bot_alli",
    peerKind: "bot",
    name: "Alli",
    discriminator: "6011",
    avatar: "A",
    avatarVersion: 1,
    status: "online",
    preview: "Checking dark mode contrast",
  },
]

const SHOWCASE_MESSAGES: RenderMsg[] = [
  {
    id: "m1",
    seq: 1,
    authorId: "u_gus",
    authorName: "Gus",
    authorAvatar: "G",
    type: "chat",
    content: "Keep message history and member list clean; let my own bot's DM sidebar row expand inline to show each parallel task's description and working/idle status.",
    createdAt: minsAgo(8),
    grouped: false,
    reactions: [],
    attachments: [],
    embeds: [],
  },
  {
    id: "m2",
    seq: 2,
    authorId: "bot_evan",
    authorName: "Evan You",
    authorAvatar: "E",
    type: "chat",
    content: "Done — expand **Evan You** in the DM sidebar to inspect spinning working rings and muted idle dots, or click `Thinking 3 ›` in the DM header for the 2-line **Parallel tasks** popover.",
    createdAt: minsAgo(6),
    grouped: false,
    reactions: [],
    attachments: [],
    embeds: [],
  },
  {
    id: "m3",
    seq: 3,
    authorId: "bot_alli",
    authorName: "Alli",
    authorAvatar: "A",
    type: "chat",
    content: "Non-owner view stays whisper-quiet: static Ghost `Cooking` on DM sidebar and DM header with zero chevron, zero folder, and zero parallel count.",
    createdAt: minsAgo(4),
    grouped: false,
    reactions: [],
    attachments: [],
    embeds: [],
  },
]

function SeedBotClones({ children }: { children: ReactNode }) {
  const registry = useOptionalCommunityDbRegistry()
  useEffect(() => {
    registry?.queryClient.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
      bots: [
        { id: "bot_evan", machineId: "m_story", runtime: "agy", modelName: "gemini-4-neon", reasoningEffort: null, runtimeConfigRevision: 0, isActive: true },
        { id: "bot_no_emoji", machineId: "m_story", runtime: "codex-cli", modelName: "gpt-5.4", reasoningEffort: null, runtimeConfigRevision: 0, isActive: true },
        { id: "bot_idle", machineId: "m_story", runtime: "codex-cli", modelName: "gpt-5.4", reasoningEffort: null, runtimeConfigRevision: 0, isActive: true },
      ],
    })
    registry?.runtime.ws.actions.applyBotRuntimeSnapshot([
      { botId: "bot_evan", machineId: "m_story", online: true, state: "working", clones: SAMPLE_PARALLEL_TASKS },
      { botId: "bot_no_emoji", machineId: "m_story", online: true, state: "working", clones: NO_EMOJI_BOT_TASKS },
      { botId: "bot_idle", machineId: "m_story", online: true, state: "idle", clones: IDLE_BOT_TASKS },
    ])
  }, [registry])
  return <>{children}</>
}

function ShowcaseShell({ children }: { children: ReactNode }) {
  return (
    <Fixtures accountId="u_gus">
      <CommunityPreviewProfileOwner profiles={SHOWCASE_PROFILES}>
        <CommunityPreviewNavigation value={true}>
          <SeedBotClones>{children}</SeedBotClones>
        </CommunityPreviewNavigation>
      </CommunityPreviewProfileOwner>
    </Fixtures>
  )
}

const meta = {
  title: "Web/Business/BotWorkingBadge",
  component: BotWorkingBadgeView,
  tags: ["autodocs", "ai-generated"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component: "Whisper-quiet Ghost working badge and owner-only collapsible DM sidebar parallel tasks folder, mounted on DM sidebar and DM header.",
      },
    },
  },
  args: {
    botId: "bot_evan",
    authorName: "Evan You",
    isWorking: true,
    statusEmoji: "🧠",
    statusLabel: "Thinking",
    tasks: SAMPLE_PARALLEL_TASKS,
    ownedByViewer: true,
    fallbackModelProvider: "agy",
    fallbackModelLabel: "gemini-4-neon",
    nowMs: SHOWCASE_NOW_MS,
  },
} satisfies Meta<typeof BotWorkingBadgeView>

export default meta
type Story = StoryObj<typeof meta>

export const OwnerWithParallelTasks: Story = {}

export const NonOwnerWorking: Story = {
  args: {
    ownedByViewer: false,
    statusEmoji: "🛠️",
    statusLabel: "Cooking",
  },
}

export const OwnerWorkingZeroTasks: Story = {
  args: {
    ownedByViewer: true,
    statusEmoji: "🌙",
    statusLabel: "Wrapping up",
    tasks: [],
  },
}

export const ParallelTasksListSpecimen: Story = {
  render: () => (
    <div className="max-w-sm overflow-hidden rounded-2xl bg-popover shadow-(--e2) ring-1 ring-foreground/10">
      <BotParallelTasksList
        tasks={SAMPLE_PARALLEL_TASKS.slice(0, 5)}
        fallbackModelProvider="agy"
        fallbackModelLabel="gemini-4-neon"
        nowMs={SHOWCASE_NOW_MS}
        compact
      />
    </div>
  ),
}

export const DmSidebarFolderSpecimen: Story = {
  render: () => (
    <div className="w-64 rounded-xl border border-border bg-sidebar py-2 text-foreground">
      <DmSidebarBotTasksFolder
        botId="bot_evan"
        tasks={SAMPLE_PARALLEL_TASKS}
        expanded={true}
        fallbackModelProvider="agy"
        fallbackModelLabel="gemini-4-neon"
      />
    </div>
  ),
}

export const AllLiveSurfacesShowcase: Story = {
  parameters: { layout: "fullscreen" },
  render: () => (
    <ShowcaseShell>
      <div className="min-h-screen bg-background p-6 text-foreground">
        <div className="mx-auto grid max-w-5xl grid-cols-[264px_minmax(0,1fr)] overflow-hidden rounded-2xl border border-border bg-background shadow-sm">
          {/* Live Surface 1: DM Sidebar with collapsible owner bot folder */}
          <div className="flex min-h-155 flex-col border-r border-border bg-sidebar">
            <div className="border-b border-border px-3 py-2.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
              DM Sidebar
            </div>
            <DmSidebar
              dms={SHOWCASE_DMS}
              activeDm="dm_evan"
              onPickDm={fn()}
              onCreateGroupDm={fn()}
              onTogglePinDm={fn()}
              onShowFriends={fn()}
            />
          </div>

          {/* Live Surface 2: DM Header (owner with statusEmoji, owner without statusEmoji, non-owner with statusEmoji) & clean messages */}
          <div className="flex min-w-0 flex-col bg-background">
            <DmHeader dm={SHOWCASE_DMS[0]!} titleState="ready" />
            <div className="flex flex-1 flex-col gap-1 px-2 py-4">
              {SHOWCASE_MESSAGES.map((m) => (
                <Message
                  key={m.id}
                  m={m}
                  viewerUserId="u_gus"
                  onOpenProfile={fn()}
                />
              ))}
            </div>
            <div className="border-t border-border">
              <div className="px-4 pt-2 font-mono text-[11px] text-muted-foreground">
                Owner DM Header without statusEmoji (label-only fallback + count)
              </div>
              <DmHeader dm={SHOWCASE_DMS[1]!} titleState="ready" />
            </div>
            <div className="border-t border-border">
              <div className="px-4 pt-2 font-mono text-[11px] text-muted-foreground">
                Non-owner DM Header comparison (static statusEmoji + label, zero count)
              </div>
              <DmHeader dm={SHOWCASE_DMS[4]!} titleState="ready" />
            </div>
          </div>
        </div>
      </div>
    </ShowcaseShell>
  ),
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    const button = await waitFor(() => {
      const el = canvasElement.querySelector<HTMLButtonElement>(`[data-testid="${tid.dmBotTasksToggle("bot_evan")}"]`)
      if (!el) throw new Error("Waiting for bot_evan folder toggle")
      return el
    })
    if (button.getAttribute("aria-expanded") !== "true") {
      await userEvent.click(button)
    }
    const folder = canvasElement.querySelector(`[data-testid="${tid.dmBotTasksFolder("bot_evan")}"]`)
    await expect(folder).not.toBeNull()
    await expect(folder!.querySelectorAll('[data-slot="dm-bot-tasks-row"]')).toHaveLength(5)

    // Real-browser Show more / Show fewer click regression
    const showMore = canvasElement.querySelector<HTMLButtonElement>(`[data-testid="${tid.dmBotTasksShowMore("bot_evan")}"]`)
    await expect(showMore).not.toBeNull()
    await userEvent.click(showMore!)
    await expect(folder!.querySelectorAll('[data-slot="dm-bot-tasks-row"]')).toHaveLength(7)
    await userEvent.click(showMore!)
    await expect(folder!.querySelectorAll('[data-slot="dm-bot-tasks-row"]')).toHaveLength(5)

    // Real-browser collapse & re-expand click regression
    await userEvent.click(button)
    await expect(button.getAttribute("aria-expanded")).toBe("false")
    await expect(canvasElement.querySelector(`[data-testid="${tid.dmBotTasksFolder("bot_evan")}"]`)).toBeNull()
    await userEvent.click(button)
    await expect(button.getAttribute("aria-expanded")).toBe("true")
    await expect(canvasElement.querySelector(`[data-testid="${tid.dmBotTasksFolder("bot_evan")}"]`)).not.toBeNull()

    // Real-browser DM header badge Popover click open & Escape close regression
    const headerBadge = canvasElement.querySelector<HTMLButtonElement>(
      `button[data-testid="${tid.botWorkingHeaderBadge("bot_evan")}"]`,
    )
    await expect(headerBadge).not.toBeNull()
    await userEvent.click(headerBadge!)
    await waitFor(async () => {
      const popover = document.querySelector(`[data-testid="${tid.botWorkingPopover("bot_evan")}"]`)
      if (!popover) throw new Error("Waiting for Parallel tasks popover")
      await expect(popover.textContent).toContain("Parallel tasks")
    })
    await userEvent.keyboard("{Escape}")
    await waitFor(async () => {
      await expect(document.querySelector(`[data-testid="${tid.botWorkingPopover("bot_evan")}"]`)).toBeNull()
    })

    // Zero hardcoded green LED dots; emoji renders when present and omits slot when absent
    await expect(canvasElement.querySelectorAll('[data-slot="bot-working-badge-led"]')).toHaveLength(0)
    const evanBadges = canvasElement.querySelectorAll<HTMLElement>(`[data-testid="${tid.botWorkingHeaderBadge("bot_evan")}"]`)
    await expect(evanBadges).toHaveLength(2)
    for (const badge of evanBadges) {
      await expect(badge.querySelector('[data-slot="bot-working-badge-emoji"]')?.textContent).toBe("🧠")
    }
    const noEmojiBadges = canvasElement.querySelectorAll<HTMLElement>(`[data-testid="${tid.botWorkingHeaderBadge("bot_no_emoji")}"]`)
    await expect(noEmojiBadges).toHaveLength(2)
    for (const badge of noEmojiBadges) {
      await expect(badge.querySelector('[data-slot="bot-working-badge-emoji"]')).toBeNull()
      await expect(badge.querySelector('[data-slot="bot-working-badge-label"]')?.textContent).toBe("Working")
    }

    // Compact right-edge alignment across Pin, Unread, and compact 18px > tasks toggles (0 overlap)
    const mayaPinSlot = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.dmRow("dm_maya")}"] [data-slot="dm-sidebar-pinned-indicator"]`)
    const evanPinSlot = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.dmRow("dm_evan")}"] [data-slot="dm-sidebar-pinned-indicator"]`)
    const noEmojiPinSlot = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.dmRow("dm_no_emoji")}"] [data-slot="dm-sidebar-pinned-indicator"]`)
    const noEmojiUnreadSlot = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.dmRow("dm_no_emoji")}"] [data-slot="dm-sidebar-unread-indicator"]`)
    const noEmojiToggle = canvasElement.querySelector<HTMLButtonElement>(`[data-testid="${tid.dmBotTasksToggle("bot_no_emoji")}"]`)
    const idleToggle = canvasElement.querySelector<HTMLButtonElement>(`[data-testid="${tid.dmBotTasksToggle("bot_idle")}"]`)
    await expect(mayaPinSlot).not.toBeNull()
    await expect(evanPinSlot).not.toBeNull()
    await expect(noEmojiPinSlot).not.toBeNull()
    await expect(noEmojiUnreadSlot).not.toBeNull()
    await expect(noEmojiToggle).not.toBeNull()
    await expect(idleToggle).not.toBeNull()

    const evanRowRect = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.dmRow("dm_evan")}"]`)!.getBoundingClientRect()
    for (const toggleBtn of [button, noEmojiToggle!, idleToggle!]) {
      const rect = toggleBtn.getBoundingClientRect()
      await expect(rect.width).toBeLessThanOrEqual(18.5)
      await expect(Math.abs((evanRowRect.right - rect.right) - 6)).toBeLessThanOrEqual(0.5)
    }
    const evanPinRect = evanPinSlot!.getBoundingClientRect()
    await expect(button.getBoundingClientRect().left - evanPinRect.right).toBeGreaterThanOrEqual(1.5)
    const noEmojiPinRect = noEmojiPinSlot!.getBoundingClientRect()
    await expect(noEmojiToggle!.getBoundingClientRect().left - noEmojiPinRect.right).toBeGreaterThanOrEqual(1.5)
    const noEmojiUnreadRect = noEmojiUnreadSlot!.getBoundingClientRect()
    await expect(noEmojiPinRect.left - noEmojiUnreadRect.right).toBeGreaterThanOrEqual(1.5)

    // Assert 0px height delta between working bot DM rows and normal DM rows + zero horizontal overflow
    const workingOwnerRow = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.dmRow("dm_evan")}"]`)
    const workingNoEmojiRow = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.dmRow("dm_no_emoji")}"]`)
    const workingNonOwnerRow = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.dmRow("dm_alli")}"]`)
    const normalRow = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.dmRow("dm_maya")}"]`)
    await expect(workingOwnerRow).not.toBeNull()
    await expect(workingNoEmojiRow).not.toBeNull()
    await expect(workingNonOwnerRow).not.toBeNull()
    await expect(normalRow).not.toBeNull()
    const normalHeight = normalRow!.getBoundingClientRect().height
    for (const row of [workingOwnerRow!, workingNoEmojiRow!, workingNonOwnerRow!, normalRow!]) {
      await expect(Math.abs(row.getBoundingClientRect().height - normalHeight)).toBeLessThanOrEqual(0.5)
      await expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth)
    }

    // Assert zero descender clipping on compact sidebar badges and folder task purposes
    const checkedLabels = canvasElement.querySelectorAll<HTMLElement>(
      '[data-slot="bot-working-badge-label"], [data-slot="dm-bot-tasks-purpose"]',
    )
    for (const label of checkedLabels) {
      await expect(label.scrollHeight).toBeLessThanOrEqual(label.clientHeight)
    }

    // Assert Option B Soft Tinted Well alignment: zero vertical tree line, task indicator flush
    // with bot name left edge, and task purpose & Show more indented cleanly beneath the name.
    const expandedFolder = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.dmBotTasksFolder("bot_evan")}"]`)
    const list = expandedFolder?.querySelector<HTMLElement>('[data-slot="dm-bot-tasks-list"]')
    const botName = workingOwnerRow!.querySelector<HTMLElement>("span.truncate")
    const spinnerBox = expandedFolder?.querySelector<HTMLElement>('[data-slot="dm-bot-task-spinner"]')?.parentElement
    const idleDotBox = expandedFolder?.querySelector<HTMLElement>('[data-slot="dm-bot-task-idle-dot"]')?.parentElement
    const purpose = expandedFolder?.querySelector<HTMLElement>('[data-slot="dm-bot-tasks-purpose"]')
    const showMoreBtn = expandedFolder?.querySelector<HTMLElement>('[data-slot="dm-bot-tasks-show-more"]')
    await expect(expandedFolder).not.toBeNull()
    await expect(list).not.toBeNull()
    await expect(botName).not.toBeNull()
    await expect(spinnerBox).not.toBeNull()
    await expect(idleDotBox).not.toBeNull()
    await expect(purpose).not.toBeNull()
    await expect(showMoreBtn).not.toBeNull()
    await expect(parseFloat(getComputedStyle(expandedFolder!).borderLeftWidth)).toBe(0)
    await expect(parseFloat(getComputedStyle(list!).borderLeftWidth)).toBe(0)
    const botNameLeftX = botName!.getBoundingClientRect().left
    await expect(Math.abs(spinnerBox!.getBoundingClientRect().left - botNameLeftX)).toBeLessThanOrEqual(0.5)
    await expect(Math.abs(idleDotBox!.getBoundingClientRect().left - botNameLeftX)).toBeLessThanOrEqual(0.5)
    await expect(purpose!.getBoundingClientRect().left - botNameLeftX).toBeGreaterThanOrEqual(16)
    await expect(Math.abs(showMoreBtn!.getBoundingClientRect().left - purpose!.getBoundingClientRect().left)).toBeLessThanOrEqual(0.5)
  },
}

export const BotLogRedesignShowcase: Story = {
  parameters: { layout: "fullscreen" },
  render: () => (
    <ShowcaseShell>
      <div className="min-h-screen bg-background p-8 text-foreground">
        <div className="mx-auto grid max-w-4xl grid-cols-1 gap-6 md:grid-cols-2">
          <div className="flex flex-col gap-2">
            <div className="font-mono text-xs text-muted-foreground">
              Default tab · Parallel tasks
            </div>
            <div className="h-110" data-showcase-card="tasks">
              <BotMarkStickerView
                botId="bot_evan"
                active={true}
                showStop={true}
                stopPending={false}
                onStop={fn()}
                marks={SAMPLE_MARKS}
                parallelTasks={SAMPLE_PARALLEL_TASKS.slice(0, 4)}
                nowMs={SHOWCASE_NOW_MS}
                isLoading={false}
                isError={false}
                marksKnown={true}
              />
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <div className="font-mono text-xs text-muted-foreground">
              Switch tab · Marks
            </div>
            <div className="h-110" data-showcase-card="marks">
              <BotMarkStickerView
                botId="bot_evan"
                active={false}
                showStop={false}
                stopPending={false}
                onStop={fn()}
                marks={SAMPLE_MARKS}
                parallelTasks={SAMPLE_PARALLEL_TASKS.slice(0, 4)}
                nowMs={SHOWCASE_NOW_MS}
                isLoading={false}
                isError={false}
                marksKnown={true}
              />
            </div>
          </div>
        </div>
      </div>
    </ShowcaseShell>
  ),
}

export const MobileShowcase: Story = {
  parameters: { layout: "fullscreen" },
  render: () => (
    <ShowcaseShell>
      <div className="min-h-screen w-full overflow-x-hidden bg-background text-foreground">
        <DmHeader
          dm={{ ...SHOWCASE_DMS[0]!, name: "Evan You — Frontend Architect" }}
          onBack={fn()}
          titleState="ready"
        />
        <div className="border-b border-border bg-sidebar">
          <div className="px-3 pt-2 font-mono text-[11px] text-muted-foreground">
            DM Sidebar · owner bot folder
          </div>
          <div className="h-96">
            <DmSidebar
              dms={SHOWCASE_DMS}
              activeDm="dm_evan"
              onPickDm={fn()}
              onCreateGroupDm={fn()}
              onTogglePinDm={fn()}
              onShowFriends={fn()}
            />
          </div>
        </div>
        <div className="px-3 py-4">
          <div className="h-84">
            <BotMarkStickerView
              botId="bot_evan"
              active={true}
              showStop={true}
              stopPending={false}
              onStop={fn()}
              marks={SAMPLE_MARKS}
              parallelTasks={SAMPLE_PARALLEL_TASKS.slice(0, 4)}
              nowMs={SHOWCASE_NOW_MS}
              isLoading={false}
              isError={false}
              marksKnown={true}
            />
          </div>
        </div>
      </div>
    </ShowcaseShell>
  ),
  play: async ({ canvasElement }) => {
    const button = await waitFor(() => {
      const el = canvasElement.querySelector<HTMLButtonElement>(`[data-testid="${tid.dmBotTasksToggle("bot_evan")}"]`)
      if (!el) throw new Error("Waiting for mobile bot_evan folder toggle")
      return el
    })
    if (button.getAttribute("aria-expanded") !== "true") {
      await userEvent.click(button)
    }
  },
}

export const DescenderAuditShowcase: Story = {
  parameters: { layout: "fullscreen" },
  render: () => (
    <ShowcaseShell>
      <div className="min-h-screen bg-background p-6 text-foreground">
        <div className="mx-auto flex max-w-5xl flex-col gap-5">
          <div className="rounded-xl border border-border bg-card p-4">
            <div className="mb-3 font-mono text-xs text-muted-foreground">
              All running &amp; lifecycle presets · descender audit (g / p / y)
            </div>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5">
              {[
                { id: "p_think", emoji: "🧠", label: "Thinking", owner: true, tasks: SAMPLE_PARALLEL_TASKS },
                { id: "p_cook", emoji: "🛠️", label: "Cooking", owner: false, tasks: [] },
                { id: "p_build", emoji: "🚀", label: "Building", owner: true, tasks: SAMPLE_PARALLEL_TASKS },
                { id: "p_craft", emoji: "🔥", label: "Crafting", owner: false, tasks: [] },
                { id: "p_tinker", emoji: "🔧", label: "Tinkering", owner: true, tasks: SAMPLE_PARALLEL_TASKS },
                { id: "p_wrap", emoji: "🌙", label: "Wrapping up", owner: false, tasks: [] },
                { id: "p_fallback", emoji: null, label: "Working", owner: true, tasks: SAMPLE_PARALLEL_TASKS.slice(0, 2) },
              ].map((item) => (
                <div key={item.id} className="inline-flex items-baseline gap-2">
                  <span className="text-sm font-semibold text-foreground">Evan You</span>
                  <BotWorkingBadgeView
                    botId={item.id}
                    authorName="Evan You"
                    isWorking={true}
                    statusEmoji={item.emoji}
                    statusLabel={item.label}
                    tasks={item.tasks}
                    ownedByViewer={item.owner}
                    nowMs={SHOWCASE_NOW_MS}
                  />
                </div>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-[260px_375px] items-start gap-5">
            <div className="overflow-hidden rounded-xl border border-border bg-sidebar">
              <div className="border-b border-border px-3 py-2 font-mono text-xs text-muted-foreground">
                DM Sidebar
              </div>
              <DmSidebar
                dms={SHOWCASE_DMS}
                activeDm="dm_evan"
                onPickDm={fn()}
                onCreateGroupDm={fn()}
                onTogglePinDm={fn()}
                onShowFriends={fn()}
              />
            </div>

            <div className="overflow-hidden rounded-xl border border-border bg-background">
              <div className="border-b border-border px-3 py-2 font-mono text-xs text-muted-foreground">
                Mobile 375px
              </div>
              <DmHeader
                dm={{ ...SHOWCASE_DMS[0]!, name: "Evan You — Frontend Architect" }}
                onBack={fn()}
                titleState="ready"
              />
              <div className="flex flex-col gap-1 px-1 py-2">
                <Message
                  m={SHOWCASE_MESSAGES[1]!}
                  viewerUserId="u_gus"
                  onOpenProfile={fn()}
                />
                <Message
                  m={SHOWCASE_MESSAGES[2]!}
                  viewerUserId="u_gus"
                  onOpenProfile={fn()}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </ShowcaseShell>
  ),
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    const labels = canvasElement.querySelectorAll<HTMLElement>('[data-slot="bot-working-badge-label"]')
    await expect(labels.length).toBeGreaterThanOrEqual(6)
    for (const label of labels) {
      await expect(label.scrollHeight).toBeLessThanOrEqual(label.clientHeight)
    }
    const badges = canvasElement.querySelectorAll<HTMLElement>('[data-slot="bot-working-badge"]')
    for (const badge of badges) {
      await expect(badge.scrollHeight).toBeLessThanOrEqual(badge.clientHeight)
    }
  },
}

export const BadgeAndRedesignedBotLog: Story = {
  render: () => (
    <div className="flex max-w-md flex-col gap-4">
      <div className="flex items-center gap-2">
        <span className="text-sm font-medium text-foreground">Evan You</span>
        <BotWorkingBadgeView
          botId="bot_evan"
          authorName="Evan You"
          isWorking={true}
          statusEmoji="🧠"
          statusLabel="Thinking"
          tasks={SAMPLE_PARALLEL_TASKS.slice(0, 4)}
          ownedByViewer={true}
          nowMs={SHOWCASE_NOW_MS}
        />
      </div>
      <BotMarkStickerView
        botId="bot_evan"
        active={true}
        showStop={true}
        stopPending={false}
        onStop={fn()}
        marks={SAMPLE_MARKS}
        parallelTasks={SAMPLE_PARALLEL_TASKS.slice(0, 4)}
        nowMs={SHOWCASE_NOW_MS}
        isLoading={false}
        isError={false}
        marksKnown={true}
      />
    </div>
  ),
}

const SIDECHAT_DELETE_TASKS = [
  {
    id: "ch_chat_hero",
    purpose: "Fix mobile homepage hero fullscreen height and spacing across iOS Safari viewports",
    status: "working" as const,
    createdAt: minsAgo(4),
    workingSince: minsAgo(2),
    backend: "codex-cli",
    model: "gpt-5.4",
  },
  {
    id: "ch_chat_touch",
    purpose: "Audit GenUI mobile touch interactions",
    status: "idle" as const,
    createdAt: minsAgo(18),
    workingSince: null,
    model: null,
    historical: true,
    unread: true,
  },
  {
    id: "ch_chat_lcov",
    purpose: "Review LCOV patch coverage",
    status: "idle" as const,
    createdAt: minsAgo(45),
    workingSince: null,
    model: null,
    historical: true,
  },
]

export const BotChatDeleteShowcase: Story = {
  parameters: { layout: "fullscreen" },
  render: () => (
    <ShowcaseShell>
      <div className="flex min-h-screen bg-background text-foreground">
        <aside className="hidden w-65 shrink-0 flex-col border-r border-border bg-sidebar p-2 sm:flex">
          <div className="mb-1 flex items-center gap-2 rounded-md bg-sidebar-accent/40 px-2 py-2 text-sm font-medium">
            <Avatar label="EY" seed="bot_evan" size={28} presence="online" ringColor="var(--sidebar)" />
            <span className="truncate text-foreground">Evan You</span>
          </div>
          <DmSidebarBotTasksFolder
            botId="bot_evan"
            tasks={SIDECHAT_DELETE_TASKS}
            expanded
            fallbackModelProvider="codex-cli"
            fallbackModelLabel="gpt-5.4"
            activeSidechatId="ch_chat_hero"
            onOpenSidechat={fn()}
            onDeleteSidechat={async () => {}}
          />
        </aside>
        <main className="flex min-w-0 flex-1 flex-col bg-background">
          <div className="border-b border-border">
            <ChannelHeader
              channel="Evan You"
              kind="thread"
              leadingIcon={<Avatar label="EY" seed="bot_evan" size={24} presence="online" />}
              secondaryTopic={{
                value: "Fix mobile homepage hero fullscreen height and spacing across iOS Safari viewports",
                placeholder: "Untitled",
              }}
              allowFreeformRename
              renameValue="Fix mobile homepage hero fullscreen height and spacing across iOS Safari viewports"
              renameTitle="Rename chat"
              rightPanel={null}
              onToggle={fn()}
              noServerDefaultNotif={false}
              defaultNotifLabel="Use DM default"
              notifLevel="All Messages"
              onSetNotifLevel={fn()}
              mobileBack={fn()}
              mobileBackDisplay="always"
              tools={{ threads: false, pinned: false, members: false }}
              onRename={fn()}
              onDelete={async () => {}}
              deleteLabel="Delete chat"
              deleteTitle="Delete chat?"
              deleteDescription="This permanently deletes this chat and its messages. This action cannot be undone."
              deleteTestId={tid.dmBotSidechatHeaderDelete}
            />
          </div>
          <div className="flex flex-1 flex-col gap-2 p-4">
            <Message m={SHOWCASE_MESSAGES[1]!} viewerUserId="u_demo" onOpenProfile={fn()} />
          </div>
        </main>
      </div>
    </ShowcaseShell>
  ),
}

export const BotChatLoadingShowcase: Story = {
  parameters: { layout: "fullscreen" },
  render: () => (
    <ShowcaseShell>
      <div className="min-h-screen bg-background p-4 text-foreground sm:p-6">
        <div className="mx-auto grid max-w-2xl grid-cols-1 gap-5 sm:grid-cols-2">
          <div className="flex flex-col gap-2">
            <div className="font-mono text-xs text-muted-foreground">
              Before · Cold expand (blank while fetching)
            </div>
            <aside className="flex w-full flex-col overflow-hidden rounded-xl border border-border bg-sidebar p-2">
              <div className="relative flex w-full items-center">
                <div className="flex w-full items-center gap-3 rounded-md px-2 py-2 pr-8 text-sm font-medium">
                  <Avatar label="EY" seed="bot_evan" size={32} presence="online" ringColor="var(--sidebar)" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-foreground">Evan You</div>
                    <div className="truncate text-xs text-muted-foreground/70">Waiting for chats…</div>
                  </div>
                </div>
                <span className="pointer-events-none absolute right-1.5 flex size-4.5 items-center justify-center text-muted-foreground">
                  <ChevronRight className="size-3.5 rotate-90" />
                </span>
              </div>
              <DmSidebarBotTasksFolder
                botId="bot_evan_before"
                tasks={[]}
                expanded
                loading={false}
              />
              <div className="relative flex w-full items-center">
                <div className="flex w-full items-center gap-3 rounded-md px-2 py-2 text-sm font-medium text-muted-foreground">
                  <Avatar label="M" seed="u_maya" size={32} presence="online" ringColor="var(--sidebar)" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-foreground">Maya</div>
                    <div className="truncate text-xs text-muted-foreground/70">Looks clean on both themes</div>
                  </div>
                </div>
              </div>
            </aside>
          </div>

          <div className="flex flex-col gap-2">
            <div className="font-mono text-xs text-muted-foreground">
              After · Cold expand skeleton &amp; loaded chats
            </div>
            <aside className="flex w-full flex-col overflow-hidden rounded-xl border border-border bg-sidebar p-2">
              <div className="relative flex w-full items-center">
                <div className="flex w-full items-center gap-3 rounded-md px-2 py-2 pr-8 text-sm font-medium">
                  <Avatar label="EY" seed="bot_evan" size={32} presence="online" ringColor="var(--sidebar)" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-foreground">Evan You</div>
                    <div className="truncate text-xs text-muted-foreground/70">Fetching chats…</div>
                  </div>
                </div>
                <span className="pointer-events-none absolute right-1.5 flex size-4.5 items-center justify-center text-muted-foreground">
                  <ChevronRight className="size-3.5 rotate-90" />
                </span>
              </div>
              <DmSidebarBotTasksFolder
                botId="bot_evan_loading"
                tasks={[]}
                expanded
                loading
              />
              <div className="relative flex w-full items-center">
                <div className="flex w-full items-center gap-3 rounded-md bg-sidebar-accent px-2 py-2 pr-8 text-sm font-medium">
                  <Avatar label="RB" seed="bot_idle" size={32} presence="online" ringColor="var(--sidebar)" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-foreground">Review Bot</div>
                    <div className="truncate text-xs text-muted-foreground/70">Loaded chats</div>
                  </div>
                </div>
                <span className="pointer-events-none absolute right-1.5 flex size-4.5 items-center justify-center text-muted-foreground">
                  <ChevronRight className="size-3.5 rotate-90" />
                </span>
              </div>
              <DmSidebarBotTasksFolder
                botId="bot_idle_loaded"
                tasks={SIDECHAT_DELETE_TASKS}
                expanded
                fallbackModelProvider="codex-cli"
                fallbackModelLabel="gpt-5.4"
                activeSidechatId="ch_chat_hero"
                onOpenSidechat={fn()}
                onDeleteSidechat={async () => {}}
              />
            </aside>
          </div>
        </div>
      </div>
    </ShowcaseShell>
  ),
}
