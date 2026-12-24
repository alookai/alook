import { useEffect, type ReactNode } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { http } from "msw"
import { expect, fn, waitFor } from "storybook/test"
import { COMMUNITY_RESOURCE_CONTRACT_VERSION } from "@alook/shared"
import { communityJson } from "../../preview/community-response"
import { previewNetworkHandlers } from "../../preview/network"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { CommunityPreviewNavigation } from "../../../web/src/components/community/shell/community-preview-navigation"
import { useOptionalCommunityDbRegistry } from "../../../web/src/lib/community-db/projections"
import { CommunityPreviewProfileOwner } from "../../../web/src/stores/community/profile-preview"
import { DmSidebar } from "../../../web/src/components/community/channels/dm/dm-sidebar"
import { DmFollowingBotsProvider } from "../../../web/src/components/community/channels/channel-following-bots"
import { InboxDockTrigger } from "../../../web/src/components/community/shell/inbox/inbox-dock-trigger"
import { UserBar } from "../../../web/src/components/community/shell/user-bar/user-bar"
import { tid } from "../../../web/src/lib/community/testids"
import type { CommunityProfile, DM } from "../../../web/src/lib/community/models/people"

const NOW_MS = Date.now()
const minsAgo = (mins: number) => new Date(NOW_MS - mins * 60_000).toISOString()

const MAIA_TASKS = [
  {
    id: "c_maia000000000001",
    purpose: "Verify label-only working badge when narrowed",
    status: "working" as const,
    createdAt: minsAgo(5),
    workingSince: minsAgo(3),
    model: null,
  },
]

const CECILIA_TASKS = [
  {
    id: "c_cecilia000000001",
    purpose: "Polish narrow DM sidebar progressive hiding and subtitle hierarchy",
    status: "working" as const,
    createdAt: minsAgo(6),
    workingSince: minsAgo(4),
    model: null,
  },
  {
    id: "c_cecilia000000002",
    purpose: "Verify WS-DO owner-only clone isolation",
    status: "working" as const,
    createdAt: minsAgo(4),
    workingSince: minsAgo(2),
    model: null,
  },
  {
    id: "c_cecilia000000003",
    purpose: "Audit descender legibility and dark-mode contrast",
    status: "working" as const,
    createdAt: minsAgo(2),
    workingSince: minsAgo(1),
    model: null,
  },
]

const NARROW_PROFILES: ReadonlyMap<string, CommunityProfile> = new Map([
  ["u_gus", {
    id: "u_gus",
    name: "Gus",
    discriminator: "1813",
    avatar: null,
    avatarVersion: 1,
    kind: "human",
    presence: "online",
  }],
  ["bot_maia", {
    id: "bot_maia",
    name: "Maia",
    discriminator: "3104",
    avatar: null,
    avatarVersion: 1,
    kind: "bot",
    ownerUserId: "u_gus",
    ownedByViewer: true,
    botRuntime: "claude",
    presence: "online",
    statusEmoji: "🚀",
    statusText: "Building",
  }],
  ["bot_cecilia", {
    id: "bot_cecilia",
    name: "Cecilia",
    discriminator: "7971",
    avatar: null,
    avatarVersion: 1,
    kind: "bot",
    ownerUserId: "u_gus",
    ownedByViewer: true,
    botRuntime: "claude",
    presence: "online",
    statusEmoji: "🔥",
    statusText: "Crafting",
  }],
  ["u_gener", {
    id: "u_gener",
    name: "Gener",
    discriminator: "1200",
    avatar: null,
    avatarVersion: 1,
    kind: "human",
    presence: "online",
  }],
  ["u_mira", {
    id: "u_mira",
    name: "Mira",
    discriminator: "4402",
    avatar: null,
    avatarVersion: 1,
    kind: "human",
    presence: "online",
  }],
])

