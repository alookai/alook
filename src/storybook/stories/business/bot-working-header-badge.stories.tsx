import { useEffect, type ReactNode } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { CommunityPreviewNavigation } from "../../../web/src/components/community/shell/community-preview-navigation"
import { useOptionalCommunityDbRegistry } from "../../../web/src/lib/community-db/projections"
import { CommunityPreviewProfileOwner } from "../../../web/src/stores/community/profile-preview"
import { Message } from "../../../web/src/components/community/messages/message"
import { MemberList } from "../../../web/src/components/community/members/member-list"
import { DmSidebar } from "../../../web/src/components/community/channels/dm/dm-sidebar"
import { DmHeader } from "../../../web/src/components/community/channels/dm/dm-header"
import { BotWorkingBadgeView } from "../../../web/src/components/community/social/bot-working-badge"
import { BotParallelTasksList } from "../../../web/src/components/community/social/bot-parallel-tasks-list"
import { BotMarkStickerView } from "../../../web/src/components/community/social/bot-mark-sticker"
import type { CommunityProfile, DM, Member } from "../../../web/src/lib/community/models/people"
import type { RenderMsg } from "../../../web/src/lib/community/models/message"

const FIXED_NOW_MS = Date.parse("2026-12-13T10:05:00.000Z")

