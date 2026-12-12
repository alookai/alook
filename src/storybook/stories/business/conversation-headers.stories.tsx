import { useState, type ReactNode } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn } from "storybook/test"
import { Badge } from "@/components/ui/badge"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import {
  DmFollowingBotsProvider,
  FollowingBotsToggleButton,
} from "@/components/community/channels/channel-following-bots"
import { DmHeader } from "@/components/community/channels/dm/dm-header"
import { ThreadPanelActions } from "@/components/community/channels/thread-panel-actions"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { GroupDmAvatar } from "@/components/community/group-dm-avatar"
import shipmas from "@/components/brand/shipmas.module.css"
import technostalgia from "@/components/brand/technostalgia-community"

const GROUP_MEMBERS = [
  { id: "demo-maya", name: "Maya Lin", avatar: "avatar:beam:demo-maya", avatarVersion: 1 },
  { id: "demo-noah", name: "Noah Chen", avatar: "avatar:beam:demo-noah", avatarVersion: 1 },
  { id: "demo-alli", name: "Alli Bot", avatar: "avatar:beam:demo-alli", avatarVersion: 1 },
  { id: "demo-kai", name: "Kai Patel", avatar: "avatar:beam:demo-kai", avatarVersion: 1 },
]

const ULTRA_LONG_CJK_LATIN =
  "release-ops-跨区域多集群灾备自动化灰度发布协调讨论频道-2026-q4-ultra-long-title" // cjk-fixture
const ULTRA_LONG_FORUM =
  "architecture-rfc-分布式事件流一致性与前端状态机重构方案评审论坛-2026-edition" // cjk-fixture
const ULTRA_LONG_THREAD =
  "排查-safari-与移动端头部对齐及长标题截断边界-regression-audit-thread-2026" // cjk-fixture
const ULTRA_LONG_DM_NAME =
  "林清浅-Alexander-Maximilian-Vandenberg-跨平台设计系统架构师" // cjk-fixture
const ULTRA_LONG_GROUP_NAME =
  "设计系统与端到端体验评审小组-Design-Systems-Core-Review-2026" // cjk-fixture

