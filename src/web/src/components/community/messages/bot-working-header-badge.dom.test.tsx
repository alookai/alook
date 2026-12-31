import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, screen, within } from "@/test/react-dom-harness"
import { renderCommunity as renderDom } from "@/test/community-owner-harness"
import { createCommunityDbRegistry, registerCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider, useDmProjection } from "@/lib/community-db/projections"
import { writeCommunityCollectionChanges } from "@/lib/community-db/write"
import type { BotsResourceResponse } from "@/lib/community/bots/bots"
import { tid } from "@/lib/community/testids"
import { communityKeys } from "@/lib/query-keys"
import { Message } from "./message"
import { BotWorkingBadgeView } from "../social/bot-working-badge"
import { BotParallelTasksList } from "../social/bot-parallel-tasks-list"
import { BotMarkSticker } from "../social/bot-mark-sticker"
import { MemberList } from "../members/member-list"
import { DmSidebar } from "../channels/dm/dm-sidebar"
import { BotTaskSpinner } from "../channels/dm/bot-task-spinner"
import { DmHeader } from "../channels/dm/dm-header"
import { useCachedOwnedBotModelMeta, useCanonicalBotClones } from "@/hooks/community/use-bot-clones"
import type { RenderMsg } from "@/lib/community/models/message"
import type { DM, Member } from "@/lib/community/models/people"

const botMessage = (id: string, overrides: Partial<RenderMsg> = {}): RenderMsg => ({
  id,
  seq: Number(id.replace(/\D/g, "")) || 1,
  authorId: "bot_evan",
  authorName: "Evan You",
  authorAvatar: "E",
  type: "chat",
  content: `Message ${id}`,
  createdAt: "2026-12-13T10:00:00.000Z",
  grouped: false,
  reactions: [],
  attachments: [],
  embeds: [],
  ...overrides,
})

type CloneFixture = {
  id: string
  purpose: string
  status: "working" | "idle"
  createdAt: string
  workingSince?: string | null
  backend?: string | null
  model?: string | null
}

const DEFAULT_CREATED_AT = "2026-12-13T10:00:00.000Z"

function cloneFixture(
  id: string,
  purpose: string,
  overrides: Partial<Omit<CloneFixture, "id" | "purpose">> = {},
): CloneFixture {
  return { id, purpose, status: "working", createdAt: DEFAULT_CREATED_AT, ...overrides }
}

function evanDm(overrides: Partial<DM> = {}): DM {
  return {
    id: "dm_evan",
    userId: "bot_evan",
    peerKind: "bot",
    name: "Evan You",
    discriminator: "6524",
    avatar: "E",
    avatarVersion: 1,
    status: "online",
    preview: "Old preview",
    ...overrides,
  }
}

function mayaDm(overrides: Partial<DM> = {}): DM {
  return {
    id: "dm_maya",
    userId: "u_maya",
    peerKind: "human",
    name: "Maya",
    discriminator: "2048",
    avatar: "M",
    avatarVersion: 1,
    status: "online",
    preview: "Human preview",
    ...overrides,
  }
}

function createRegistryWithBot({
  viewerId = "u_owner",
  ownerId = "u_owner",
  working = true,
  statusEmoji = "🧠",
  statusText = "Thinking",
  clones = [],
}: {
  viewerId?: string
  ownerId?: string
  working?: boolean
  statusEmoji?: string | null
  statusText?: string | null
  clones?: CloneFixture[]
} = {}) {
  const queryClient = new QueryClient()
  const registry = createCommunityDbRegistry(queryClient, viewerId)
  registerCommunityDbRegistry(registry)
  writeCommunityCollectionChanges(registry, "profiles", [{
    id: "bot_evan",
    name: "Evan You",
    discriminator: "6524",
    avatar: null,
    avatarVersion: 1,
    statusEmoji: working ? statusEmoji : null,
    statusText: working ? statusText : null,
    kind: "bot",
    ownerUserId: ownerId,
    ownedByViewer: viewerId === ownerId,
    botRuntime: "agy",
    presence: "online",
  }])
  registry.runtime.ws.actions.setPresence("bot_evan", "online")
  if (working) {
    registry.runtime.ws.actions.setBotActivity("bot_evan", statusEmoji, statusText)
  }
  if (clones.length > 0) {
    registry.runtime.ws.actions.applyBotRuntimeUpdate([{ botId: "bot_evan", machineId: "m_1", online: true, state: working ? "working" : "idle", clones }])
  }
  return { queryClient, registry }
}