const SAMPLE_PARALLEL_TASKS = [
  {
    id: "c_0123456789abcdef",
    purpose: "Mount BotWorkingBadge uniformly across messages, member list, DM sidebar & DM header",
    status: "working" as const,
    createdAt: "2026-12-13T10:00:00.000Z",
    workingSince: "2026-12-13T10:01:00.000Z",
    model: "gpt-5.4",
  },
  {
    id: "c_1122334455667788",
    purpose: "Verify WS-DO owner-only clone isolation & auth hydration",
    status: "working" as const,
    createdAt: "2026-12-13T10:02:00.000Z",
    workingSince: "2026-12-13T10:02:15.000Z",
    model: "claude-sonnet-4-6",
  },
  {
    id: "c_fedcba9876543210",
    purpose: "Archive earlier Milestone 1 audit notes",
    status: "idle" as const,
    createdAt: "2026-12-13T09:40:00.000Z",
    workingSince: null,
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
    note: "Shipped **Option B2** live `statusText` badge across all 4 surfaces and redesigned the **Bot log** with semantic Technostalgia tokens.",
    markedAt: "2026-12-13T10:03:00.000Z",
    noteUpdatedAt: "2026-12-13T10:04:00.000Z",
    m: {
      id: "msg-1",
      type: "chat" as const,
      authorId: "u_gus",
      authorName: "Gus",
      authorAvatar: "G",
      content: "可以把bot的那个status的文案放到外面显示，加数字代表平行 — 顺便把 bot log 整体 UI 重新设计下。",
      createdAt: "2026-12-13T10:00:00.000Z",
    },
  },
  {
    id: "mark-2",
    server: "Alook",
    serverId: "srv-1",
    channel: "engineering",
    channelId: "ch-2",
    note: "Confirmed `BUSINESS_SCHEMA_VERSION` stays at `16` with `0` D1 migrations and strict owner-only WS routing.",
    markedAt: "2026-12-13T09:50:00.000Z",
    noteUpdatedAt: "2026-12-13T09:52:00.000Z",
    m: {
      id: "msg-2",
      type: "chat" as const,
      authorId: "u_gus",
      authorName: "Gus",
      authorAvatar: "G",
      content: "Make sure non-owners never receive clone purposes or counts over the wire.",
      createdAt: "2026-12-13T09:48:00.000Z",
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
    statusText: "Thinking hard",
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
    name: "Evan You",
    discriminator: "6524",
    avatar: "E",
    avatarVersion: 1,
    status: "online",
    preview: "Milestone 2B ready for visual QA",
  },
  {
    id: "dm_alli",
    userId: "bot_alli",
    name: "Alli",
    discriminator: "6011",
    avatar: "A",
    avatarVersion: 1,
    status: "online",
    preview: "Checking dark mode contrast",
  },
  {
    id: "dm_idle",
    userId: "bot_idle",
    name: "Review Bot",
    discriminator: "4201",
    avatar: "R",
    avatarVersion: 1,
    status: "online",
    preview: "All 33 contract checks passed",
  },
]

const SHOWCASE_MEMBERS: Member[] = [
  {
    id: "mem_gus",
    userId: "u_gus",
    name: "Gus",
    discriminator: "1813",
    avatar: "G",
    avatarVersion: 1,
    role: "owner",
    isCreator: true,
    status: "online",
    sub: "Reviewing UI/UX",
    kind: "human",
  },
  {
    id: "mem_evan",
    userId: "bot_evan",
    name: "Evan You",
    discriminator: "6524",
    avatar: "E",
    avatarVersion: 1,
    role: "member",
    status: "online",
    sub: "",
    statusEmoji: "🧠",
    statusText: "Thinking hard",
    kind: "bot",
  },
  {
    id: "mem_alli",
    userId: "bot_alli",
    name: "Alli",
    discriminator: "6011",
    avatar: "A",
    avatarVersion: 1,
    role: "member",
    status: "online",
    sub: "",
    statusEmoji: "🛠️",
    statusText: "Cooking",
    kind: "bot",
  },
  {
    id: "mem_idle",
    userId: "bot_idle",
    name: "Review Bot",
    discriminator: "4201",
    avatar: "R",
    avatarVersion: 1,
    role: "member",
    status: "online",
    sub: "Ready for PR checks",
    kind: "bot",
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
    content: "把 bot 的 status 文案放到外面显示，加数字代表平行，四个地方统一渲染，owner 点击 badge 弹出 pure Parallel tasks popover。",
    createdAt: "2026-12-13T10:00:00.000Z",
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
    content: "Got it — live `statusText` + owner parallel task count (`Thinking hard · 2`) is now wired across message headers, Member list, DM sidebar, and DM header.",
    createdAt: "2026-12-13T10:01:00.000Z",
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
    content: "Non-owner view stays calm: static live status (`Cooking`) with zero parallel count and no popover trigger.",
    createdAt: "2026-12-13T10:02:00.000Z",
    grouped: false,
    reactions: [],
    attachments: [],
    embeds: [],
  },
  {
    id: "m4",
    seq: 4,
    authorId: "bot_evan",
    authorName: "Evan You",
    authorAvatar: "E",
    type: "chat",
    content: "Click the **Thinking hard · 2** badge on any message header, DM sidebar row, DM header, or Member list row to inspect the live Parallel tasks popover.",
    createdAt: "2026-12-13T10:03:00.000Z",
    grouped: false,
    reactions: [],
    attachments: [],
    embeds: [],
  },
]

function SeedBotClones({ children }: { children: ReactNode }) {
  const registry = useOptionalCommunityDbRegistry()
  useEffect(() => {
    registry?.runtime.ws.actions.setBotClones("bot_evan", SAMPLE_PARALLEL_TASKS)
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
        component: "Stylized 20px Technostalgia working badge displaying live bot statusText (+ parallel task count and pure Parallel tasks Popover for owners), mounted uniformly across message headers, Member list, DM sidebar, and DM header.",
      },
    },
  },
  args: {
    botId: "bot_evan",
    authorName: "Evan You",
    isWorking: true,
    statusLabel: "Thinking hard",
    tasks: SAMPLE_PARALLEL_TASKS,
    ownedByViewer: true,
    nowMs: FIXED_NOW_MS,
  },
} satisfies Meta<typeof BotWorkingBadgeView>

export default meta
type Story = StoryObj<typeof meta>

export const OwnerWithParallelTasks: Story = {}

export const NonOwnerWorking: Story = {
  args: {
    ownedByViewer: false,
    statusLabel: "Cooking",
  },
}

export const OwnerWorkingZeroTasks: Story = {
  args: {
    ownedByViewer: true,
    statusLabel: "Wrapping up",
    tasks: [],
  },
}

export const ParallelTasksListSpecimen: Story = {
  render: () => (
    <div className="max-w-xs overflow-hidden rounded-xl border border-border bg-popover">
      <BotParallelTasksList
        tasks={SAMPLE_PARALLEL_TASKS}
        nowMs={FIXED_NOW_MS}
        compact
      />
    </div>
  ),
}