function HeaderFrame({
  label,
  header,
  mobile = false,
  showContentRuler = false,
}: {
  label: string
  header: ReactNode
  mobile?: boolean
  showContentRuler?: boolean
}) {
  return (
    <div className="overflow-hidden rounded-xl border border-border/70 bg-background text-foreground shadow-xs">
      <div className="border-b border-border/50 bg-muted/35 px-3 py-1 text-xs font-medium text-muted-foreground">
        {label}
      </div>
      <div data-slot="community-app-surface" className="bg-background">
        {header}
        {showContentRuler && (
          <div className="border-t border-border/40 bg-background px-4 py-2 text-xs text-muted-foreground">
            <div className="flex items-center justify-between border-x border-dashed border-primary/40 px-2 py-1">
              <span>16px left content edge</span>
              <span>{mobile ? "16px right edge" : "content bounds"}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function SidebarPreview() {
  const [activeChannel, setActiveChannel] = useState("ch-read-only")
  const categories = [
    {
      id: "cat-public",
      name: "Workspace",
      private: false,
      channels: [
        { id: "ch-general", name: "general", type: "text" as const, active: false, unread: false },
        {
          id: "ch-read-only",
          name: "announcements",
          type: "text" as const,
          active: false,
          unread: false,
          postingPolicy: "admins_only" as const,
        },
        {
          id: "ch-bot-none",
          name: "human-only-chat",
          type: "text" as const,
          active: false,
          unread: true,
          botDefaultPermission: "none" as const,
        },
        {
          id: "ch-muted",
          name: "ci-firehose",
          type: "text" as const,
          active: false,
          unread: false,
          muted: true,
        },
      ],
    },
    {
      id: "cat-private",
      name: "Private Core",
      private: true,
      channels: [
        {
          id: "ch-priv-ops",
          name: "incident-war-room",
          type: "text" as const,
          active: false,
          unread: true,
        },
        {
          id: "ch-priv-ro",
          name: "board-notices",
          type: "text" as const,
          active: false,
          unread: false,
          postingPolicy: "admins_only" as const,
        },
        {
          id: "ch-priv-forum",
          name: "security-reviews",
          type: "forum" as const,
          active: false,
          unread: false,
          unarchivedPostCount: 7,
        },
      ],
    },
  ]

  return (
    <div className="overflow-hidden rounded-xl border border-border/70 bg-sidebar text-foreground shadow-xs">
      <div className="border-b border-border/50 bg-muted/35 px-3 py-1 text-xs font-medium text-muted-foreground">
        Sidebar (Lock = Private category, PencilOff = Read-only channel)
      </div>
      <div data-slot="community-shell-root" className="h-108 w-full bg-sidebar">
        <ChannelSidebarTreeOwner
          scopeKey="header-badges-sidebar"
          categories={categories}
          serverName="Alook Studio"
          activeChannel={activeChannel}
          setActiveChannel={setActiveChannel}
          isAdmin
          currentUserId="demo-viewer"
        />
      </div>
    </div>
  )
}

function ConversationHeadersMatrix({
  pack = "default",
  mobile = false,
}: {
  pack?: "default" | "technostalgia"
  mobile?: boolean
}) {
  const noop = fn()
  const mobileBackDisplay = mobile ? "always" : "viewport"
  const followingToggle = (
    <FollowingBotsToggleButton
      open={false}
      totalCount={3}
      runningCount={2}
      onToggle={noop}
    />
  )
  const dmFollowingToggle = (
    <FollowingBotsToggleButton
      open={false}
      totalCount={2}
      runningCount={1}
      showCount={false}
      onToggle={noop}
    />
  )

  return (
    <div
      data-alook="app-shell"
      className={`${pack === "technostalgia" ? technostalgia.theme : ""} ${mobile ? "w-97.5 max-w-full" : "w-full max-w-5xl"} bg-background p-4 text-foreground`}
    >
      <div className={mobile ? "flex flex-col gap-3" : "grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_17rem]"}>
        <div className="flex min-w-0 flex-col gap-3">
          <HeaderFrame
            label="1a. Text channel · Public + Following bots"
            mobile={mobile}
            showContentRuler={mobile}
            header={(
              <ChannelHeader
                channel="general"
                kind="text"
                rightPanel={null}
                onToggle={noop}
                extraActions={followingToggle}
                notifLevel="All Messages"
                onSetNotifLevel={noop}
                mobileBack={noop}
                mobileBackDisplay={mobileBackDisplay}
              />
            )}
          />

          <HeaderFrame
            label="1b. Text channel · Private (Lock) + Ultra-long CJK/Latin"
            mobile={mobile}
            header={(
              <ChannelHeader
                channel={ULTRA_LONG_CJK_LATIN}
                kind="text"
                isPrivate
                rightPanel={null}
                onToggle={noop}
                extraActions={followingToggle}
                notifLevel="Only @mentions"
                onSetNotifLevel={noop}
                mobileBack={noop}
                mobileBackDisplay={mobileBackDisplay}
              />
            )}
          />

          <HeaderFrame
            label="1c. Text channel · Read-only (PencilOff)"
            mobile={mobile}
            header={(
              <ChannelHeader
                channel="announcements"
                kind="text"
                isReadOnly
                rightPanel={null}
                onToggle={noop}
                notifLevel="All Messages"
                onSetNotifLevel={noop}
                mobileBack={noop}
                mobileBackDisplay={mobileBackDisplay}
              />
            )}
          />

          <HeaderFrame
            label="1d. Text channel · Private + Read-only (Lock wins)"
            mobile={mobile}
            header={(
              <ChannelHeader
                channel="board-notices"
                kind="text"
                isPrivate
                isReadOnly
                rightPanel={null}
                onToggle={noop}
                notifLevel="Nothing"
                onSetNotifLevel={noop}
                mobileBack={noop}
                mobileBackDisplay={mobileBackDisplay}
              />
            )}
          />

          <HeaderFrame
            label="2. Forum channel · Read-only (PencilOff) + Ultra-long CJK/Latin"
            mobile={mobile}
            header={(
              <ChannelHeader
                channel={ULTRA_LONG_FORUM}
                kind="forum"
                isReadOnly
                rightPanel={null}
                onToggle={noop}
                tools={{ threads: false, pinned: false }}
                notifLevel="All Messages"
                onSetNotifLevel={noop}
                mobileBack={noop}
                mobileBackDisplay={mobileBackDisplay}
              />
            )}
          />

          <HeaderFrame
            label="3. Thread (full-page) · Private + Read-only + Rename + Ultra-long"
            mobile={mobile}
            showContentRuler={mobile}
            header={(
              <ChannelHeader
                channel={ULTRA_LONG_THREAD}
                kind="thread"
                isPrivate
                isReadOnly
                rightPanel={null}
                onToggle={noop}
                extraActions={followingToggle}
                tools={{ threads: false }}
                notifLevel="All Messages"
                onSetNotifLevel={noop}
                mobileBack={noop}
                mobileBackDisplay="always"
                onRename={noop}
              />
            )}
          />

          <HeaderFrame
            label="4. Thread (split panel) · Read-only + Compact actions + Ultra-long"
            mobile={mobile}
            header={(
              <ChannelHeader
                channel={ULTRA_LONG_THREAD}
                kind="thread"
                isReadOnly
                compactActions
                rightPanel={null}
                onToggle={noop}
                endActions={(
                  <>
                    {followingToggle}
                    <ThreadPanelActions onFullscreen={noop} onClose={noop} />
                  </>
                )}
              />
            )}
          />

          <HeaderFrame
            label="5. 1:1 DM · Following bots + Ultra-long CJK/Latin"
            mobile={mobile}
            showContentRuler={mobile}
            header={(
              <DmHeader
                dm={{
                  id: "story-dm-long",
                  userId: "demo-maya",
                  name: ULTRA_LONG_DM_NAME,
                  discriminator: "6185",
                  avatar: "M",
                  avatarVersion: 0,
                  status: "online",
                  preview: "",
                  pinnedAt: "2026-12-11T12:00:00Z",
                }}
                onBack={noop}
                notifLevel="All Messages"
                onSetNotifLevel={noop}
                extraActions={dmFollowingToggle}
              />
            )}
          />

          <HeaderFrame
            label="6. Group DM · Member badge + Ultra-long CJK/Latin"
            mobile={mobile}
            header={(
              <ChannelHeader
                channel={ULTRA_LONG_GROUP_NAME}
                kind="text"
                leadingIcon={<GroupDmAvatar members={GROUP_MEMBERS} size={24} />}
                badge={(
                  <Badge variant="secondary" className="shrink-0 tabular-nums text-muted-foreground">
                    5 / 10
                  </Badge>
                )}
                rightPanel={null}
                onToggle={noop}
                extraActions={followingToggle}
                tools={{ threads: true, pinned: false, members: true }}
                noServerDefaultNotif
                notifLevel="All Messages"
                onSetNotifLevel={noop}
                mobileBack={noop}
                mobileBackDisplay={mobileBackDisplay}
                allowFreeformRename
                onRename={noop}
              />
            )}
          />
        </div>

        <SidebarPreview />
      </div>
    </div>
  )
}

const meta: Meta<typeof ConversationHeadersMatrix> = {
  title: "Web/Business/Conversation Headers",
  component: ConversationHeadersMatrix,
  parameters: {
    layout: "fullscreen",
  },
}

export default meta

type Story = StoryObj<typeof ConversationHeadersMatrix>

export const DesktopDefault: Story = {
  render: () => <ConversationHeadersMatrix pack="default" />,
  play: async ({ canvasElement }) => {
    await expect(canvasElement.querySelector('[data-slot="separator"]')).toBeNull()
    const actions = canvasElement.querySelectorAll('[data-slot="message-header-actions"]')
    await expect(actions.length).toBeGreaterThanOrEqual(6)
    for (const group of actions) {
      await expect(group.className).toContain("gap-0.5")
    }
    const privateBadges = canvasElement.querySelectorAll('[data-slot="channel-header-private"]')
    const readOnlyBadges = canvasElement.querySelectorAll('[data-slot="channel-header-read-only"]')
    await expect(privateBadges.length).toBeGreaterThanOrEqual(2)
    await expect(readOnlyBadges.length).toBeGreaterThanOrEqual(2)
    for (const badge of privateBadges) {
      await expect(badge.querySelector(".lucide-lock")).not.toBeNull()
    }
    for (const badge of readOnlyBadges) {
      await expect(badge.querySelector(".lucide-pencil-off")).not.toBeNull()
    }
  },
}

export const DesktopTechnostalgia: Story = {
  render: () => <ConversationHeadersMatrix pack="technostalgia" />,
}

export const MobileDefault: Story = {
  render: () => <ConversationHeadersMatrix pack="default" mobile />,
  play: async ({ canvasElement }) => {
    const visibleBackButtons = [...canvasElement.querySelectorAll<HTMLElement>('button[aria-label="Back"]')]
      .filter((btn) => btn.getBoundingClientRect().width > 0)
    await expect(visibleBackButtons.length).toBeGreaterThanOrEqual(5)
    for (const btn of visibleBackButtons) {
      const rect = btn.getBoundingClientRect()
      await expect(rect.width).toBeGreaterThanOrEqual(43.5)
      await expect(rect.height).toBeGreaterThanOrEqual(43.5)
    }
  },
}

export const MobileTechnostalgia: Story = {
  render: () => <ConversationHeadersMatrix pack="technostalgia" mobile />,
}

function isolateShipmas(root: HTMLDivElement | null) {
  if (!root) return
  const surface = root.closest("[data-storybook-product-surface]")
  const ancestors = [root.ownerDocument.body, surface].filter(
    (node): node is HTMLElement => node instanceof HTMLElement && node.classList.contains(technostalgia.theme),
  )
  for (const node of ancestors) node.classList.remove(technostalgia.theme)
  return () => {
    for (const node of ancestors) node.classList.add(technostalgia.theme)
  }
}

export const ShipmasBadges: Story = {
  parameters: { docs: { story: { inline: false } } },
  globals: { theme: "dark" },
  render: () => (
    <div ref={isolateShipmas} className={`${shipmas.theme} w-full max-w-2xl bg-background text-foreground`} data-server-theme="shipmas">
      <ChannelHeader channel="release-team" kind="text" isPrivate rightPanel={null} onToggle={fn()} notifLevel="Only @mentions" onSetNotifLevel={fn()} />
      <ChannelHeader channel="announcements" kind="forum" isReadOnly rightPanel={null} onToggle={fn()} notifLevel="Nothing" onSetNotifLevel={fn()} />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const tiles = canvasElement.querySelectorAll("[data-channel-header-icon]")
    await expect(tiles).toHaveLength(2)
    for (const tile of tiles) {
      await expect(getComputedStyle(tile).backgroundColor).toBe("rgb(246, 231, 200)")
      await expect(getComputedStyle(tile.querySelector("svg")!).color).toBe("rgb(18, 13, 9)")
    }
    for (const selector of ['[data-slot="channel-header-private"]', '[data-slot="channel-header-read-only"]', '[data-notif-indicator="mentions"]']) {
      const badge = canvasElement.querySelector(selector)!
      const glyph = badge.querySelector("svg")!
      await expect(getComputedStyle(glyph).color).toBe(getComputedStyle(badge).color)
      await expect(getComputedStyle(glyph).color).not.toBe(getComputedStyle(badge).backgroundColor)
    }
  },
}

export const ShipmasSurfaceContract: Story = {
  parameters: { docs: { story: { inline: false } } },
  globals: { theme: "dark" },
  render: () => {
    const runningBot = {
      id: "bot-shipmas",
      name: "ShipBot",
      discriminator: "4001",
      avatar: null,
      running: true,
      lastActivityAt: "2026-12-12T06:00:00Z",
    }
    return (
      <div
        ref={isolateShipmas}
        className={`${shipmas.theme} flex w-full max-w-3xl flex-col gap-4 rounded-xl bg-background p-4 text-foreground`}
        data-server-theme="shipmas"
      >
        <div className="flex flex-col gap-2">
          <div className="overflow-hidden rounded-lg border border-border bg-background">
            <ChannelHeader
              channel="private-ops"
              kind="text"
              isPrivate
              rightPanel={null}
              onToggle={fn()}
              notifLevel="All Messages"
              onSetNotifLevel={fn()}
            />
          </div>
          <div className="overflow-hidden rounded-lg border border-border bg-background">
            <ChannelHeader
              channel="announcements"
              kind="text"
              isReadOnly
              rightPanel={null}
              onToggle={fn()}
              notifLevel="All Messages"
              onSetNotifLevel={fn()}
            />
          </div>
        </div>
        <div className="flex gap-4">
        <div className="flex w-64 shrink-0 flex-col rounded-lg bg-sidebar">
          <DmFollowingBotsProvider enabled={false} previewChannels={{ "ch-ship-active": [runningBot] }}>
            <ChannelSidebarTreeOwner
              scopeKey="story:shipmas-contract-active"
              serverName="Merry Shipmas"
              categories={[
                {
                  id: "cat-pub",
                  name: "Public",
                  private: false,
                  channels: [
                    { id: "ch-ship-active", name: "general", type: "text", unread: false, active: true },
                    { id: "ch-ship-ann", name: "announcements", type: "text", unread: false, active: false, postingPolicy: "admins_only" },
                  ],
                },
              ]}
              activeChannel="ch-ship-active"
              setActiveChannel={fn()}
            />
          </DmFollowingBotsProvider>
        </div>
        <div className="flex w-64 shrink-0 flex-col rounded-lg bg-sidebar">
          <ChannelSidebarTreeOwner
            scopeKey="story:shipmas-contract-thread"
            serverName="Merry Shipmas"
            categories={[
              {
                id: "cat-pub",
                name: "Public",
                private: false,
                channels: [
                  { id: "ch-ship-forum", name: "shipped", type: "forum", unread: false, active: false },
                ],
              },
            ]}
            activeChannel="ch-ship-forum"
            setActiveChannel={fn()}
            activeThreadId="th-ship-pin"
            forumThreadsByParent={{
              "ch-ship-forum": [
                {
                  id: "th-ship-pin",
                  parentChannelId: "ch-ship-forum",
                  parentMessageId: "msg-ship-pin",
                  title: "Holiday release demo",
                  activityAt: "2026-12-12T06:00:00Z",
                  expiresAt: "2026-12-15T06:00:00Z",
                  pinnedAt: "2026-12-12T05:00:00Z",
                  unread: false,
                },
              ],
            }}
          />
        </div>
        </div>
      </div>
    )
  },
  play: async ({ canvasElement }) => {
    await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    // Header lock & read-only corner badge SVGs must retain visible light muted ink (not Shipmas dark ink).
    const privateBadgeSvg = canvasElement.querySelector<SVGSVGElement>('[data-slot="channel-header-private"] svg')!
    const readOnlyBadgeSvg = canvasElement.querySelector<SVGSVGElement>('[data-slot="channel-header-read-only"] svg')!
    await expect(getComputedStyle(privateBadgeSvg).color).not.toBe("rgb(18, 13, 9)")
    await expect(getComputedStyle(readOnlyBadgeSvg).color).not.toBe("rgb(18, 13, 9)")

    const activeRow = canvasElement.querySelector<HTMLElement>('[data-channel-tree-row="ch-ship-active"][data-active="true"]')!
    await expect(getComputedStyle(activeRow).backgroundColor).toBe("rgb(246, 231, 200)")
    await expect(getComputedStyle(activeRow).color).toBe("rgb(18, 13, 9)")

    // Running bot avatar inside active Shipmas row must NOT be forced to Shipmas dark ink color.
    const botAvatar = activeRow.querySelector<HTMLElement>('[data-slot="channel-row-following-bots"] [data-slot="avatar"]')!
    await expect(getComputedStyle(botAvatar).color).not.toBe("rgb(18, 13, 9)")

    // Active sidebar thread gets crisp dark surface + cream ink + gold border distinct from sidebar background.
    const activeThread = canvasElement.querySelector<HTMLElement>('[data-slot="forum-sidebar-thread-row"][data-active="true"]')!
    await expect(getComputedStyle(activeThread).backgroundColor).toBe("rgb(36, 28, 19)")
    await expect(getComputedStyle(activeThread).color).toBe("rgb(246, 231, 200)")
  },
}
