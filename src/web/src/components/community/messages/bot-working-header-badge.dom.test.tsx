import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import { act, fireEvent, screen } from "@/test/react-dom-harness"
import { renderCommunity as renderDom } from "@/test/community-owner-harness"
import { createCommunityDbRegistry, registerCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { writeCommunityCollectionChanges } from "@/lib/community-db/write"
import { tid } from "@/lib/community/testids"
import { Message } from "./message"
import { BotWorkingBadgeView } from "../social/bot-working-badge"
import { MemberList } from "../members/member-list"
import { DmSidebar } from "../channels/dm/dm-sidebar"
import { DmHeader } from "../channels/dm/dm-header"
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

function createRegistryWithBot({
  viewerId,
  ownerId,
  working,
  statusEmoji = "🧠",
  statusText = "Thinking",
  clones = [],
}: {
  viewerId: string
  ownerId: string
  working: boolean
  statusEmoji?: string
  statusText?: string
  clones?: Array<{
    id: string
    purpose: string
    status: "working" | "idle"
    createdAt: string
    workingSince?: string | null
    model?: string | null
  }>
}) {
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
    registry.runtime.ws.actions.setBotClones("bot_evan", clones)
  }
  return { queryClient, registry }
}

describe("BotWorkingBadge across all surfaces", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("renders uniformly on every non-grouped bot message header with live statusText, opens a pure Parallel tasks Popover for owner, and syncs live WS updates", () => {
    const { registry } = createRegistryWithBot({
      viewerId: "u_owner",
      ownerId: "u_owner",
      working: true,
      statusEmoji: "🧠",
      statusText: "Thinking",
      clones: [
        {
          id: "c_0123456789abcdef",
          purpose: "Audit header badge copy",
          status: "working",
          createdAt: "2026-12-13T10:00:00.000Z",
          workingSince: "2026-12-13T10:01:00.000Z",
          model: "gpt-5.4",
        },
        {
          id: "c_fedcba9876543210",
          purpose: "Idle background clone",
          status: "idle",
          createdAt: "2026-12-13T09:50:00.000Z",
          workingSince: null,
          model: null,
        },
      ],
    })
    const onOpenProfile = vi.fn()

    const renderer = renderDom(
      <CommunityDbProvider registry={registry}>
        <div data-testid="older-row">
          <Message
            m={botMessage("m1")}
            viewerUserId="u_owner"
            onOpenProfile={onOpenProfile}
          />
        </div>
        <div data-testid="grouped-row">
          <Message
            m={botMessage("m2", { grouped: true })}
            viewerUserId="u_owner"
            onOpenProfile={onOpenProfile}
          />
        </div>
        <div data-testid="latest-row">
          <Message
            m={botMessage("m3")}
            viewerUserId="u_owner"
            onOpenProfile={onOpenProfile}
          />
        </div>
      </CommunityDbProvider>,
    )

    // Uniformly rendered on both non-grouped bot headers, never on grouped row
    const olderBadge = renderer.getByTestId("older-row").querySelector<HTMLButtonElement>(`[data-testid="${tid.botWorkingHeaderBadge("bot_evan")}"]`)!
    const groupedBadge = renderer.getByTestId("grouped-row").querySelector(`[data-testid="${tid.botWorkingHeaderBadge("bot_evan")}"]`)
    const latestBadge = renderer.getByTestId("latest-row").querySelector<HTMLButtonElement>(`[data-testid="${tid.botWorkingHeaderBadge("bot_evan")}"]`)!

    expect(olderBadge).not.toBeNull()
    expect(groupedBadge).toBeNull()
    expect(latestBadge).not.toBeNull()
    expect(latestBadge.tagName).toBe("BUTTON")
    expect(latestBadge).toHaveAttribute("data-interactive", "true")
    expect(latestBadge).toHaveTextContent("Thinking")
    expect(latestBadge).toHaveTextContent("1")

    // Clicking owner badge opens anchored pure Parallel tasks Popover (NO Open logs link, does NOT open ProfileCard)
    fireEvent.click(latestBadge)
    expect(onOpenProfile).not.toHaveBeenCalled()
    const popover = screen.getByTestId(tid.botWorkingPopover("bot_evan"))
    expect(popover).toHaveTextContent("Parallel tasks")
    expect(popover).toHaveTextContent("Audit header badge copy")
    expect(popover).toHaveTextContent("Idle background clone")
    expect(popover.textContent).not.toContain("Open logs")
    expect(popover.textContent).not.toContain("Local clones")

    // Live WS update (clones 1 -> 2, statusText Thinking hard -> Cooking) updates badge & open Popover immediately
    act(() => {
      registry.runtime.ws.actions.setBotActivity("bot_evan", "🛠️", "Cooking")
      registry.runtime.ws.actions.setBotClones("bot_evan", [
        {
          id: "c_0123456789abcdef",
          purpose: "Audit header badge copy",
          status: "working",
          createdAt: "2026-12-13T10:00:00.000Z",
        },
        {
          id: "c_2222222222222222",
          purpose: "Redesign Bot log cards",
          status: "working",
          createdAt: "2026-12-13T10:02:00.000Z",
        },
      ])
    })
    expect(latestBadge).toHaveTextContent("Cooking")
    expect(latestBadge).toHaveTextContent("2")
    expect(olderBadge).toHaveTextContent("Cooking")
    expect(olderBadge).toHaveTextContent("2")
    expect(screen.getByTestId(tid.botWorkingPopover("bot_evan"))).toHaveTextContent("Redesign Bot log cards")

    // Live WS transition to idle hides badges across all messages
    act(() => {
      registry.runtime.ws.actions.setBotClones("bot_evan", [])
      registry.runtime.ws.actions.setBotActivity("bot_evan", null, null)
    })
    expect(renderer.getByTestId("latest-row").querySelector('[data-slot="bot-working-badge"]')).toBeNull()
    expect(renderer.getByTestId("older-row").querySelector('[data-slot="bot-working-badge"]')).toBeNull()
  })

  it("renders a static non-clickable live status badge with zero count for non-owners", () => {
    const { registry } = createRegistryWithBot({
      viewerId: "u_other",
      ownerId: "u_owner",
      working: true,
      statusEmoji: "🛠️",
      statusText: "Cooking",
      clones: [{
        id: "c_0123456789abcdef",
        purpose: "Private owner task",
        status: "working",
        createdAt: "2026-12-13T10:00:00.000Z",
      }],
    })

    const renderer = renderDom(
      <CommunityDbProvider registry={registry}>
        <Message
          m={botMessage("m2")}
          viewerUserId="u_other"
          onOpenProfile={vi.fn()}
        />
      </CommunityDbProvider>,
    )

    const badge = renderer.getByTestId(tid.botWorkingHeaderBadge("bot_evan"))
    expect(badge.tagName).toBe("SPAN")
    expect(badge).toHaveAttribute("data-interactive", "false")
    expect(badge.textContent).toBe("Cooking")
    expect(badge.textContent).not.toContain("1")
    fireEvent.click(badge)
    expect(screen.queryByTestId(tid.botWorkingPopover("bot_evan"))).toBeNull()
  })

  it("replaces line 2 status text in MemberList without nested buttons and stops propagation on owner badge click", () => {
    const { registry } = createRegistryWithBot({
      viewerId: "u_owner",
      ownerId: "u_owner",
      working: true,
      statusEmoji: "🧠",
      statusText: "Thinking",
      clones: [{
        id: "c_mem0000000000001",
        purpose: "Member list sync task",
        status: "working",
        createdAt: "2026-12-13T10:00:00.000Z",
      }],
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
    // Outer row is div[role="button"] so inner badge <button> is never nested inside a <button>
    expect(row.tagName).toBe("DIV")
    expect(row).toHaveAttribute("role", "button")
    expect(row.textContent).not.toContain("🧠 Thinking")

    const badge = row.querySelector<HTMLButtonElement>(`[data-testid="${tid.botWorkingHeaderBadge("bot_evan")}"]`)!
    expect(badge).not.toBeNull()
    expect(badge.tagName).toBe("BUTTON")
    expect(badge).toHaveTextContent("Thinking")
    expect(badge).toHaveTextContent("1")

    fireEvent.click(badge)
    expect(onOpenProfile).not.toHaveBeenCalled()
    expect(screen.getByTestId(tid.botWorkingPopover("bot_evan"))).toHaveTextContent("Member list sync task")

    fireEvent.click(row)
    expect(onOpenProfile).toHaveBeenCalledWith("Evan You", expect.anything(), undefined, "bot_evan")
  })

  it("renders sibling badge on line 2 of DmSidebar (zero nested button in link) and inline in DmHeader", () => {
    const { registry } = createRegistryWithBot({
      viewerId: "u_owner",
      ownerId: "u_owner",
      working: true,
      statusEmoji: "🌙",
      statusText: "Wrapping up",
      clones: [{
        id: "c_dm00000000000001",
        purpose: "DM sidebar live status task",
        status: "working",
        createdAt: "2026-12-13T10:00:00.000Z",
      }],
    })
    const onPickDm = vi.fn()
    const botDm: DM = {
      id: "dm_evan",
      userId: "bot_evan",
      name: "Evan You",
      discriminator: "6524",
      avatar: "E",
      avatarVersion: 1,
      status: "online",
      preview: "Old preview message",
    }

    const renderer = renderDom(
      <CommunityDbProvider registry={registry}>
        <DmSidebar
          dms={[botDm]}
          activeDm={null}
          onPickDm={onPickDm}
          onShowFriends={vi.fn()}
        />
        <DmHeader dm={botDm} titleState="ready" />
      </CommunityDbProvider>,
    )

    const dmLink = renderer.getByTestId(tid.dmRow("dm_evan"))
    expect(dmLink.tagName).toBe("A")
    // Preview text replaced when bot is working; badge button is NOT inside <a>
    expect(dmLink.textContent).not.toContain("Old preview message")
    expect(dmLink.querySelector("button")).toBeNull()

    const badges = renderer.getAllByTestId(tid.botWorkingHeaderBadge("bot_evan"))
    expect(badges).toHaveLength(2) // DmSidebar + DmHeader
    expect(badges[0]).toHaveTextContent("Wrapping up")
    expect(badges[0]).toHaveTextContent("1")
    expect(badges[1]).toHaveTextContent("Wrapping up")
    expect(badges[1]).toHaveTextContent("1")

    // Clicking sidebar badge opens Popover without navigating to DM
    fireEvent.click(badges[0]!)
    expect(onPickDm).not.toHaveBeenCalled()
    expect(screen.getByTestId(tid.botWorkingPopover("bot_evan"))).toHaveTextContent("DM sidebar live status task")
  })

  it("hides when idle and falls back to Working when statusLabel is empty", () => {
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
        statusLabel="   "
        tasks={[]}
        ownedByViewer={true}
      />,
    )
    const badge = fallbackRenderer.getByTestId(tid.botWorkingHeaderBadge("bot_evan"))
    expect(badge.tagName).toBe("SPAN")
    expect(badge.textContent).toBe("Working")
    expect(badge).toHaveClass("leading-normal")
    expect(badge).not.toHaveClass("leading-none")
    const label = badge.querySelector('[data-slot="bot-working-badge-label"]')!
    expect(label).toHaveClass("leading-normal")
  })
})