describe("BotWorkingBadge on live bot identity surfaces", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("never renders BotWorkingBadge on historical MessageList rows", () => {
    const { registry } = createRegistryWithBot({
      clones: [cloneFixture("c_0123456789abcdef", "Audit live surfaces")],
    })

    const renderer = renderDom(
      <CommunityDbProvider registry={registry}>
        <Message m={botMessage("m1")} viewerUserId="u_owner" onOpenProfile={vi.fn()} />
        <Message m={botMessage("m2")} viewerUserId="u_owner" onOpenProfile={vi.fn()} />
      </CommunityDbProvider>,
    )

    expect(renderer.container.querySelector('[data-slot="bot-working-badge"]')).toBeNull()
  })

  it("renders on DmHeader with live statusText, opens a Parallel tasks Popover (omitting redundant Running label while keeping Idle/model/elapsed cleanly), and syncs live WS updates", () => {
    const { registry } = createRegistryWithBot({
      clones: [
        cloneFixture("c_0123456789abcdef", "Audit Following-style Popover", {
          workingSince: "2026-12-13T10:01:00.000Z",
          model: "gpt-5.4",
        }),
        cloneFixture("c_fedcba9876543210", "Idle background clone", {
          status: "idle",
          createdAt: "2026-12-13T09:50:00.000Z",
          workingSince: null,
          model: "claude-sonnet-4-6",
        }),
      ],
    })

    const renderer = renderDom(
      <CommunityDbProvider registry={registry}>
        <DmHeader dm={evanDm()} titleState="ready" />
      </CommunityDbProvider>,
    )

    const badge = renderer.getByTestId(tid.botWorkingHeaderBadge("bot_evan"))
    expect(badge.tagName).toBe("BUTTON")
    expect(badge).toHaveAttribute("data-interactive", "true")
    expect(badge.querySelector('[data-slot="bot-working-badge-led"]')).toBeNull()
    const emojiEl = badge.querySelector('[data-slot="bot-working-badge-emoji"]')
    expect(emojiEl).toHaveTextContent("🧠")
    expect(emojiEl).toHaveAttribute("aria-hidden", "true")
    expect(badge).toHaveTextContent("Thinking")
    expect(badge).toHaveTextContent("1")
    expect(badge.textContent).not.toContain("·")
    expect(badge.getAttribute("aria-label")).not.toContain("·")

    fireEvent.click(badge)
    const popover = screen.getByTestId(tid.botWorkingPopover("bot_evan"))
    expect(popover).toHaveTextContent("Parallel tasks")
    expect(popover).toHaveTextContent("Audit Following-style Popover")
    expect(popover).not.toHaveTextContent("Running")
    expect(popover).toHaveTextContent("Idle background clone")
    expect(popover).toHaveTextContent("Idle")
    // Full-width 2-line truncated descriptions without per-item card borders, unified leading spinner/dot + line-2 model icon/label, elapsed duration and start timestamp metadata
    const descriptions = popover.querySelectorAll('[data-slot="parallel-task-description"]')
    expect(descriptions).toHaveLength(2)
    expect(descriptions[0]!.className).toContain("line-clamp-2")
    expect(descriptions[0]!).toHaveAttribute("title", "Audit Following-style Popover")
    const firstRow = popover.querySelector(`[data-testid="${tid.botMarkStickerTaskRow("c_0123456789abcdef")}"]`)
    const secondRow = popover.querySelector(`[data-testid="${tid.botMarkStickerTaskRow("c_fedcba9876543210")}"]`)
    expect(firstRow?.className).not.toContain("border")
    expect(firstRow?.querySelector('[data-slot="parallel-task-spinner"]')).not.toBeNull()
    expect(firstRow?.textContent).not.toContain("Running")
    expect(secondRow?.querySelector('[data-slot="parallel-task-idle-dot"]')).not.toBeNull()
    expect(firstRow?.querySelector('[data-slot="parallel-task-model-label"]')).toHaveTextContent("gpt-5.4")
    expect(firstRow?.querySelector('[data-slot="parallel-task-model"]')).toHaveAttribute("title", "gpt-5.4")
    expect(secondRow?.querySelector('[data-slot="parallel-task-model-icon"]')).toHaveAttribute("data-provider", "claude")
    expect(secondRow?.querySelector('[data-slot="parallel-task-model-label"]')).toHaveTextContent("sonnet-4-6")
    expect(secondRow?.querySelector('[data-slot="parallel-task-model"]')).toHaveAttribute("title", "claude-sonnet-4-6")
    expect(secondRow?.querySelector('[data-slot="parallel-task-model"]')?.className).toContain("opacity-55")
    expect(popover.querySelectorAll('[data-slot="parallel-task-elapsed"]').length).toBeGreaterThanOrEqual(2)
    expect(popover.querySelectorAll('[data-slot="parallel-task-started-at"]').length).toBeGreaterThanOrEqual(2)
    // No Open logs link, no Local clones jargon
    expect(popover.textContent).not.toContain("Open logs")
    expect(popover.textContent).not.toContain("Local clones")

    // Live WS update (clones 1 -> 2, statusText Thinking -> Cooking) updates badge & open Popover immediately
    act(() => {
      registry.runtime.ws.actions.setBotActivity("bot_evan", "🛠️", "Cooking")
      registry.runtime.ws.actions.applyBotRuntimeUpdate([{
        botId: "bot_evan", machineId: "m_1", online: true, state: "working",
        clones: [
          { id: "c_0123456789abcdef", purpose: "Audit Following-style Popover", status: "working", createdAt: "2026-12-13T10:00:00.000Z" },
          { id: "c_2222222222222222", purpose: "Polish Bot log layout", status: "working", createdAt: "2026-12-13T10:02:00.000Z" },
        ],
      }])
    })
    expect(badge.querySelector('[data-slot="bot-working-badge-emoji"]')).toHaveTextContent("🛠️")
    expect(badge).toHaveTextContent("Cooking")
    expect(badge).toHaveTextContent("2")
    expect(badge.textContent).not.toContain("·")
    expect(badge.getAttribute("aria-label")).not.toContain("·")
    const updatedPopover = screen.getByTestId(tid.botWorkingPopover("bot_evan"))
    expect(updatedPopover).toHaveTextContent("Polish Bot log layout")
    expect(updatedPopover.textContent).not.toContain("Running")

    // Live WS transition to idle hides badge
    act(() => {
      registry.runtime.ws.actions.applyBotRuntimeUpdate([{ botId: "bot_evan", machineId: "m_1", online: true, state: "idle", clones: [] }])
      registry.runtime.ws.actions.setBotActivity("bot_evan", null, null)
    })
    expect(renderer.container.querySelector('[data-slot="bot-working-badge"]')).toBeNull()
  })

  it("renders a static non-clickable live status badge with zero count for non-owners on DmHeader", () => {
    const { registry } = createRegistryWithBot({
      viewerId: "u_other",
      statusEmoji: "🛠️",
      statusText: "Cooking",
      clones: [cloneFixture("c_0123456789abcdef", "Private owner task")],
    })

    const renderer = renderDom(
      <CommunityDbProvider registry={registry}>
        <DmHeader dm={evanDm({ preview: "" })} titleState="ready" />
      </CommunityDbProvider>,
    )

    const badge = renderer.getByTestId(tid.botWorkingHeaderBadge("bot_evan"))
    expect(badge.tagName).toBe("SPAN")
    expect(badge).toHaveAttribute("data-interactive", "false")
    expect(badge.querySelector('[data-slot="bot-working-badge-led"]')).toBeNull()
    expect(badge.querySelector('[data-slot="bot-working-badge-emoji"]')).toHaveTextContent("🛠️")
    expect(badge.querySelector('[data-slot="bot-working-badge-label"]')).toHaveTextContent("Cooking")
    expect(badge.textContent).toBe("🛠️Cooking")
    expect(badge.textContent).not.toContain("1")
    fireEvent.click(badge)
    expect(screen.queryByTestId(tid.botWorkingPopover("bot_evan"))).toBeNull()
  })

  it("never renders BotWorkingBadge on MemberList rows", () => {
    const { registry } = createRegistryWithBot({
      clones: [cloneFixture("c_mem0000000000001", "Member list sync task")],
    })
    const onOpenProfile = vi.fn()
    const botMember: Member = {
      id: "mem_bot",
      userId: "bot_evan",
      name: "Evan You",
      discriminator: "6524",
      avatar: "E",
      avatarVersion: 1,
      role: "member",
      status: "online",
      sub: "",
      statusEmoji: "🧠",
      statusText: "Thinking",
      kind: "bot",
    }

    const renderer = renderDom(
      <CommunityDbProvider registry={registry}>
        <MemberList
          members={[botMember]}
          onOpenProfile={onOpenProfile}
        />
      </CommunityDbProvider>,
    )

    const row = renderer.getByTestId(tid.memberRow("bot_evan"))
    expect(row.tagName).toBe("BUTTON")
    expect(row.querySelector('[data-slot="bot-working-badge"]')).toBeNull()
    expect(row.textContent).toContain("🧠 Thinking")

    fireEvent.click(row)
    expect(onOpenProfile).toHaveBeenCalledWith("Evan You", expect.anything(), undefined, "bot_evan")
  })

  it("renders static line-2 badge and collapsible parallel tasks folder on DmSidebar for owner bots only, with Show more / Show fewer above 5 tasks", () => {
    const sevenTasks = Array.from({ length: 7 }, (_, idx) =>
      cloneFixture(
        `c_dm0000000000000${idx + 1}`,
        idx < 3 ? `Active parallel task ${idx + 1}` : `Idle background task ${idx + 1}`,
        { status: idx < 3 ? "working" : "idle", workingSince: idx < 3 ? "2026-12-13T10:01:00.000Z" : null },
      ),
    )
    const { registry } = createRegistryWithBot({ clones: sevenTasks })
    writeCommunityCollectionChanges(registry, "profiles", [{
      id: "bot_other",
      name: "Alli",
      discriminator: "6011",
      avatar: null,
      avatarVersion: 1,
      statusEmoji: "🛠️",
      statusText: "Cooking",
      kind: "bot",
      ownerUserId: "u_someone_else",
      ownedByViewer: false,
      botRuntime: "claude",
      presence: "online",
    }])
    registry.runtime.ws.actions.setPresence("bot_other", "online")
    registry.runtime.ws.actions.setBotActivity("bot_other", "🛠️", "Cooking")
    registry.runtime.ws.actions.applyBotRuntimeUpdate([{
      botId: "bot_other", machineId: "m_1", online: true, state: "working",
      clones: [cloneFixture("c_private000000000", "Should never leak to non-owner")],
    }])

    const onPickDm = vi.fn()
    const ownerBotDm = evanDm({ preview: "Old preview message" })
    const otherBotDm: DM = {
      id: "dm_alli",
      userId: "bot_other",
      peerKind: "bot",
      name: "Alli",
      discriminator: "6011",
      avatar: "A",
      avatarVersion: 1,
      status: "online",
      preview: "Other preview",
    }

    const renderer = renderDom(
      <CommunityDbProvider registry={registry}>
        <DmSidebar
          dms={[ownerBotDm, otherBotDm]}
          activeDm={null}
          onPickDm={onPickDm}
          onShowFriends={vi.fn()}
        />
        <DmHeader dm={ownerBotDm} titleState="ready" />
      </CommunityDbProvider>,
    )

    // Owner bot DM row: zero nested button inside <a>, static line-2 badge shows status + count
    const dmLink = renderer.getByTestId(tid.dmRow("dm_evan"))
    expect(dmLink.tagName).toBe("A")
    expect(dmLink.textContent).not.toContain("Old preview message")
    expect(dmLink.querySelector("button")).toBeNull()

    const badges = renderer.getAllByTestId(tid.botWorkingHeaderBadge("bot_evan"))
    expect(badges).toHaveLength(2)
    expect(badges[0]!.tagName).toBe("SPAN")
    expect(badges[0]).toHaveAttribute("data-interactive", "false")
    expect(badges[0]!.querySelector('[data-slot="bot-working-badge-led"]')).toBeNull()
    expect(badges[0]!.querySelector('[data-slot="bot-working-badge-emoji"]')).toHaveTextContent("🧠")
    expect(badges[0]).toHaveTextContent("Thinking")
    expect(badges[0]).toHaveTextContent("3")
    expect(badges[0]!.textContent).not.toContain("·")
    expect(badges[0]!.getAttribute("aria-label")).not.toContain("·")
    expect(badges[1]!.tagName).toBe("BUTTON")
    expect(badges[1]).toHaveAttribute("data-interactive", "true")
    expect(badges[1]!.querySelector('[data-slot="bot-working-badge-led"]')).toBeNull()
    expect(badges[1]!.querySelector('[data-slot="bot-working-badge-emoji"]')).toHaveTextContent("🧠")
    expect(badges[1]!.textContent).not.toContain("·")
    expect(badges[1]!.getAttribute("aria-label")).not.toContain("·")

    // Non-owner bot DM row: static Cooking badge with live statusEmoji, zero count, zero chevron, zero folder
    const otherBadge = renderer.getByTestId(tid.botWorkingHeaderBadge("bot_other"))
    expect(otherBadge.tagName).toBe("SPAN")
    expect(otherBadge.querySelector('[data-slot="bot-working-badge-led"]')).toBeNull()
    expect(otherBadge.querySelector('[data-slot="bot-working-badge-emoji"]')).toHaveTextContent("🛠️")
    expect(otherBadge.textContent).toBe("🛠️Cooking")
    expect(renderer.queryByTestId(tid.dmBotTasksToggle("bot_other"))).toBeNull()
    expect(renderer.queryByTestId(tid.dmBotTasksFolder("bot_other"))).toBeNull()

    // Owner bot chevron starts collapsed; clicking expands folder without navigating
    const toggle = renderer.getByTestId(tid.dmBotTasksToggle("bot_evan"))
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(renderer.queryByTestId(tid.dmBotTasksFolder("bot_evan"))).toBeNull()

    fireEvent.click(toggle)
    expect(onPickDm).not.toHaveBeenCalled()
    expect(toggle).toHaveAttribute("aria-expanded", "true")

    const folder = renderer.getByTestId(tid.dmBotTasksFolder("bot_evan"))
    const initialRows = folder.querySelectorAll('[data-slot="dm-bot-tasks-row"]')
    expect(initialRows).toHaveLength(5)
    expect(initialRows[0]).toHaveAttribute("data-task-status", "working")
    expect(initialRows[0]!.querySelector('[data-slot="dm-bot-task-spinner"]')).not.toBeNull()
    expect(initialRows[0]!.textContent).not.toContain("Running")
    expect(initialRows[3]).toHaveAttribute("data-task-status", "idle")
    expect(initialRows[3]!.querySelector('[data-slot="dm-bot-task-idle-dot"]')).not.toBeNull()

    // Show more expands from 5 -> 7; Show fewer collapses back to 5
    const showMore = renderer.getByTestId(tid.dmBotTasksShowMore("bot_evan"))
    expect(showMore).toHaveTextContent("Show more")
    fireEvent.click(showMore)
    expect(folder.querySelectorAll('[data-slot="dm-bot-tasks-row"]')).toHaveLength(7)
    expect(showMore).toHaveTextContent("Show fewer")
    fireEvent.click(showMore)
    expect(folder.querySelectorAll('[data-slot="dm-bot-tasks-row"]')).toHaveLength(5)

    // Clicking chevron again collapses folder cleanly
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(renderer.queryByTestId(tid.dmBotTasksFolder("bot_evan"))).toBeNull()

    // DM header badge still opens Parallel tasks popover
    fireEvent.click(badges[1]!)
    expect(screen.getByTestId(tid.botWorkingPopover("bot_evan"))).toHaveTextContent("Active parallel task 1")
  })

  it("hides when idle, falls back to Working when statusLabel is empty, and keeps descender-safe leading-normal", () => {
    const idleRenderer = renderDom(
      <BotWorkingBadgeView
        botId="bot_evan"
        authorName="Evan You"
        isWorking={false}
        tasks={[]}
        ownedByViewer={true}
      />,
    )
    expect(idleRenderer.container).toBeEmptyDOMElement()

    const fallbackRenderer = renderDom(
      <BotWorkingBadgeView
        botId="bot_evan"
        authorName="Evan You"
        isWorking={true}
        statusEmoji="   "
        statusLabel="   "
        tasks={[]}
        ownedByViewer={true}
      />,
    )
    const badge = fallbackRenderer.getByTestId(tid.botWorkingHeaderBadge("bot_evan"))
    expect(badge.tagName).toBe("SPAN")
    expect(badge.querySelector('[data-slot="bot-working-badge-led"]')).toBeNull()
    expect(badge.querySelector('[data-slot="bot-working-badge-emoji"]')).toBeNull()
    expect(badge.textContent).toBe("Working")
    expect(badge).toHaveClass("leading-normal")
    expect(badge).not.toHaveClass("leading-none")
    const label = badge.querySelector('[data-slot="bot-working-badge-label"]')!
    expect(label).toHaveClass("leading-normal")

    const compactRenderer = renderDom(
      <BotWorkingBadgeView
        botId="bot_evan"
        authorName="Evan You"
        isWorking={true}
        statusEmoji="🚀"
        statusLabel="Building"
        tasks={[{
          id: "c_compact00000001",
          purpose: "Compact sidebar status check",
          status: "working",
          createdAt: "2026-12-13T10:00:00.000Z",
        }]}
        ownedByViewer={true}
        interactive={false}
        compact={true}
      />,
    )
    const compactBadge = compactRenderer.container.querySelector<HTMLElement>(`[data-testid="${tid.botWorkingHeaderBadge("bot_evan")}"]`)!
    expect(compactBadge).toHaveClass("leading-3.75", "text-muted-foreground/70")
    const compactCount = compactBadge.querySelector('[data-slot="bot-working-badge-count"]')
    expect(compactCount).not.toBeNull()
    expect(compactCount).toHaveTextContent("1")
    expect(compactCount).toHaveClass("leading-3.75", "text-muted-foreground/75")
  })

  it("renders label-only when statusEmoji is absent across DmSidebar and DmHeader and updates when WS clears statusEmoji", () => {
    const { registry } = createRegistryWithBot({
      working: false,
      statusEmoji: null,
      statusText: null,
      clones: [cloneFixture("c_noemoji000000001", "Background verification task")],
    })
    const botDm = evanDm({ peerKind: "bot", preview: "Idle preview" })

    const renderer = renderDom(
      <CommunityDbProvider registry={registry}>
        <DmSidebar
          dms={[botDm]}
          activeDm={null}
          onPickDm={vi.fn()}
          onShowFriends={vi.fn()}
        />
        <DmHeader dm={botDm} titleState="ready" />
      </CommunityDbProvider>,
    )

    const badges = renderer.getAllByTestId(tid.botWorkingHeaderBadge("bot_evan"))
    expect(badges).toHaveLength(2)
    for (const badge of badges) {
      expect(badge.querySelector('[data-slot="bot-working-badge-led"]')).toBeNull()
      expect(badge.querySelector('[data-slot="bot-working-badge-emoji"]')).toBeNull()
      expect(badge.querySelector('[data-slot="bot-working-badge-label"]')).toHaveTextContent("Working")
      expect(badge).toHaveTextContent("1")
    }

    // Live WS adds emoji then clears emoji while parallel task remains active
    act(() => {
      registry.runtime.ws.actions.setBotActivity("bot_evan", "🚀", "Building")
    })
    for (const badge of renderer.getAllByTestId(tid.botWorkingHeaderBadge("bot_evan"))) {
      expect(badge.querySelector('[data-slot="bot-working-badge-emoji"]')).toHaveTextContent("🚀")
      expect(badge.querySelector('[data-slot="bot-working-badge-label"]')).toHaveTextContent("Building")
    }

    act(() => {
      registry.runtime.ws.actions.setBotActivity("bot_evan", null, null)
    })
    for (const badge of renderer.getAllByTestId(tid.botWorkingHeaderBadge("bot_evan"))) {
      expect(badge.querySelector('[data-slot="bot-working-badge-emoji"]')).toBeNull()
      expect(badge.querySelector('[data-slot="bot-working-badge-led"]')).toBeNull()
      expect(badge.querySelector('[data-slot="bot-working-badge-label"]')).toHaveTextContent("Working")
    }
  })

  it("aligns dm-bot-tasks-toggle on the shared px-2 w-7 sm:w-6 right rail without translate positioning and coexists cleanly with pinned and unread indicators", () => {
    const { registry } = createRegistryWithBot({
      clones: [cloneFixture("c_pinned0000000001", "Coexist with pinned badge")],
    })
    const onPickDm = vi.fn()
    const pinnedBotDm = evanDm({ peerKind: "bot", pinnedAt: "2026-12-13T09:00:00.000Z", unread: true })
    const pinnedHumanDm = mayaDm({ preview: "Pinned human", pinnedAt: "2026-12-13T08:00:00.000Z" })

    const renderer = renderDom(
      <CommunityDbProvider registry={registry}>
        <DmSidebar
          dms={[pinnedBotDm, pinnedHumanDm]}
          activeDm={null}
          onPickDm={onPickDm}
          onCreateGroupDm={vi.fn()}
          onTogglePinDm={vi.fn()}
          onShowFriends={vi.fn()}
        />
      </CommunityDbProvider>,
    )

    const botRow = renderer.getByTestId(tid.dmRow("dm_evan"))
    expect(botRow).toHaveClass("px-2")
    expect(botRow).not.toHaveClass("pr-9")
    expect(botRow.querySelector("button")).toBeNull()

    const unreadSlot = botRow.querySelector<HTMLElement>('[data-slot="dm-sidebar-unread-indicator"]')
    const pinnedSlot = botRow.querySelector<HTMLElement>('[data-slot="dm-sidebar-pinned-indicator"]')
    const toggleSpacer = botRow.querySelector<HTMLElement>('[data-slot="dm-sidebar-tasks-toggle-spacer"]')
    expect(unreadSlot).not.toBeNull()
    expect(pinnedSlot).not.toBeNull()
    expect(toggleSpacer).not.toBeNull()
    expect(toggleSpacer).toHaveAttribute("aria-hidden", "true")
    expect(pinnedSlot!.nextElementSibling).toBe(toggleSpacer)

    const toggle = renderer.getByTestId(tid.dmBotTasksToggle("bot_evan"))
    expect(toggle).toHaveClass("px-0")
    expect(toggle).not.toHaveClass("-translate-y-1/2", "top-1/2")
    expect(toggle.parentElement).toHaveClass("absolute", "inset-y-0", "right-2", "sm:right-1.5", "flex", "items-center")

    // Clicking the pinned indicator inside the row activates the DM without toggling tasks
    const pinnedBadge = renderer.getByTestId(tid.dmPinnedBadge("dm_evan"))
    fireEvent.click(pinnedBadge)
    expect(onPickDm).toHaveBeenCalledExactlyOnceWith("dm_evan")
    expect(renderer.queryByTestId(tid.dmBotTasksFolder("bot_evan"))).toBeNull()

    // Clicking the tasks toggle opens and closes the folder without activating the DM
    fireEvent.click(toggle)
    expect(onPickDm).toHaveBeenCalledTimes(1)
    expect(renderer.getByTestId(tid.dmBotTasksFolder("bot_evan"))).toHaveTextContent("Coexist with pinned badge")
    fireEvent.click(toggle)
    expect(renderer.queryByTestId(tid.dmBotTasksFolder("bot_evan"))).toBeNull()
  })

  it("never subscribes to registry.runtime.ws when useCanonicalBotClones receives null", () => {
    const { registry } = createRegistryWithBot({
      clones: [cloneFixture("c_0123456789abcdef", "Initial task")],
    })
    const subscribeSpy = vi.spyOn(registry.runtime.ws, "subscribe")
    const channelsSubscribeSpy = vi.spyOn(registry.collections.channels, "subscribeChanges")
    let renderCount = 0
    function NullBotConsumer() {
      renderCount += 1
      const clones = useCanonicalBotClones(null)
      return <div data-testid="null-clones-count">{clones.length}</div>
    }

    const renderer = renderDom(
      <CommunityDbProvider registry={registry}>
        <NullBotConsumer />
      </CommunityDbProvider>,
    )

    expect(renderer.getByTestId("null-clones-count")).toHaveTextContent("0")
    expect(subscribeSpy).not.toHaveBeenCalled()
    expect(channelsSubscribeSpy).not.toHaveBeenCalled()
    expect(renderCount).toBe(1)

    act(() => {
      registry.runtime.ws.actions.applyBotRuntimeUpdate([{
        botId: "bot_evan", machineId: "m_1", online: true, state: "working",
        clones: [{ id: "c_9999999999999999", purpose: "Changed task", status: "working", createdAt: "2026-12-13T10:05:00.000Z" }],
      }])
      registry.runtime.ws.actions.setConnectionStatus("reconnecting")
    })

    expect(subscribeSpy).not.toHaveBeenCalled()
    expect(renderCount).toBe(1)
  })

  it("keeps zero ws-store and profile live-query subscriptions for human DM rows and header, and single-hook subscriptions per owned running bot row", () => {
    const { registry } = createRegistryWithBot({
      clones: [cloneFixture("c_0123456789abcdef", "Single subscription task")],
    })
    writeCommunityCollectionChanges(registry, "profiles", [{
      id: "u_human",
      name: "Maya",
      discriminator: "2048",
      avatar: null,
      avatarVersion: 1,
      statusEmoji: null,
      statusText: null,
      kind: "human",
      presence: "online",
    }])

    const botDm = evanDm({ peerKind: "bot", preview: "Bot preview" })
    const humanDm = mayaDm({ userId: "u_human" })

    const wsSubscribeSpy = vi.spyOn(registry.runtime.ws, "subscribe")
    const profileSubscribeSpy = vi.spyOn(registry.collections.profiles, "subscribeChanges")
    const channelsSubscribeSpy = vi.spyOn(registry.collections.channels, "subscribeChanges")
    const humanHeaderOnly = renderDom(
      <CommunityDbProvider registry={registry}>
        <DmHeader dm={humanDm} titleState="ready" />
      </CommunityDbProvider>,
    )
    expect(channelsSubscribeSpy.mock.calls.length).toBe(0)
    humanHeaderOnly.unmount()

    const humanOnly = renderDom(
      <CommunityDbProvider registry={registry}>
        <DmSidebar
          dms={[humanDm]}
          activeDm={null}
          onPickDm={vi.fn()}
          onShowFriends={vi.fn()}
        />
        <DmHeader dm={humanDm} titleState="ready" />
      </CommunityDbProvider>,
    )
    const humanSubscriptions = wsSubscribeSpy.mock.calls.length
    const humanProfileSubscriptions = profileSubscribeSpy.mock.calls.length
    expect(humanSubscriptions).toBe(0)
    expect(humanProfileSubscriptions).toBe(0)
    humanOnly.unmount()

    wsSubscribeSpy.mockClear()
    profileSubscribeSpy.mockClear()
    const botAndHuman = renderDom(
      <CommunityDbProvider registry={registry}>
        <DmSidebar
          dms={[botDm, humanDm]}
          activeDm={null}
          onPickDm={vi.fn()}
          onShowFriends={vi.fn()}
        />
      </CommunityDbProvider>,
    )

    // Owned running bot row attaches exactly one profile live-query subscription and two ws-store
    // subscriptions (profile presence/activity + bot clones) from DmSidebarRow's single
    // useBotWorkingBadgeState call — zero double subscription from a nested BotWorkingBadge.
    expect(profileSubscribeSpy.mock.calls.length).toBe(1)
    expect(wsSubscribeSpy.mock.calls.length).toBe(2)

    // Expanding and collapsing the owner bot folder leaves the sibling human DM row intact.
    const toggle = botAndHuman.getByTestId(tid.dmBotTasksToggle("bot_evan"))
    fireEvent.click(toggle)
    expect(botAndHuman.getByTestId(tid.dmBotTasksFolder("bot_evan"))).toHaveTextContent("Single subscription task")
    expect(botAndHuman.getByTestId(tid.dmRow("dm_maya"))).toHaveTextContent("Human preview")
    fireEvent.click(toggle)
    expect(botAndHuman.queryByTestId(tid.dmBotTasksFolder("bot_evan"))).toBeNull()
  })

  it("exposes peerKind from useDmProjection for 1:1 human and bot DMs", () => {
    const { registry } = createRegistryWithBot({
      viewerId: "u_owner",
      ownerId: "u_owner",
      working: false,
    })
    writeCommunityCollectionChanges(registry, "profiles", [{
      id: "u_human",
      name: "Maya",
      discriminator: "2048",
      avatar: null,
      avatarVersion: 1,
      statusEmoji: null,
      statusText: null,
      kind: "human",
      presence: "online",
    }])
    const baseDmChannel = {
      type: "dm" as const,
      serverId: null,
      categoryId: null,
      name: null,
      topic: "",
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      position: 0,
      archived: false,
      createdAt: "2026-12-13T10:00:00.000Z",
      messageCount: 0,
      muted: false,
      tags: [] as string[],
      pending: false,
    }
    writeCommunityCollectionChanges(registry, "channels", [
      { ...baseDmChannel, id: "dm_evan", preview: "Bot hi", lastMessageAt: "2026-12-13T10:02:00.000Z" },
      { ...baseDmChannel, id: "dm_maya", preview: "Human hi", lastMessageAt: "2026-12-13T10:01:00.000Z" },
    ])
    writeCommunityCollectionChanges(registry, "channelMemberships", [
      { id: "dm_evan:bot_evan:access", channelId: "dm_evan", userId: "bot_evan", relation: "access", source: "explicit" },
      { id: "dm_maya:u_human:access", channelId: "dm_maya", userId: "u_human", relation: "access", source: "explicit" },
    ])

    let projectedDms: DM[] | undefined
    function Probe() {
      projectedDms = useDmProjection()
      return null
    }
    renderDom(
      <CommunityDbProvider registry={registry}>
        <Probe />
      </CommunityDbProvider>,
    )

    expect(projectedDms?.find((dm) => dm.id === "dm_evan")?.peerKind).toBe("bot")
    expect(projectedDms?.find((dm) => dm.id === "dm_maya")?.peerKind).toBe("human")
  })

  it("hydrates DmSidebar, DmHeader, and BotMarkSticker task models reactively from cached communityKeys.bots() with 0 network fetches", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const { registry, queryClient } = createRegistryWithBot({
      clones: [
        cloneFixture("c_cross_model", "Cross-model working task", {
          workingSince: "2026-12-13T10:01:00.000Z",
          backend: "claude",
          model: "claude-sonnet-4-5-20250929",
        }),
        cloneFixture("c_inherited_idle", "Inherited idle task", {
          status: "idle",
          createdAt: "2026-12-13T09:50:00.000Z",
          workingSince: null,
          model: null,
        }),
      ],
    })
    const botDm = evanDm({ peerKind: "bot" })

    const renderer = renderDom(
      <QueryClientProvider client={queryClient}>
        <CommunityDbProvider registry={registry}>
          <DmSidebar
            dms={[botDm]}
            activeDm="dm_evan"
            onPickDm={vi.fn()}
            onShowFriends={vi.fn()}
          />
          <DmHeader dm={botDm} titleState="ready" />
          <BotMarkSticker
            botId="bot_evan"
            active={true}
            showStop={false}
            stopPending={false}
            onStop={vi.fn()}
          />
        </CommunityDbProvider>
      </QueryClientProvider>,
    )

    // Expand DmSidebar tasks folder before communityKeys.bots() is populated -> falls back cleanly to profile.botRuntime ("agy" -> "Antigravity CLI")
    fireEvent.click(renderer.getByTestId(tid.dmBotTasksToggle("bot_evan")))
    const inheritedRow = renderer.getByTestId(tid.dmBotTasksRow("c_inherited_idle"))
    expect(inheritedRow.querySelector('[data-slot="dm-bot-task-model-icon"]')).toHaveAttribute("data-provider", "agy")
    expect(inheritedRow.querySelector('[data-slot="dm-bot-task-model-label"]')).toHaveTextContent("Antigravity CLI")
    const crossRow = renderer.getByTestId(tid.dmBotTasksRow("c_cross_model"))
    expect(crossRow.querySelector('[data-slot="dm-bot-task-model-icon"]')).toHaveAttribute("data-provider", "claude")
    expect(crossRow.querySelector('[data-slot="dm-bot-task-model-label"]')).toHaveTextContent("sonnet-4-5")

    // Populate communityKeys.bots() cache -> DmSidebar, DmHeader popover, and BotMarkSticker all reactively show "gemini-4-neon" with 0 network calls
    act(() => {
      queryClient.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
        bots: [{
          id: "bot_evan",
          machineId: "m_1",
          runtime: "agy",
          modelName: "gemini-4-neon",
          reasoningEffort: null,
          runtimeConfigRevision: 0,
          isActive: true,
        }],
      })
    })
    expect(inheritedRow.querySelector('[data-slot="dm-bot-task-model-label"]')).toHaveTextContent("gemini-4-neon")

    // Open DM Header Parallel tasks popover -> inherits cached "gemini-4-neon"
    const headerBadge = renderer.getAllByTestId(tid.botWorkingHeaderBadge("bot_evan")).find((el) => el.tagName === "BUTTON")!
    fireEvent.click(headerBadge)
    const popover = screen.getByTestId(tid.botWorkingPopover("bot_evan"))
    expect(popover.querySelector(`[data-testid="${tid.botMarkStickerTaskRow("c_inherited_idle")}"] [data-slot="parallel-task-model-label"]`)).toHaveTextContent("gemini-4-neon")

    // BotMarkSticker Parallel tasks tab -> inherits cached "gemini-4-neon"
    const stickerRows = renderer.container.querySelectorAll(`[data-testid="${tid.botMarkStickerTaskRow("c_inherited_idle")}"] [data-slot="parallel-task-model-label"]`)
    expect(stickerRows.length).toBeGreaterThanOrEqual(1)
    expect(stickerRows[0]).toHaveTextContent("gemini-4-neon")

    // Confirm zero bots API fetches were triggered by useCachedOwnedBotModelMeta
    const botsFetches = fetchSpy.mock.calls.filter(([url]) => String(url).includes("/api/community/bots"))
    expect(botsFetches).toHaveLength(0)
    fetchSpy.mockRestore()
  })

  it("renders accessible Working spinner, omits redundant Running text, guards empty metadata rows, and formats separators across the full BotParallelTasksList matrix without model fallback", () => {
    const nowMs = Date.parse("2026-12-13T10:10:00.000Z")
    const renderer = renderDom(
      <BotParallelTasksList
        nowMs={nowMs}
        fallbackModelProvider={null}
        fallbackModelLabel={null}
        tasks={[
          cloneFixture("w_model_elapsed", "Working with model and elapsed", { workingSince: "2026-12-13T10:06:00.000Z", backend: "claude", model: "claude-sonnet-4-5" }),
          cloneFixture("w_elapsed_only", "Working without model", { createdAt: "2026-12-13T10:06:00.000Z", workingSince: "2026-12-13T10:06:00.000Z", model: null }),
          cloneFixture("w_model_only", "Working with model and no timestamp", { createdAt: "", workingSince: null, backend: "codex-cli", model: "gpt-5.4" }),
          cloneFixture("w_all_empty", "Working with no model or timestamp", { createdAt: "", workingSince: null, model: null }),
          cloneFixture("w_started_only", "Working with raw started-at label only", { createdAt: "just now", workingSince: null, model: null }),
          cloneFixture("i_model_elapsed", "Idle with model and elapsed", { status: "idle", workingSince: null, backend: "claude", model: "claude-sonnet-4-5" }),
          cloneFixture("i_elapsed_only", "Idle without model", { status: "idle", workingSince: null, model: null }),
          cloneFixture("i_label_only", "Idle with no model or timestamp", { status: "idle", createdAt: "", workingSince: null, model: null }),
        ]}
      />,
    )

    const row = (id: string) => renderer.getByTestId(tid.botMarkStickerTaskRow(id))

    // 1. Working + model + elapsed + startedAt
    const wFull = row("w_model_elapsed")
    expect(within(wFull).getByRole("img", { name: "Working" })).toHaveAttribute("data-slot", "parallel-task-spinner")
    expect(wFull.textContent).not.toContain("Running")
    expect(wFull.querySelector('[data-slot="parallel-task-meta"]')?.textContent).toBe("sonnet-4-5·4m")
    expect(wFull.querySelector('[data-slot="parallel-task-started-at"]')).not.toBeNull()

    // 2. Working + no model (genuine parallel-task-model === null) + elapsed -> zero leading middot
    const wNoModel = row("w_elapsed_only")
    expect(within(wNoModel).getByRole("img", { name: "Working" })).toBeInTheDocument()
    expect(wNoModel.querySelector('[data-slot="parallel-task-model"]')).toBeNull()
    expect(wNoModel.querySelector('[data-slot="parallel-task-meta"]')?.textContent).toBe("4m")
    expect(wNoModel.querySelector('[data-slot="parallel-task-started-at"]')).not.toBeNull()

    // 3. Working + model + no timestamps -> zero trailing middot
    const wModelOnly = row("w_model_only")
    expect(wModelOnly.querySelector('[data-slot="parallel-task-meta"]')?.textContent).toBe("gpt-5.4")
    expect(wModelOnly.querySelector('[data-slot="parallel-task-elapsed"]')).toBeNull()
    expect(wModelOnly.querySelector('[data-slot="parallel-task-started-at"]')).toBeNull()

    // 4. Working + all-empty metadata -> omits empty metadata row placeholder entirely while keeping accessible spinner
    const wEmpty = row("w_all_empty")
    expect(within(wEmpty).getByRole("img", { name: "Working" })).toBeInTheDocument()
    expect(wEmpty.querySelector('[data-slot="parallel-task-model"]')).toBeNull()
    expect(wEmpty.querySelector('[data-slot="parallel-task-meta-row"]')).toBeNull()
    expect(wEmpty.querySelector('[data-slot="parallel-task-meta"]')).toBeNull()

    // 4b. Working + startedAt label only -> renders meta row with startedAt and omits empty left meta wrapper
    const wStartedOnly = row("w_started_only")
    expect(wStartedOnly.querySelector('[data-slot="parallel-task-meta-row"]')).not.toBeNull()
    expect(wStartedOnly.querySelector('[data-slot="parallel-task-meta"]')).toBeNull()
    expect(wStartedOnly.querySelector('[data-slot="parallel-task-started-at"]')).toHaveTextContent("just now")

    // 5. Idle + model + elapsed -> keeps Idle between model and elapsed
    const iFull = row("i_model_elapsed")
    expect(iFull.querySelector('[data-slot="parallel-task-idle-dot"]')).toHaveAttribute("aria-hidden", "true")
    expect(iFull.querySelector('[data-slot="parallel-task-meta"]')?.textContent).toBe("sonnet-4-5·Idle·10m")

    // 6. Idle + no model + elapsed -> zero leading middot before Idle
    const iNoModel = row("i_elapsed_only")
    expect(iNoModel.querySelector('[data-slot="parallel-task-model"]')).toBeNull()
    expect(iNoModel.querySelector('[data-slot="parallel-task-meta"]')?.textContent).toBe("Idle·10m")

    // 7. Idle + no model + no timestamps -> bare Idle with zero middots
    const iLabelOnly = row("i_label_only")
    expect(iLabelOnly.querySelector('[data-slot="parallel-task-model"]')).toBeNull()
    expect(iLabelOnly.querySelector('[data-slot="parallel-task-meta"]')?.textContent).toBe("Idle")

    // Theme-independent BotTaskSpinner applies Tailwind spin + reduced-motion utilities outside .alook-tn
    const standalone = renderDom(
      <div data-theme-pack="festive-lights">
        <BotTaskSpinner />
        <BotTaskSpinner dataSlot="parallel-task-spinner" label="Working" />
      </div>,
    )
    const decorativeSpinner = standalone.container.querySelector('[data-slot="dm-bot-task-spinner"]')!
    expect(decorativeSpinner).toHaveAttribute("aria-hidden", "true")
    expect(decorativeSpinner).not.toHaveAttribute("role")
    expect(decorativeSpinner.getAttribute("class")).toContain("animate-spin")
    expect(decorativeSpinner.getAttribute("class")).toContain("motion-reduce:animate-none")
    const labeledSpinner = within(standalone.container).getByRole("img", { name: "Working" })
    expect(labeledSpinner).toHaveAttribute("data-slot", "parallel-task-spinner")
    expect(labeledSpinner).not.toHaveAttribute("aria-hidden")
    expect(labeledSpinner.getAttribute("class")).toContain("animate-spin")
    expect(labeledSpinner.getAttribute("class")).toContain("motion-reduce:animate-none")
  })

  it("overrides stale New chat purpose in BotWorkingBadge and BotMarkSticker from canonical channels and updates live on CHILD_CHANNEL_UPDATE while keeping synthetic c_<16hex> raw", async () => {
    const syntheticId = "c_0123456789abcdef"
    const { registry, queryClient } = createRegistryWithBot({
      clones: [
        cloneFixture("th_side_1", "New chat", { workingSince: "2026-12-13T10:01:00.000Z" }),
        cloneFixture(syntheticId, "New chat", { workingSince: "2026-12-13T10:02:00.000Z" }),
      ],
    })
    writeCommunityCollectionChanges(registry, "channels", [{
      id: "th_side_1",
      serverId: null,
      categoryId: null,
      parentChannelId: "dm_evan",
      parentMessageId: "m_open_1",
      name: "Canonical Thread Title",
      type: "thread",
      topic: "",
      position: 0,
      creatorId: "u_owner",
      messageCount: 1,
      archived: false,
      muted: false,
      tags: [],
      postingPolicy: "everyone",
      botDefaultPermission: "write",
      defaultNotificationLevel: null,
      lastMessageAt: "2026-12-13T10:01:00.000Z",
      createdAt: "2026-12-13T10:00:00.000Z",
      pending: false,
    }])

    const botDm = evanDm({ peerKind: "bot" })
    const renderer = renderDom(
      <QueryClientProvider client={queryClient}>
        <CommunityDbProvider registry={registry}>
          <DmHeader dm={botDm} titleState="ready" />
          <BotMarkSticker botId="bot_evan" active={true} showStop={false} stopPending={false} onStop={vi.fn()} />
        </CommunityDbProvider>
      </QueryClientProvider>,
    )

    const stickerBound = renderer.getByTestId(tid.botMarkStickerTaskRow("th_side_1"))
    expect(stickerBound).toHaveTextContent("Canonical Thread Title")
    expect(renderer.getByTestId(tid.botMarkStickerTaskRow(syntheticId))).toHaveTextContent("New chat")

    const headerBadge = renderer.getAllByTestId(tid.botWorkingHeaderBadge("bot_evan")).find((el) => el.tagName === "BUTTON")!
    fireEvent.click(headerBadge)
    const popover = screen.getByTestId(tid.botWorkingPopover("bot_evan"))
    expect(within(popover).getByTestId(tid.botMarkStickerTaskRow("th_side_1"))).toHaveTextContent("Canonical Thread Title")

    const { projectCommunityWsEventToDb } = await import("@/lib/community-db/sync")
    act(() => {
      projectCommunityWsEventToDb(queryClient, {
        type: "community:channel.child_update",
        parentChannelId: "dm_evan",
        channelId: "th_side_1",
        changes: { name: "Renamed Via WS Event" },
      })
    })
    const updatedRows = screen.getAllByTestId(tid.botMarkStickerTaskRow("th_side_1"))
    expect(updatedRows).toHaveLength(2)
    for (const rowEl of updatedRows) expect(rowEl).toHaveTextContent("Renamed Via WS Event")
  })

  it(
    "only reacts to exact communityKeys.bots() events in useCachedOwnedBotModelMeta, ignoring unrelated cache writes",
    () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    let renders = 0
    function ModelProbe() {
      renders += 1
      const meta = useCachedOwnedBotModelMeta("bot_evan", "agy")
      return <div data-testid="cached-bot-model">{meta.modelLabel ?? ""}</div>
    }
    const renderer = renderDom(
      <QueryClientProvider client={queryClient}>
        <ModelProbe />
      </QueryClientProvider>,
    )
    expect(renderer.getByTestId("cached-bot-model")).toHaveTextContent("Antigravity CLI")
    expect(renders).toBe(1)

    // Unrelated community queries MUST NOT wake useCachedOwnedBotModelMeta.
    act(() => {
      queryClient.setQueryData(communityKeys.friends(), { friends: [] })
      queryClient.setQueryData(communityKeys.channelMessages("ch_1"), { pages: [] })
      queryClient.setQueryData(communityKeys.botUsage(), { usageByBotId: {} })
    })
    expect(renders).toBe(1)

    // Exact communityKeys.bots() write updates the rendered model label.
    const evanBot = {
      id: "bot_evan",
      machineId: "m_1",
      runtime: "agy",
      modelName: "gemini-4-neon",
      reasoningEffort: null,
      runtimeConfigRevision: 1,
      isActive: true,
    }
    act(() => {
      queryClient.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
        bots: [evanBot],
      })
    })
    expect(renderer.getByTestId("cached-bot-model")).toHaveTextContent("gemini-4-neon")
    expect(renders).toBe(2)

    // Updating another bot while keeping the target bot object stable must not re-render.
    act(() => {
      queryClient.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
        bots: [evanBot, { ...evanBot, id: "bot_other", modelName: "gpt-5" }],
      })
    })
    expect(renders).toBe(2)
    queryClient.clear()
  })

  it("formats non-interactive non-compact parallel task aria-label for singular and plural counts", () => {
    const oneClone = [cloneFixture("c_1", "Task 1")]
    const twoClones = [cloneFixture("c_1", "Task 1"), cloneFixture("c_2", "Task 2")]
    const view = renderDom(
      <BotWorkingBadgeView
        botId="bot_evan"
        authorName="Evan"
        isWorking
        statusLabel="Working"
        tasks={oneClone}
        ownedByViewer
        interactive={false}
      />,
    )
    expect(view.getByTestId(tid.botWorkingHeaderBadge("bot_evan"))).toHaveAttribute(
      "aria-label",
      "Evan: Working 1 parallel task",
    )

    view.rerender(
      <BotWorkingBadgeView
        botId="bot_evan"
        authorName="Evan"
        isWorking
        statusLabel="Working"
        tasks={twoClones}
        ownedByViewer
        interactive={false}
      />,
    )
    expect(view.getByTestId(tid.botWorkingHeaderBadge("bot_evan"))).toHaveAttribute(
      "aria-label",
      "Evan: Working 2 parallel tasks",
    )
    view.unmount()
  })
})
