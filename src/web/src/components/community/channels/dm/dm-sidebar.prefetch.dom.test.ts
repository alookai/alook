import { createElement } from "react"
import { describe, expect, it, vi } from "vitest"
import { tid } from "@/lib/community/testids"
import { act, fireEvent, installMatchMediaMock, render, screen, setupUser } from "@/test/react-dom-harness"
import { DmSidebar, DmSidebarSkeleton } from "./dm-sidebar"

describe("DmSidebar navigation intent", () => {
  it.each([
    [0, null],
    [1, "1"],
    [99, "99"],
    [100, "99+"],
  ] as const)("renders the Friends request badge for %i as %s", (count, label) => {
    const renderer = render(createElement(DmSidebar, {
      dms: [],
      activeDm: null,
      friendRequestCount: count,
      onPickDm: vi.fn(),
      onShowFriends: vi.fn(),
    }))
    const badge = renderer.queryByTestId(tid.friendsShortcutBadge)
    if (label === null) expect(badge).toBeNull()
    else expect(badge).toHaveTextContent(label)
    expect(renderer.getByRole("link", { name: label ? `Friends, ${label} new requests` : "Friends" }))
      .toBeInTheDocument()
  })

  it("keeps the pending DM sidebar inert and accessible", () => {
    const renderer = render(createElement(DmSidebarSkeleton))
    const aside = renderer.getByTestId(tid.dmSidebarPending)
    expect(aside).toHaveAttribute("aria-label", "Loading direct messages")
    expect(aside).toHaveAttribute("aria-busy", "true")
    expect(renderer.container.querySelectorAll("button")).toHaveLength(0)
  })

  it("omits the Direct Messages heading and matching skeleton bar", () => {
    const view = render(createElement(DmSidebar, {
      dms: [{
        id: "dm_1",
        userId: "user_1",
        name: "Melly",
        discriminator: "0001",
        avatar: "M",
        avatarVersion: 0,
        status: "online",
        preview: "hello",
      }],
      activeDm: null,
      onPickDm: vi.fn(),
      onShowFriends: vi.fn(),
    }))
    expect(view.queryByText("Direct Messages")).toBeNull()
    expect(view.getByTestId(tid.dmRow("dm_1"))).toBeInTheDocument()

    view.rerender(createElement(DmSidebar, {
      dms: [],
      activeDm: null,
      onPickDm: vi.fn(),
      onShowFriends: vi.fn(),
    }))
    expect(view.queryByText("Direct Messages")).toBeNull()
    expect(view.getByText("No direct messages yet")).toBeInTheDocument()
    view.unmount()

    const pending = render(createElement(DmSidebarSkeleton))
    expect(pending.queryByText("Direct Messages")).toBeNull()
    expect(pending.container.querySelector('[data-slot="skeleton"].w-24')).toBeNull()
    expect(pending.container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(20)
  })

  it("keeps shortcuts outside the independently scrolling DM list", () => {
    const renderer = render(createElement(DmSidebar, {
      dms: [],
      activeDm: null,
      onPickDm: vi.fn(),
      onShowFriends: vi.fn(),
      onShowMachines: vi.fn(),
      onShowBots: vi.fn(),
    }))

    const aside = renderer.container.querySelector("aside")!
    expect(aside).toHaveClass("min-h-0")
    const shortcuts = renderer.container.querySelector('[data-slot="dm-sidebar-shortcuts"]')!
    const dmList = renderer.container.querySelector('[data-slot="dm-sidebar-list"]')!
    expect(shortcuts).toHaveClass("shrink-0")
    expect(shortcuts).not.toHaveClass("overflow-y-auto")
    expect(dmList).toHaveClass("min-h-0", "flex-1", "overflow-y-auto", "scroll-fade-y", "scroll-fade-4")
    expect(dmList).not.toHaveClass("flex-col")
    expect(dmList.querySelector('[data-slot="scroll-area-content"]')).not.toHaveClass("flex-1")
  })

  it("keeps the DM virtual canvas unsquashed with shrink-0 and full total height for long lists", () => {
    const dms = Array.from({ length: 30 }, (_, index) => ({
      id: `dm_${index}`,
      userId: `user_${index}`,
      name: `User ${index}`,
      discriminator: String(index + 1).padStart(4, "0"),
      avatar: "U",
      avatarVersion: 0,
      status: "online" as const,
      preview: `Preview ${index}`,
    }))
    const view = render(createElement(DmSidebar, {
      dms,
      activeDm: null,
      onPickDm: vi.fn(),
      onShowFriends: vi.fn(),
    }))

    const dmList = view.container.querySelector('[data-slot="dm-sidebar-list"]')!
    const content = dmList.querySelector('[data-slot="scroll-area-content"]')!
    const canvas = content.firstElementChild as HTMLElement
    expect(dmList).not.toHaveClass("flex-col")
    expect(content).not.toHaveClass("flex-1")
    expect(canvas).toHaveClass("shrink-0")
    expect(canvas.style.height).toBe(`${30 * 48}px`)
  })

  it("waits for click or Enter before activating fixed destinations", async () => {
    const onShowFriends = vi.fn()
    const onShowMachines = vi.fn()
    const onShowBots = vi.fn()
    const renderer = render(createElement(DmSidebar, {
      dms: [],
      activeDm: null,
      onPickDm: vi.fn(),
      onShowFriends,
      onShowMachines,
      onShowBots,
    }))

    const [friends, machines, bots] = renderer.container.querySelectorAll("a")
    fireEvent.pointerEnter(friends!)
    fireEvent.focus(machines!)
    fireEvent.pointerEnter(bots!)

    expect(onShowFriends).not.toHaveBeenCalled()
    expect(onShowMachines).not.toHaveBeenCalled()
    expect(onShowBots).not.toHaveBeenCalled()

    const user = setupUser()
    for (const button of [friends!, machines!, bots!]) {
      await user.click(button)
      button.focus()
      await user.keyboard("{Enter}")
    }
    expect(onShowFriends).toHaveBeenCalledTimes(2)
    expect(onShowMachines).toHaveBeenCalledTimes(2)
    expect(onShowBots).toHaveBeenCalledTimes(2)

  })

  it("places Privacy directly after My Bots without navigating on hover", () => {
    const onShowPrivacy = vi.fn()
    const view = render(createElement(DmSidebar, { dms: [], activeDm: null, onPickDm: vi.fn(), onShowFriends: vi.fn(), onShowMachines: vi.fn(), onShowBots: vi.fn(), onShowPrivacy, privacyActive: true }))
    const links = view.getAllByRole("link")
    expect(links.map(link => link.textContent)).toEqual(["Friends", "Machines", "My Bots", "Privacy"])
    const privacy = view.getByRole("link", { name: "Privacy" })
    expect(privacy).toHaveAttribute("href", "/c/me/privacy")
    expect(privacy).toHaveAttribute("aria-current", "page")
    expect(view.getByRole("link", { name: "Friends" })).not.toHaveAttribute("aria-current")
    fireEvent.pointerEnter(privacy)
    expect(onShowPrivacy).not.toHaveBeenCalled()
    fireEvent.click(privacy)
    expect(onShowPrivacy).toHaveBeenCalledOnce()
  })

  it("places Schedule before Privacy and Privacy at the bottom without navigating on hover", () => {
    const onShowSchedule = vi.fn()
    const view = render(createElement(DmSidebar, {
      dms: [],
      activeDm: null,
      onPickDm: vi.fn(),
      onShowFriends: vi.fn(),
      onShowMachines: vi.fn(),
      onShowBots: vi.fn(),
      onShowPrivacy: vi.fn(),
      onShowSchedule,
      scheduleActive: true,
    }))
    const links = view.getAllByRole("link")
    expect(links.map(link => link.textContent)).toEqual(["Friends", "Machines", "My Bots", "Schedule", "Privacy"])
    const schedule = view.getByRole("link", { name: "Schedule" })
    expect(schedule).toHaveAttribute("href", "/c/me/schedule")
    expect(schedule).toHaveAttribute("aria-current", "page")
    expect(view.getByRole("link", { name: "Friends" })).not.toHaveAttribute("aria-current")
    fireEvent.pointerEnter(schedule)
    expect(onShowSchedule).not.toHaveBeenCalled()
    fireEvent.click(schedule)
    expect(onShowSchedule).toHaveBeenCalledOnce()
  })

  it("centers shortcut icons in a 32px leading slot matching DM avatars", () => {
    const view = render(createElement(DmSidebar, {
      dms: [{
        id: "dm_1",
        userId: "user_1",
        name: "Melly",
        discriminator: "0001",
        avatar: "M",
        avatarVersion: 0,
        status: "online",
        preview: "hello",
      }],
      activeDm: null,
      onPickDm: vi.fn(),
      onShowFriends: vi.fn(),
      onShowMachines: vi.fn(),
      onShowBots: vi.fn(),
      onShowPrivacy: vi.fn(),
    }))
    const shortcutLinks = view.container.querySelectorAll('[data-slot="dm-sidebar-shortcuts"] a')
    expect(shortcutLinks).toHaveLength(4)
    for (const link of shortcutLinks) {
      expect(link).toHaveClass("px-2", "gap-3")
      const iconSlot = link.firstElementChild
      expect(iconSlot).toHaveClass("flex", "size-8", "shrink-0", "items-center", "justify-center")
      expect(iconSlot?.querySelector("svg")).toHaveClass("size-5")
    }
    const dmRow = view.getByTestId(tid.dmRow("dm_1"))
    expect(dmRow).toHaveClass("px-2")
  })

  it("selects the intended DM only on click or Enter", async () => {
    const onPickDm = vi.fn()
    const renderer = render(createElement(DmSidebar, {
      dms: [{
        id: "dm_1",
        userId: "user_1",
        name: "Melly",
        discriminator: "0001",
        avatar: "M",
        avatarVersion: 0,
        status: "online",
        preview: "hello",
      }],
      activeDm: null,
      onPickDm,
      onShowFriends: vi.fn(),
    }))

    fireEvent.focus(renderer.getByTestId(tid.dmRow("dm_1")))

    fireEvent.pointerEnter(renderer.getByTestId(tid.dmRow("dm_1")))
    expect(onPickDm).not.toHaveBeenCalled()

    const user = setupUser()
    const button = renderer.getByTestId(tid.dmRow("dm_1"))
    await user.click(button)
    button.focus()
    await user.keyboard("{Enter}")
    expect(onPickDm.mock.calls).toEqual([["dm_1"], ["dm_1"]])

  })

  it("uses the active row shape without a duplicate unread dot", () => {
    const dm = {
      id: "dm_1",
      userId: "user_1",
      name: "Melly",
      discriminator: "0001",
      avatar: "M",
      avatarVersion: 0,
      status: "online" as const,
      preview: "hello",
      unread: true,
    }
    const renderer = render(createElement(DmSidebar, {
      dms: [dm],
      activeDm: "dm_1",
      onPickDm: vi.fn(),
      onShowFriends: vi.fn(),
    }))
    const unreadDots = () => Array.from(renderer.container.querySelectorAll("span"))
      .filter((node) => node.className === "size-2 shrink-0 rounded-full bg-primary")
    expect(unreadDots()).toHaveLength(0)

    renderer.rerender(createElement(DmSidebar, {
      dms: [dm],
      activeDm: null,
      onPickDm: vi.fn(),
      onShowFriends: vi.fn(),
    }))
    expect(unreadDots()).toHaveLength(1)
  })

  it("shows emphasized static pinned indicator and triggers onTogglePinDm via context menu without inline pin buttons", async () => {
    const onPickDm = vi.fn()
    const onTogglePinDm = vi.fn()
    const renderer = render(createElement(DmSidebar, {
      dms: [
        {
          id: "dm_pinned",
          userId: "user_1",
          name: "Alice",
          discriminator: "0001",
          avatar: "A",
          avatarVersion: 0,
          status: "online" as const,
          preview: "Pinned thread",
          pinnedAt: "2026-12-09T10:00:00.000Z",
          unread: true,
        },
        {
          id: "dm_regular",
          userId: "user_2",
          name: "Bob",
          discriminator: "0002",
          avatar: "B",
          avatarVersion: 0,
          status: "offline" as const,
          preview: "Unread reply",
          pinnedAt: null,
          unread: true,
        },
      ],
      activeDm: null,
      onPickDm,
      onShowFriends: vi.fn(),
      onTogglePinDm,
    }))

    const pinnedRow = renderer.getByTestId(tid.dmRow("dm_pinned"))
    const regularRow = renderer.getByTestId(tid.dmRow("dm_regular"))
    const pinnedBadge = renderer.getByTestId(tid.dmPinnedBadge("dm_pinned"))
    expect(pinnedRow.contains(pinnedBadge)).toBe(true)
    expect(pinnedBadge).toHaveClass("text-primary")
    expect(pinnedRow.querySelector('[data-slot="dm-sidebar-pinned-indicator"]')).not.toBeNull()
    expect(pinnedRow.querySelector('[data-slot="dm-sidebar-unread-indicator"]')).not.toBeNull()
    expect(regularRow.querySelector('[data-slot="dm-sidebar-unread-indicator"]')).not.toBeNull()
    expect(renderer.queryByTestId(tid.dmPinnedBadge("dm_regular"))).toBeNull()
    expect(renderer.container.querySelectorAll('button[aria-pressed]')).toHaveLength(0)

    fireEvent.click(pinnedBadge)
    expect(onPickDm).toHaveBeenCalledWith("dm_pinned")
    expect(onTogglePinDm).not.toHaveBeenCalled()

    fireEvent.contextMenu(pinnedRow)
    fireEvent.click(await screen.findByRole("menuitem", { name: "Unpin from top" }))
    expect(onTogglePinDm).toHaveBeenNthCalledWith(1, expect.objectContaining({ id: "dm_pinned", pinnedAt: "2026-12-09T10:00:00.000Z" }))

    fireEvent.contextMenu(regularRow)
    fireEvent.click(await screen.findByRole("menuitem", { name: "Pin to top" }))
    expect(onTogglePinDm).toHaveBeenNthCalledWith(2, expect.objectContaining({ id: "dm_regular", pinnedAt: null }))
  })

  it("renders pinned DMs as normal rows sorted first without resting highlight or a divider before unpinned rows", () => {
    const makeDm = (id: string, name: string, pinnedAt: string | null) => ({
      id,
      userId: `user_${id}`,
      name,
      discriminator: "0001",
      avatar: name[0] ?? "U",
      avatarVersion: 0,
      status: "online" as const,
      preview: `Message from ${name}`,
      pinnedAt,
    })

    const view = render(createElement(DmSidebar, {
      dms: [
        makeDm("a", "Alice", "2026-12-09T12:00:00.000Z"),
        makeDm("b", "Bob", "2026-12-09T11:00:00.000Z"),
        makeDm("c", "Carol", null),
      ],
      activeDm: "b",
      onPickDm: vi.fn(),
      onShowFriends: vi.fn(),
    }))

    const rowA = view.getByTestId(tid.dmRow("a"))
    expect(rowA).toHaveAttribute("data-pinned", "true")
    expect(rowA).not.toHaveAttribute("data-pinned-group")
    expect(rowA).toHaveClass("rounded-md")
    expect(rowA).not.toHaveClass("bg-sidebar-accent/35")

    const rowB = view.getByTestId(tid.dmRow("b"))
    expect(rowB).toHaveAttribute("data-pinned", "true")
    expect(rowB).toHaveClass("rounded-md", "bg-sidebar-accent")

    const rowC = view.getByTestId(tid.dmRow("c"))
    expect(rowC).not.toHaveAttribute("data-pinned")
    expect(rowC).toHaveClass("rounded-md")

    const dmList = view.container.querySelector('[data-slot="dm-sidebar-list"]')!
    expect(dmList.querySelector('[data-slot="separator"]')).toBeNull()
  })

  it("recomputes row positions cleanly when pinning reorders DMs", () => {
    const alice = {
      id: "dm_a",
      userId: "user_a",
      name: "Alice",
      discriminator: "0001",
      avatar: "A",
      avatarVersion: 0,
      status: "online" as const,
      preview: "Latest",
      pinnedAt: null as string | null,
    }
    const claudette = {
      id: "dm_c",
      userId: "user_c",
      name: "Claudette",
      discriminator: "0002",
      avatar: "C",
      avatarVersion: 0,
      status: "online" as const,
      preview: "Earlier",
      pinnedAt: null as string | null,
    }
    const view = render(createElement(DmSidebar, {
      dms: [alice, claudette],
      activeDm: null,
      onPickDm: vi.fn(),
      onShowFriends: vi.fn(),
      onTogglePinDm: vi.fn(),
    }))

    const rowWrapper = (id: string) => view.getByTestId(tid.dmRow(id)).closest<HTMLElement>("[data-index]")!
    expect(rowWrapper("dm_a")).toHaveAttribute("data-index", "0")
    expect(rowWrapper("dm_c")).toHaveAttribute("data-index", "1")
    expect(rowWrapper("dm_a").style.transform).toContain("0px")
    expect(rowWrapper("dm_c").style.transform).toContain("48px")

    // Pin Claudette -> moves to index 0 and Alice shifts cleanly to index 1.
    view.rerender(createElement(DmSidebar, {
      dms: [{ ...claudette, pinnedAt: "2026-12-11T08:00:00.000Z" }, alice],
      activeDm: null,
      onPickDm: vi.fn(),
      onShowFriends: vi.fn(),
      onTogglePinDm: vi.fn(),
    }))

    expect(rowWrapper("dm_c")).toHaveAttribute("data-index", "0")
    expect(rowWrapper("dm_a")).toHaveAttribute("data-index", "1")
    expect(rowWrapper("dm_c").style.transform).toContain("0px")
    expect(rowWrapper("dm_a").style.transform).toContain("48px")
    expect(view.getByTestId(tid.dmPinnedBadge("dm_c"))).toBeInTheDocument()
  })

  it("shows unread dots for unblocked DMs and group DMs while suppressing dots for blocked 1:1 DMs", () => {
    const view = render(createElement(DmSidebar, {
      dms: [
        {
          id: "dm_unblocked",
          userId: "user_ok",
          name: "Alice",
          discriminator: "0001",
          avatar: "A",
          avatarVersion: 0,
          status: "online" as const,
          preview: "Muted unread",
          unread: true,
        },
        {
          id: "dm_blocked",
          userId: "user_blocked",
          name: "Blocked",
          discriminator: "0002",
          avatar: "B",
          avatarVersion: 0,
          status: "offline" as const,
          preview: "Hidden unread",
          unread: true,
        },
        {
          id: "gdm_1",
          userId: "",
          kind: "group_dm" as const,
          name: "Crew",
          discriminator: "0000",
          avatar: "C",
          avatarVersion: 0,
          status: "offline" as const,
          preview: "Muted group unread",
          memberCount: 3,
          memberPreviews: [],
          unread: true,
        },
      ],
      activeDm: null,
      blockedUserIds: new Set(["user_blocked"]),
      onPickDm: vi.fn(),
      onShowFriends: vi.fn(),
    }))

    expect(view.getByTestId(tid.dmRow("dm_unblocked")).querySelector('[data-slot="dm-sidebar-unread-indicator"]')).not.toBeNull()
    expect(view.getByTestId(tid.dmRow("gdm_1")).querySelector('[data-slot="dm-sidebar-unread-indicator"]')).not.toBeNull()
    const blockedRow = view.getByTestId(tid.dmRow("dm_blocked"))
    expect(blockedRow.querySelector('[data-slot="dm-sidebar-unread-indicator"]')).toBeNull()
    expect(blockedRow.querySelector('[data-slot="dm-sidebar-blocked-indicator"]')).not.toBeNull()
  })

  it("opens lazy DM pin menu via touch long-press, suppresses release click, and pins on first tap", async () => {
    vi.useFakeTimers()
    const restoreMatchMedia = installMatchMediaMock((query) => !query.includes("hover: hover"))
    try {
      const onPickDm = vi.fn()
      const onTogglePinDm = vi.fn()
      const dm = {
        id: "dm_touch",
        userId: "user_touch",
        name: "Maya",
        discriminator: "0001",
        avatar: "M",
        avatarVersion: 0,
        status: "online" as const,
        preview: "Tap once to pin",
        pinnedAt: null,
      }
      const view = render(createElement(DmSidebar, {
        dms: [dm],
        activeDm: null,
        onPickDm,
        onShowFriends: vi.fn(),
        onTogglePinDm,
      }))
      const row = view.getByTestId(tid.dmRow("dm_touch"))
      const touch = { identifier: 1, clientX: 80, clientY: 40, target: row }

      fireEvent.touchStart(row, { touches: [touch], targetTouches: [touch], changedTouches: [touch] })
      await act(async () => { vi.advanceTimersByTime(1100) })

      const pinItem = screen.getByRole("menuitem", { name: "Pin to top" })
      const releaseAllowed = fireEvent.touchEnd(row, { touches: [], targetTouches: [], changedTouches: [touch] })
      expect(releaseAllowed).toBe(false)
      expect(onPickDm).not.toHaveBeenCalled()

      fireEvent.mouseMove(pinItem)
      expect(pinItem).not.toHaveAttribute("data-highlighted")

      fireEvent.click(pinItem)
      expect(onTogglePinDm).toHaveBeenCalledExactlyOnceWith(dm)
    } finally {
      restoreMatchMedia()
      vi.useRealTimers()
    }
  })

  it("renders in-place empty actions to open My Bots or add a friend when DMs are empty", () => {
    const onShowBots = vi.fn()
    const onNewBot = vi.fn()
    const onNewFriend = vi.fn()
    const view = render(createElement(DmSidebar, {
      dms: [],
      activeDm: null,
      onPickDm: vi.fn(),
      onShowFriends: vi.fn(),
      onShowBots,
      onNewBot,
      onNewFriend,
    }))

    expect(view.getByText("No direct messages yet")).toBeInTheDocument()
    expect(view.getByText("Add a friend or set up a bot to start a conversation.")).toBeInTheDocument()
    fireEvent.click(view.getByTestId(tid.dmEmptyStartBot))
    fireEvent.click(view.getByTestId(tid.dmEmptyAddFriend))
    expect(onShowBots).toHaveBeenCalledOnce()
    expect(onNewBot).not.toHaveBeenCalled()
    expect(onNewFriend).toHaveBeenCalledOnce()

    view.rerender(createElement(DmSidebar, {
      dms: [],
      activeDm: null,
      botsActive: true,
      onPickDm: vi.fn(),
      onShowFriends: vi.fn(),
      onShowBots,
      onNewBot,
      onNewFriend,
    }))
    fireEvent.click(view.getByTestId(tid.dmEmptyStartBot))
    expect(onNewBot).toHaveBeenCalledOnce()
    expect(onShowBots).toHaveBeenCalledOnce()
  })
})

vi.mock("next/link", async () => ({ default: (await import("@/test/community-link-mock")).CommunityLinkMock }))