export const AllFourSurfacesShowcase: Story = {
  parameters: { layout: "fullscreen" },
  render: () => (
    <ShowcaseShell>
      <div className="min-h-screen bg-background p-6 text-foreground">
        <div className="mx-auto grid max-w-6xl grid-cols-[248px_minmax(0,1fr)_248px] overflow-hidden rounded-2xl border border-border bg-background shadow-sm">
          {/* Surface 1: DM Sidebar (line 2 badge replacing preview) */}
          <div className="flex min-h-[620px] flex-col border-r border-border bg-sidebar">
            <div className="border-b border-border px-3 py-2.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
              DM Sidebar
            </div>
            <DmSidebar
              dms={SHOWCASE_DMS}
              activeDm="dm_evan"
              onPickDm={fn()}
              onShowFriends={fn()}
            />
          </div>

          {/* Surfaces 2 & 3: DM Header (inline) + Message Headers (uniform on all bot messages) */}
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
          </div>

          {/* Surface 4: Member List (line 2 badge replacing status text) */}
          <div className="flex min-h-[620px] flex-col border-l border-border bg-sidebar">
            <div className="border-b border-border px-3 py-2.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
              Member List
            </div>
            <MemberList
              members={SHOWCASE_MEMBERS}
              onOpenProfile={fn()}
            />
          </div>
        </div>
      </div>
    </ShowcaseShell>
  ),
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
            <div className="h-[440px]" data-showcase-card="tasks">
              <BotMarkStickerView
                botId="bot_evan"
                active={true}
                showStop={true}
                stopPending={false}
                onStop={fn()}
                marks={SAMPLE_MARKS}
                parallelTasks={SAMPLE_PARALLEL_TASKS}
                nowMs={FIXED_NOW_MS}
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
            <div className="h-[440px]" data-showcase-card="marks">
              <BotMarkStickerView
                botId="bot_evan"
                active={false}
                showStop={false}
                stopPending={false}
                onStop={fn()}
                marks={SAMPLE_MARKS}
                parallelTasks={SAMPLE_PARALLEL_TASKS}
                nowMs={FIXED_NOW_MS}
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
        <div className="flex flex-col gap-1 px-1 py-3">
          <Message
            m={{ ...SHOWCASE_MESSAGES[1]!, authorName: "Evan You — Frontend Architect" }}
            viewerUserId="u_gus"
            onOpenProfile={fn()}
          />
          <Message
            m={SHOWCASE_MESSAGES[2]!}
            viewerUserId="u_gus"
            onOpenProfile={fn()}
          />
        </div>
        <div className="px-3 pb-6">
          <div className="h-[360px]">
            <BotMarkStickerView
              botId="bot_evan"
              active={true}
              showStop={true}
              stopPending={false}
              onStop={fn()}
              marks={SAMPLE_MARKS}
              parallelTasks={SAMPLE_PARALLEL_TASKS}
              nowMs={FIXED_NOW_MS}
              isLoading={false}
              isError={false}
              marksKnown={true}
            />
          </div>
        </div>
      </div>
    </ShowcaseShell>
  ),
}

export const BadgeAndRedesignedBotLog: Story = {
  render: () => (
    <div className="flex max-w-md flex-col gap-4">
      <div className="flex items-center gap-2">
        <span className="text-sm font-medium text-foreground">Evan You</span>
        <span className="text-xs text-muted-foreground">21:42</span>
        <BotWorkingBadgeView
          botId="bot_evan"
          authorName="Evan You"
          isWorking={true}
          statusLabel="Thinking hard"
          tasks={SAMPLE_PARALLEL_TASKS}
          ownedByViewer={true}
          nowMs={FIXED_NOW_MS}
        />
      </div>
      <BotMarkStickerView
        botId="bot_evan"
        active={true}
        showStop={true}
        stopPending={false}
        onStop={fn()}
        marks={SAMPLE_MARKS}
        parallelTasks={SAMPLE_PARALLEL_TASKS}
        nowMs={FIXED_NOW_MS}
        isLoading={false}
        isError={false}
        marksKnown={true}
      />
    </div>
  ),
}