const NARROW_DMS: DM[] = [
  {
    id: "dm_maia",
    userId: "bot_maia",
    peerKind: "bot",
    name: "Maia",
    discriminator: "3104",
    avatar: "M",
    avatarVersion: 1,
    status: "online",
    preview: "Running parallel build checks",
    pinnedAt: minsAgo(20),
  },
  {
    id: "dm_cecilia",
    userId: "bot_cecilia",
    peerKind: "bot",
    name: "Cecilia",
    discriminator: "7971",
    avatar: "C",
    avatarVersion: 1,
    status: "online",
    preview: "Crafting narrow sidebar polish",
    pinnedAt: minsAgo(40),
    unread: true,
  },
  {
    id: "gdm_crew",
    userId: "gdm_crew",
    kind: "group_dm",
    name: "Launch Crew",
    discriminator: "0000",
    avatar: "L",
    avatarVersion: 1,
    status: "online",
    preview: "Ready to ship sidebar cleanup",
    memberCount: 4,
    memberPreviews: [
      { id: "u_gus", name: "Gus", avatar: "G", avatarVersion: 1 },
      { id: "u_gener", name: "Gener", avatar: "G", avatarVersion: 1 },
      { id: "bot_cecilia", name: "Cecilia", avatar: "C", avatarVersion: 1 },
    ],
    pinnedAt: minsAgo(55),
    unread: true,
  },
  {
    id: "dm_gener",
    userId: "u_gener",
    peerKind: "human",
    name: "Gener",
    discriminator: "1200",
    avatar: "G",
    avatarVersion: 1,
    status: "online",
    preview: "Shipping typography & layout copy",
    pinnedAt: minsAgo(80),
  },
  {
    id: "dm_mira",
    userId: "u_mira",
    peerKind: "human",
    name: "Mira",
    discriminator: "4402",
    avatar: "M",
    avatarVersion: 1,
    status: "online",
    preview: "",
    unread: true,
  },
]

const NARROW_FOLLOWING_BOTS = {
  dm_cecilia: [
    { id: "bot_cecilia", name: "Cecilia", discriminator: "7971", avatar: null, running: true, lastActivityAt: minsAgo(1) },
  ],
  gdm_crew: [
    { id: "bot_cecilia", name: "Cecilia", discriminator: "7971", avatar: null, running: true, lastActivityAt: minsAgo(1) },
    { id: "bot_maia", name: "Maia", discriminator: "3104", avatar: null, running: true, lastActivityAt: minsAgo(2) },
  ],
}

function SeedNarrowClones({ children }: { children: ReactNode }) {
  const registry = useOptionalCommunityDbRegistry()
  useEffect(() => {
    registry?.runtime.ws.actions.applyBotRuntimeSnapshot([
      { botId: "bot_maia", machineId: "m_story", online: true, state: "working", clones: MAIA_TASKS },
      { botId: "bot_cecilia", machineId: "m_story", online: true, state: "working", clones: CECILIA_TASKS },
    ])
  }, [registry])
  return <>{children}</>
}

function DmSidebarNarrowCleanupPanel() {
  const widths = [
    { key: "wide", label: "Wide (260px)", width: 260 },
    { key: "medium", label: "Medium (200px) — count & Pin hide first", width: 200 },
    { key: "narrow", label: "Narrow (168px) — Working hides, Unread stays", width: 168 },
  ] as const
  return (
    <Fixtures accountId="u_gus">
      <CommunityPreviewProfileOwner profiles={NARROW_PROFILES}>
        <CommunityPreviewNavigation value={true}>
          <SeedNarrowClones>
            <DmFollowingBotsProvider enabled={false} previewChannels={NARROW_FOLLOWING_BOTS}>
              <div className="min-h-screen bg-background p-6 text-foreground">
                <div className="flex flex-wrap items-start gap-6">
                  {widths.map((w) => (
                    <div key={w.key} data-narrow-tier={w.key} className="flex flex-col gap-2">
                      <div className="font-mono text-xs text-muted-foreground">{w.label}</div>
                      <div
                        data-narrow-sidebar={w.key}
                        style={{ width: w.width }}
                        className="flex h-124 flex-col overflow-hidden rounded-xl border border-border bg-sidebar"
                      >
                        <DmSidebar
                          dms={NARROW_DMS}
                          activeDm={null}
                          onPickDm={fn()}
                          onCreateGroupDm={fn()}
                          onTogglePinDm={fn()}
                          onShowFriends={fn()}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </DmFollowingBotsProvider>
          </SeedNarrowClones>
        </CommunityPreviewNavigation>
      </CommunityPreviewProfileOwner>
    </Fixtures>
  )
}

function UserBarMotionHarness({ unreadCount }: { unreadCount: number }) {
  return (
    <div className="min-h-screen bg-background p-6 text-foreground">
      <div data-userbar-host="true" style={{ width: 260 }}>
        <UserBar
          breakpoint="desktop"
          user={{ id: "u_gus", name: "Gus", avatar: "G", presence: "online" }}
          hasUnread={unreadCount > 0}
          inboxBar={(
            <InboxDockTrigger
              breakpoint="desktop"
              hasUnread={unreadCount > 0}
              unreadCount={unreadCount}
              todoCount={0}
              onOpenChange={fn()}
            />
          )}
          onOpenProfile={fn()}
          onEditProfile={fn()}
        />
      </div>
    </div>
  )
}

async function assertInboxDockBadgeAndLabelMotion(canvasElement: HTMLElement, dark: boolean) {
  await document.fonts.ready
  if (dark) {
    await expect(document.documentElement.classList.contains("dark")).toBe(true)
    await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
  }
  const trigger = await waitFor(() => {
    const el = canvasElement.querySelector<HTMLElement>(`[data-testid="${tid.inboxTrigger}"]`)
    if (!el) throw new Error("Waiting for InboxDockTrigger")
    return el
  })
  const surface = trigger.querySelector<HTMLElement>('[data-slot="inbox-action-surface"]')!
  const iconSvg = trigger.querySelector<SVGSVGElement>('[data-slot="inbox-action-icon"] svg')!
  const label = trigger.querySelector<HTMLElement>('[data-slot="inbox-action-label"]')!
  const labelInner = label.firstElementChild as HTMLElement
  const circle = trigger.querySelector<HTMLElement>('[data-slot="inbox-unread-circle"]')!

  await waitFor(async () => {
    const anims = trigger.getAnimations({ subtree: true })
    await expect(anims.every((anim) => anim.playState !== "running")).toBe(true)
  })

  const surfaceRect = surface.getBoundingClientRect()
  const iconRect = iconSvg.getBoundingClientRect()
  const circleRect = circle.getBoundingClientRect()
  const surfaceCenterY = surfaceRect.top + surfaceRect.height / 2
  const iconCenterY = iconRect.top + iconRect.height / 2
  const circleCenterY = circleRect.top + circleRect.height / 2
  await expect(Math.abs(iconCenterY - surfaceCenterY)).toBeLessThanOrEqual(0.5)
  await expect(Math.abs(circleCenterY - surfaceCenterY)).toBeLessThanOrEqual(0.5)
  await expect(circle.scrollHeight).toBeLessThanOrEqual(circle.clientHeight)
  await expect(labelInner.scrollHeight).toBeLessThanOrEqual(labelInner.clientHeight)

  const badgeChild = circle.firstElementChild as HTMLElement
  await expect(getComputedStyle(badgeChild).transform).toBe("none")
  const textPart = circle.querySelector<HTMLElement>('[data-ticker-part="active"], [data-slot="inbox-unread-overflow-count"]')
  if (textPart) {
    await expect(getComputedStyle(textPart).lineHeight).toBe("normal")
    const partRect = textPart.getBoundingClientRect()
    await expect(Math.abs((partRect.top + partRect.height / 2) - circleCenterY)).toBeLessThanOrEqual(0.5)
  }

  const host = canvasElement.querySelector<HTMLElement>('[data-userbar-host="true"]')!
  if (window.matchMedia("(min-width: 640px)").matches) {
    try {
      host.style.width = "260px"
      void host.offsetWidth
      for (const anim of trigger.getAnimations({ subtree: true })) anim.finish()
      const wideSurfaceW = surface.getBoundingClientRect().width
      await expect(label.getBoundingClientRect().width).toBeGreaterThan(20)

      host.style.width = "210px"
      void host.offsetWidth
      const anims = trigger.getAnimations({ subtree: true }) as CSSTransition[]
      const labelProps = anims
        .filter((anim) => (anim.effect as KeyframeEffect | null)?.target === label)
        .map((anim) => anim.transitionProperty)
      await expect(labelProps).toContain("grid-template-columns")
      await expect(labelProps).toContain("margin-left")
      await expect(labelProps).toContain("opacity")

      for (const anim of anims) anim.finish()
      await expect(label.getBoundingClientRect().width).toBeCloseTo(0, 1)
      await expect(Number(getComputedStyle(label).opacity)).toBe(0)
      await expect(surface.getBoundingClientRect().width).toBeLessThan(wideSurfaceW - 20)
    } finally {
      host.style.width = "260px"
      void host.offsetWidth
      for (const anim of trigger.getAnimations({ subtree: true })) anim.finish()
    }
  }
}

async function assertDmSidebarNarrowCleanup(canvasElement: HTMLElement, dark: boolean) {
  await document.fonts.ready
  if (dark) {
    await expect(document.documentElement.classList.contains("dark")).toBe(true)
    await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
  }
  await waitFor(() => {
    const toggle = canvasElement.querySelector('[data-narrow-sidebar="wide"] [data-testid="community-dm-bot-tasks-toggle-bot_cecilia"]')
    if (!toggle) throw new Error("Waiting for seeded bot clones")
  })

  const isVisible = (el: Element | null) => {
    if (!el) return false
    const cs = getComputedStyle(el)
    const rect = el.getBoundingClientRect()
    return cs.display !== "none" && cs.visibility !== "hidden" && rect.width > 0 && rect.height > 0
  }

  for (const tier of ["wide", "medium", "narrow"] as const) {
    const box = canvasElement.querySelector<HTMLElement>(`[data-narrow-sidebar="${tier}"]`)!
    const maiaRow = box.querySelector<HTMLElement>(`[data-testid="${tid.dmRow("dm_maia")}"]`)!
    const ceciliaRow = box.querySelector<HTMLElement>(`[data-testid="${tid.dmRow("dm_cecilia")}"]`)!
    const crewRow = box.querySelector<HTMLElement>(`[data-testid="${tid.dmRow("gdm_crew")}"]`)!
    const generRow = box.querySelector<HTMLElement>(`[data-testid="${tid.dmRow("dm_gener")}"]`)!

    const baseHeight = generRow.getBoundingClientRect().height
    await expect(Math.abs(baseHeight - 48.5)).toBeLessThanOrEqual(0.5)
    for (const row of [maiaRow, ceciliaRow, crewRow, generRow]) {
      await expect(Math.abs(row.getBoundingClientRect().height - baseHeight)).toBeLessThanOrEqual(0.5)
      await expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth)
    }

    await expect(/\b4\b/.test(crewRow.textContent ?? "")).toBe(false)
    await expect(crewRow.querySelector('[data-slot="badge"]')).toBeNull()

    for (const row of [maiaRow, ceciliaRow, generRow]) {
      const nameEl = row.querySelector<HTMLElement>("span.truncate")!
      const subEl = row.querySelector<HTMLElement>('[data-slot="bot-working-badge-label"]')
        ?? row.querySelector<HTMLElement>('[data-slot="dm-sidebar-subtitle"]')!
      await expect(parseFloat(getComputedStyle(subEl).fontSize)).toBe(11)
      await expect(parseFloat(getComputedStyle(subEl).fontSize)).toBeLessThan(parseFloat(getComputedStyle(nameEl).fontSize))
      await expect(subEl.scrollHeight).toBeLessThanOrEqual(subEl.clientHeight)
    }

    const ceciliaToggle = ceciliaRow.parentElement!.querySelector<HTMLElement>('[data-slot="dm-bot-tasks-toggle"]')!
    const ceciliaRowRect = ceciliaRow.getBoundingClientRect()
    const toggleRect = ceciliaToggle.getBoundingClientRect()
    await expect(toggleRect.width).toBeLessThanOrEqual(18.5)
    await expect(Math.abs((ceciliaRowRect.right - toggleRect.right) - 6)).toBeLessThanOrEqual(0.5)
    await expect(generRow.querySelector('[data-slot="dm-sidebar-tasks-toggle-spacer"]')).toBeNull()

    const maiaCount = maiaRow.querySelector('[data-slot="bot-working-badge-count"]')
    const ceciliaCount = ceciliaRow.querySelector('[data-slot="bot-working-badge-count"]')
    const ceciliaPin = ceciliaRow.querySelector('[data-slot="dm-sidebar-pinned-indicator"]')
    const ceciliaWorking = ceciliaRow.querySelector('[data-slot="channel-row-following-bots"]')
    const ceciliaUnread = ceciliaRow.querySelector('[data-slot="dm-sidebar-unread-indicator"]')
    const crewAvatars = crewRow.querySelector('[data-slot="following-bots-avatars-group"]')
    const crewWorking = crewRow.querySelector('[data-slot="channel-row-following-bots"]')
    const crewUnread = crewRow.querySelector('[data-slot="dm-sidebar-unread-indicator"]')

    if (tier === "wide") {
      await expect(isVisible(maiaCount)).toBe(true)
      await expect(isVisible(ceciliaCount)).toBe(true)
      await expect(isVisible(ceciliaPin)).toBe(true)
      await expect(isVisible(ceciliaWorking)).toBe(true)
      await expect(isVisible(ceciliaUnread)).toBe(true)
      await expect(isVisible(crewAvatars)).toBe(true)
      await expect(isVisible(crewWorking)).toBe(true)
      await expect(isVisible(crewUnread)).toBe(true)
    } else if (tier === "medium") {
      await expect(isVisible(maiaCount)).toBe(false)
      await expect(isVisible(ceciliaCount)).toBe(false)
      await expect(isVisible(ceciliaPin)).toBe(false)
      await expect(isVisible(crewAvatars)).toBe(false)
      await expect(isVisible(ceciliaWorking)).toBe(true)
      await expect(isVisible(ceciliaUnread)).toBe(true)
      await expect(isVisible(crewWorking)).toBe(true)
      await expect(isVisible(crewUnread)).toBe(true)
    } else {
      await expect(isVisible(maiaCount)).toBe(false)
      await expect(isVisible(ceciliaCount)).toBe(false)
      await expect(isVisible(ceciliaPin)).toBe(false)
      await expect(isVisible(ceciliaWorking)).toBe(false)
      await expect(isVisible(crewWorking)).toBe(false)
      await expect(isVisible(ceciliaUnread)).toBe(true)
      await expect(isVisible(crewUnread)).toBe(true)
      const maiaName = maiaRow.querySelector<HTMLElement>("span.truncate")!
      const ceciliaName = ceciliaRow.querySelector<HTMLElement>("span.truncate")!
      await expect(maiaName.scrollWidth).toBeLessThanOrEqual(maiaName.clientWidth + 0.5)
      await expect(ceciliaName.scrollWidth).toBeLessThanOrEqual(ceciliaName.clientWidth + 0.5)
    }
  }
}

const NARROW_DM_IDS = new Set(NARROW_DMS.map((dm) => dm.id))

const NARROW_MSW_HANDLERS = [
  http.get("*/api/community/channels/:channelId/threads", ({ params }) => {
    const channelId = String(params.channelId ?? "")
    if (!NARROW_DM_IDS.has(channelId)) return
    return communityJson({
      contractVersion: COMMUNITY_RESOURCE_CONTRACT_VERSION,
      channelId,
      channel: {
        id: channelId,
        type: "dm",
        serverId: null,
        categoryId: null,
        name: null,
        topic: "",
        parentChannelId: null,
        parentMessageId: null,
        creatorId: null,
        position: 0,
        archived: false,
        createdAt: minsAgo(120),
        lastMessageAt: minsAgo(5),
        messageCount: 1,
      },
      threads: [],
      included: { messages: [], profiles: [], members: [], tags: [], participantCounts: [] },
      page: { nextCursor: null, hasMore: false },
    })
  }),
  ...previewNetworkHandlers,
]

const meta = {
  title: "Web/Business/SidebarNarrowPolish",
  component: DmSidebarNarrowCleanupPanel,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    msw: { handlers: NARROW_MSW_HANDLERS },
  },
} satisfies Meta<typeof DmSidebarNarrowCleanupPanel>

export default meta
type Story = StoryObj<typeof meta>

export const DmSidebarNarrowCleanupLight: Story = {
  render: () => <DmSidebarNarrowCleanupPanel />,
  play: async ({ canvasElement }) => {
    await assertDmSidebarNarrowCleanup(canvasElement, false)
  },
}

export const DmSidebarNarrowCleanupDark: Story = {
  globals: { theme: "dark" },
  render: () => <DmSidebarNarrowCleanupPanel />,
  play: async ({ canvasElement }) => {
    await assertDmSidebarNarrowCleanup(canvasElement, true)
  },
}

export const InboxDockTriggerMotionLight: Story = {
  render: () => <UserBarMotionHarness unreadCount={2} />,
  play: async ({ canvasElement }) => {
    await assertInboxDockBadgeAndLabelMotion(canvasElement, false)
  },
}

export const InboxDockTriggerMotionDark: Story = {
  globals: { theme: "dark" },
  render: () => <UserBarMotionHarness unreadCount={12} />,
  play: async ({ canvasElement }) => {
    await assertInboxDockBadgeAndLabelMotion(canvasElement, true)
  },
}

export const InboxDockTriggerBadgeStatesDark: Story = {
  globals: { theme: "dark" },
  render: () => (
    <div className="flex flex-wrap items-center gap-4 bg-background p-6 text-foreground">
      {[
        { key: "single", unreadCount: 2, partial: false },
        { key: "double", unreadCount: 12, partial: false },
        { key: "overflow", unreadCount: 128, partial: false },
        { key: "partial", unreadCount: 3, partial: true },
      ].map((item) => (
        <div key={item.key} data-badge-case={item.key} className="@container/user-bar w-64 rounded-xl border border-border/40 bg-muted p-2">
          <InboxDockTrigger
            breakpoint="desktop"
            hasUnread={true}
            unreadCount={item.unreadCount}
            unreadCountPartial={item.partial}
          />
        </div>
      ))}
    </div>
  ),
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    await expect(document.documentElement.classList.contains("dark")).toBe(true)
    await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    for (const key of ["single", "double", "overflow", "partial"]) {
      const host = canvasElement.querySelector<HTMLElement>(`[data-badge-case="${key}"]`)!
      const circle = host.querySelector<HTMLElement>('[data-slot="inbox-unread-circle"]')!
      const circleRect = circle.getBoundingClientRect()
      const circleCenterY = circleRect.top + circleRect.height / 2
      await expect(circle.scrollHeight).toBeLessThanOrEqual(circle.clientHeight)
      const child = circle.firstElementChild as HTMLElement
      await expect(getComputedStyle(child).transform).toBe("none")
      const contentEl = key === "partial"
        ? circle.querySelector<SVGSVGElement>('[data-slot="inbox-unread-ellipsis"]')!
        : circle.querySelector<HTMLElement>('[data-ticker-part="active"], [data-slot="inbox-unread-overflow-count"]')!
      await expect(contentEl).not.toBeNull()
      if (key !== "partial") {
        await expect(getComputedStyle(contentEl).lineHeight).toBe("normal")
      }
      const contentRect = contentEl.getBoundingClientRect()
      await expect(Math.abs((contentRect.top + contentRect.height / 2) - circleCenterY)).toBeLessThanOrEqual(0.5)
    }
  },
}
