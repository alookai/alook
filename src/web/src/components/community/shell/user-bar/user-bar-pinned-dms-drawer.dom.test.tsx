import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { UserBar } from "./user-bar"
import { UserBarPinnedDmsDrawer } from "./user-bar-pinned-dms-drawer"
import { resolveUserBarPinnedDmsSwipeTarget } from "./use-user-bar-pinned-dms-swipe"
import type {
  UserBarPinnedDmItem,
  UserBarPinnedDmSnapState,
} from "./use-shell-pinned-dms-controller"
import type { UserBarExtensionKind } from "./user-bar-extension-state"

const hoverMock = vi.hoisted(() => ({ capable: true }))

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => hoverMock.capable,
}))

vi.mock("@/hooks/use-hydrated-client", () => ({
  useHydratedClient: () => true,
}))

const SAMPLE_ITEMS: readonly UserBarPinnedDmItem[] = [
  {
    id: "dm-alice",
    kind: "dm",
    name: "Alice",
    userId: "u-alice",
    avatar: "A",
    presence: "online",
    unread: true,
    active: false,
  },
  {
    id: "grp-design",
    kind: "group_dm",
    name: "Design Core",
    userId: "",
    avatar: "D",
    memberPreviews: [
      { id: "u-alice", name: "Alice", avatar: "A", avatarVersion: 1 },
      { id: "u-bob", name: "Bob", avatar: "B", avatarVersion: 1 },
      { id: "u-cara", name: "Cara", avatar: "C", avatarVersion: 1 },
    ],
    unread: false,
    active: true,
  },
]

const USER = { id: "u-me", name: "Viewer", avatar: "V", presence: "online" as const }

beforeEach(() => {
  hoverMock.capable = true
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("UserBarPinnedDmsDrawer", () => {
  it("does not mount drawer or collapsed indicator when there are zero pinned DMs", () => {
    const view = render(
      <UserBar
        breakpoint="desktop"
        user={USER}
        hasUnread={false}
        inbox={<div>Inbox</div>}
        pinnedDms={{
          items: [],
          snapState: "expanded",
          onSnapStateChange: vi.fn(),
          onPickDm: vi.fn(),
        }}
      />,
    )

    expect(view.queryByTestId(tid.userBarPinnedDms)).toBeNull()
    expect(view.queryByTestId(tid.userBarPinnedDmsToggle)).toBeNull()

    view.rerender(
      <UserBar
        breakpoint="desktop"
        user={USER}
        hasUnread={false}
        inbox={<div>Inbox</div>}
        pinnedDms={{
          items: [],
          snapState: "collapsed",
          onSnapStateChange: vi.fn(),
          onPickDm: vi.fn(),
        }}
      />,
    )

    expect(view.queryByTestId(tid.userBarPinnedDms)).toBeNull()
    expect(view.queryByTestId(tid.userBarPinnedDmsToggle)).toBeNull()
  })

  it("renders avatar-only pinned DMs with presence, unread dot, active ring, navigation, and desktop hover tooltip", () => {
    const onPickDm = vi.fn()
    const view = render(
      <UserBarPinnedDmsDrawer
        items={SAMPLE_ITEMS}
        snapState="expanded"
        onSnapStateChange={vi.fn()}
        onPickDm={onPickDm}
      />,
    )

    const drawer = view.getByTestId(tid.userBarPinnedDms)
    expect(drawer).toHaveAttribute("data-state", "expanded")

    const aliceItem = view.getByTestId(tid.userBarPinnedDmItem("dm-alice"))
    const groupItem = view.getByTestId(tid.userBarPinnedDmItem("grp-design"))

    expect(aliceItem).toHaveAttribute("href", "/c/me/dm-alice")
    expect(aliceItem).toHaveAttribute("aria-label", "Alice, unread")
    expect(aliceItem).toHaveAttribute("data-unread", "true")
    expect(aliceItem.querySelector('[data-slot="community-user-bar-pinned-dm-unread"]')).not.toBeNull()
    expect(aliceItem.querySelector('[data-presence="online"]')).not.toBeNull()
    expect(aliceItem.textContent).not.toContain("Alice")

    expect(groupItem).toHaveAttribute("href", "/c/me/grp-design")
    expect(groupItem).toHaveAttribute("aria-current", "page")
    expect(groupItem).toHaveAttribute("data-active", "true")
    expect(groupItem.querySelector('[data-slot="group-dm-avatar"]')).not.toBeNull()
    expect(groupItem.querySelector('[data-slot="community-user-bar-pinned-dm-unread"]')).toBeNull()

    fireEvent.pointerEnter(aliceItem, { pointerType: "mouse" })
    act(() => {
      vi.advanceTimersByTime(450)
    })
    expect(screen.getByText("Alice")).toBeInTheDocument()

    fireEvent.pointerLeave(aliceItem)
    expect(screen.queryByText("Alice")).toBeNull()

    fireEvent.click(aliceItem)
    expect(onPickDm).toHaveBeenCalledWith("dm-alice")
  })

  it("does not flash tooltip on mouse click focus but shows tooltip on keyboard :focus-visible", () => {
    const onPickDm = vi.fn()
    const view = render(
      <UserBarPinnedDmsDrawer
        items={SAMPLE_ITEMS}
        snapState="expanded"
        onSnapStateChange={vi.fn()}
        onPickDm={onPickDm}
      />,
    )

    const aliceItem = view.getByTestId(tid.userBarPinnedDmItem("dm-alice"))
    const originalMatches = aliceItem.matches.bind(aliceItem)
    let focusVisible = false
    vi.spyOn(aliceItem, "matches").mockImplementation((selector: string) => {
      if (selector === ":focus-visible") return focusVisible
      return originalMatches(selector)
    })

    // Mouse click sequence: pointerDown -> focus (not :focus-visible) -> click must never mount tooltip.
    fireEvent.pointerDown(aliceItem, { pointerId: 1, button: 0, pointerType: "mouse" })
    fireEvent.focus(aliceItem)
    expect(screen.queryByText("Alice")).toBeNull()
    fireEvent.click(aliceItem)
    expect(screen.queryByText("Alice")).toBeNull()
    expect(onPickDm).toHaveBeenCalledWith("dm-alice")

    // Keyboard focus (:focus-visible) shows tooltip immediately and hides on Escape/blur.
    focusVisible = true
    fireEvent.focus(aliceItem)
    expect(screen.getByText("Alice")).toBeInTheDocument()
    fireEvent.keyDown(aliceItem, { key: "Escape" })
    expect(screen.queryByText("Alice")).toBeNull()
  })

  it("renders a single uniform-stroke SVG grabber path across expanded and collapsed states", () => {
    const view = render(
      <UserBarPinnedDmsDrawer
        items={SAMPLE_ITEMS}
        snapState="expanded"
        onSnapStateChange={vi.fn()}
        onPickDm={vi.fn()}
      />,
    )

    const expandedPath = view.container.querySelector<SVGPathElement>(
      '[data-slot="community-user-bar-pinned-dms-grabber"] path',
    )
    expect(expandedPath).not.toBeNull()
    const expandedStrokeWidth = expandedPath!.getAttribute("stroke-width")
    const expandedD = expandedPath!.getAttribute("d")

    view.rerender(
      <UserBarPinnedDmsDrawer
        items={SAMPLE_ITEMS}
        snapState="collapsed"
        onSnapStateChange={vi.fn()}
        onPickDm={vi.fn()}
      />,
    )

    const collapsedPath = view.container.querySelector<SVGPathElement>(
      '[data-slot="community-user-bar-pinned-dms-grabber"] path',
    )
    expect(collapsedPath).toBe(expandedPath)
    expect(collapsedPath!.getAttribute("stroke-width")).toBe(expandedStrokeWidth)
    expect(collapsedPath!.getAttribute("d")).not.toBe(expandedD)
  })

  it("does not mount hover tooltips on touch devices", () => {
    hoverMock.capable = false
    const view = render(
      <UserBarPinnedDmsDrawer
        items={SAMPLE_ITEMS}
        snapState="expanded"
        onSnapStateChange={vi.fn()}
        onPickDm={vi.fn()}
      />,
    )

    const aliceItem = view.getByTestId(tid.userBarPinnedDmItem("dm-alice"))
    fireEvent.pointerEnter(aliceItem, { pointerType: "touch" })
    fireEvent.focus(aliceItem)
    act(() => {
      vi.advanceTimersByTime(500)
    })

    expect(screen.queryByText("Alice")).toBeNull()
  })

  it("toggles expanded <-> collapsed via click, swipe down, and swipe up while preserving horizontal scroll drags", () => {
    const onSnapStateChange = vi.fn()
    const onPickDm = vi.fn()

    const view = render(
      <UserBarPinnedDmsDrawer
        items={SAMPLE_ITEMS}
        snapState="expanded"
        onSnapStateChange={onSnapStateChange}
        onPickDm={onPickDm}
      />,
    )

    const handle = view.getByTestId(tid.userBarPinnedDmsToggle)
    expect(handle).toHaveAttribute("aria-expanded", "true")

    // Horizontal drag on the strip must not collapse the drawer.
    const panel = view.container.querySelector<HTMLElement>('[data-slot="community-user-bar-pinned-dms-panel"]')!
    fireEvent.pointerDown(panel, { pointerId: 1, button: 0, pointerType: "touch", clientX: 20, clientY: 100 })
    fireEvent.pointerMove(panel, { pointerId: 1, pointerType: "touch", clientX: 90, clientY: 108 })
    fireEvent.pointerUp(panel, { pointerId: 1, pointerType: "touch", clientX: 90, clientY: 108 })
    expect(onSnapStateChange).not.toHaveBeenCalled()

    // Vertical swipe down on the strip collapses without triggering click on an avatar.
    fireEvent.pointerDown(panel, { pointerId: 2, button: 0, pointerType: "touch", clientX: 40, clientY: 100 })
    fireEvent.pointerMove(panel, { pointerId: 2, pointerType: "touch", clientX: 44, clientY: 132 })
    fireEvent.pointerUp(panel, { pointerId: 2, pointerType: "touch", clientX: 44, clientY: 132 })
    expect(onSnapStateChange).toHaveBeenCalledWith("collapsed")

    // Clicking handle toggles to collapsed.
    onSnapStateChange.mockClear()
    fireEvent.pointerDown(handle, { pointerId: 3, button: 0, pointerType: "mouse", clientX: 50, clientY: 10 })
    fireEvent.pointerUp(handle, { pointerId: 3, pointerType: "mouse", clientX: 50, clientY: 10 })
    fireEvent.click(handle)
    expect(onSnapStateChange).toHaveBeenCalledWith("collapsed")

    // Re-render in collapsed state: single continuous drawer & handle stay mounted while stage becomes inert.
    const drawerBefore = view.getByTestId(tid.userBarPinnedDms)
    const handleBefore = view.getByTestId(tid.userBarPinnedDmsToggle)
    onSnapStateChange.mockClear()
    view.rerender(
      <UserBarPinnedDmsDrawer
        items={SAMPLE_ITEMS}
        snapState="collapsed"
        onSnapStateChange={onSnapStateChange}
        onPickDm={onPickDm}
      />,
    )

    const drawerAfter = view.getByTestId(tid.userBarPinnedDms)
    const tab = view.getByTestId(tid.userBarPinnedDmsToggle)
    expect(drawerAfter).toBe(drawerBefore)
    expect(tab).toBe(handleBefore)
    expect(drawerAfter).toHaveAttribute("data-state", "collapsed")
    expect(tab).toHaveAttribute("aria-expanded", "false")
    const stage = view.container.querySelector('[data-slot="community-user-bar-pinned-dms-stage"]')
    expect(stage).toHaveAttribute("aria-hidden", "true")
    expect(stage).toHaveAttribute("inert")
    expect(view.getByTestId(tid.userBarPinnedDmItem("dm-alice"))).toHaveAttribute("tabindex", "-1")

    // Vertical swipe up on collapsed grabber snaps back to expanded.
    fireEvent.pointerDown(tab, { pointerId: 4, button: 0, pointerType: "touch", clientX: 80, clientY: 200 })
    fireEvent.pointerMove(tab, { pointerId: 4, pointerType: "touch", clientX: 82, clientY: 176 })
    fireEvent.pointerUp(tab, { pointerId: 4, pointerType: "touch", clientX: 82, clientY: 176 })
    expect(onSnapStateChange).toHaveBeenCalledWith("expanded")

    // Click on collapsed grabber also expands cleanly.
    onSnapStateChange.mockClear()
    fireEvent.pointerDown(tab, { pointerId: 5, button: 0, pointerType: "mouse", clientX: 80, clientY: 200 })
    fireEvent.pointerUp(tab, { pointerId: 5, pointerType: "mouse", clientX: 80, clientY: 200 })
    fireEvent.click(tab)
    expect(onSnapStateChange).toHaveBeenCalledWith("expanded")

    // Stale post-drag click suppression expires so a later programmatic/keyboard click still fires.
    onSnapStateChange.mockClear()
    fireEvent.pointerDown(tab, { pointerId: 6, button: 0, pointerType: "mouse", clientX: 80, clientY: 200 })
    fireEvent.pointerMove(tab, { pointerId: 6, pointerType: "mouse", clientX: 80, clientY: 176 })
    fireEvent.pointerUp(tab, { pointerId: 6, pointerType: "mouse", clientX: 80, clientY: 176 })
    expect(onSnapStateChange).toHaveBeenCalledWith("expanded")
    onSnapStateChange.mockClear()
    act(() => {
      vi.advanceTimersByTime(100)
    })
    fireEvent.click(tab)
    expect(onSnapStateChange).toHaveBeenCalledWith("expanded")
  })

  it("renders the top-right help popover only when expanded with no PopoverTitle", () => {
    const onSnapStateChange = vi.fn()
    const view = render(
      <UserBarPinnedDmsDrawer
        items={SAMPLE_ITEMS}
        snapState="expanded"
        onSnapStateChange={onSnapStateChange}
        onPickDm={vi.fn()}
      />,
    )

    expect(view.container.querySelector('[data-slot="community-user-bar-pinned-dms-handle-track"]')).not.toBeNull()
    const helpTrigger = view.getByTestId(tid.userBarPinnedDmsHelp)
    expect(helpTrigger).toHaveAttribute("aria-label", "About pinned direct messages")

    fireEvent.click(helpTrigger)
    expect(onSnapStateChange).not.toHaveBeenCalled()
    const helpContent = screen.getByTestId(tid.userBarPinnedDmsHelpContent)
    expect(helpContent).toHaveTextContent(
      "Shortcuts to your pinned Direct Messages. Pin or unpin conversations in Direct Messages to update this list.",
    )
    expect(helpContent.querySelector('[data-slot="popover-title"]')).toBeNull()

    view.rerender(
      <UserBarPinnedDmsDrawer
        items={SAMPLE_ITEMS}
        snapState="collapsed"
        onSnapStateChange={onSnapStateChange}
        onPickDm={vi.fn()}
      />,
    )
    expect(view.queryByTestId(tid.userBarPinnedDmsHelp)).toBeNull()
  })

  it("maps vertical desktop wheel to horizontal strip scroll with overflow edge fades", () => {
    const view = render(
      <UserBarPinnedDmsDrawer
        items={SAMPLE_ITEMS}
        snapState="expanded"
        onSnapStateChange={vi.fn()}
        onPickDm={vi.fn()}
      />,
    )

    const strip = view.container.querySelector<HTMLElement>('[data-slot="community-user-bar-pinned-dms-strip"]')!
    expect(strip).not.toBeNull()

    // Non-overflowing strip passes vertical wheel through and shows no fade.
    Object.defineProperty(strip, "clientWidth", { configurable: true, value: 240 })
    Object.defineProperty(strip, "scrollWidth", { configurable: true, value: 240 })
    strip.scrollLeft = 0
    fireEvent.scroll(strip)
    expect(strip).toHaveAttribute("data-scroll-fade-x", "none")

    const passthrough = new WheelEvent("wheel", { deltaY: 40, deltaX: 0, cancelable: true })
    strip.dispatchEvent(passthrough)
    expect(passthrough.defaultPrevented).toBe(false)
    expect(strip.scrollLeft).toBe(0)

    // Overflowing strip maps vertical wheel (|deltaY| > |deltaX|) to horizontal scrollLeft and updates fades.
    Object.defineProperty(strip, "scrollWidth", { configurable: true, value: 400 })
    fireEvent.scroll(strip)
    expect(strip).toHaveAttribute("data-scroll-fade-x", "right")

    const scrollMid = new WheelEvent("wheel", { deltaY: 60, deltaX: 10, cancelable: true })
    strip.dispatchEvent(scrollMid)
    expect(scrollMid.defaultPrevented).toBe(true)
    expect(strip.scrollLeft).toBe(60)
    expect(strip).toHaveAttribute("data-scroll-fade-x", "both")

    // Horizontal-dominant wheel is left to native horizontal scroll.
    const horizontalDominant = new WheelEvent("wheel", { deltaY: 8, deltaX: 30, cancelable: true })
    strip.dispatchEvent(horizontalDominant)
    expect(horizontalDominant.defaultPrevented).toBe(false)
    expect(strip.scrollLeft).toBe(60)

    // Scrolling to the end shows only left fade.
    const scrollEnd = new WheelEvent("wheel", { deltaY: 200, deltaX: 0, cancelable: true })
    strip.dispatchEvent(scrollEnd)
    expect(scrollEnd.defaultPrevented).toBe(true)
    expect(strip.scrollLeft).toBe(160)
    expect(strip).toHaveAttribute("data-scroll-fade-x", "left")
  })

  it("yields cleanly when Inbox, Profile, or Update extension opens and restores previous snap state on close", () => {
    const renderUserBar = (
      activeExtension: UserBarExtensionKind,
      snapState: UserBarPinnedDmSnapState,
    ) => (
      <UserBar
        breakpoint="desktop"
        user={USER}
        hasUnread={false}
        inbox={<div>Inbox</div>}
        inboxOpen={activeExtension === "inbox"}
        extension={{
          active: activeExtension,
          inbox: <div>Inbox panel</div>,
          profile: <div>Profile panel</div>,
          update: activeExtension === "update" ? {
            phase: "expanded",
            targetMachineIds: ["m1"],
            acceptedMachineIds: [],
            failedMachineIds: [],
            pendingMachineIds: [],
          } : null,
          updateBadgePhase: null,
          eligibleMachines: [],
          onOpenUpdate: vi.fn(),
          onRequestUpdate: vi.fn(),
          onDismiss: vi.fn(),
        }}
        pinnedDms={{
          items: SAMPLE_ITEMS,
          snapState,
          onSnapStateChange: vi.fn(),
          onPickDm: vi.fn(),
        }}
      />
    )

    const view = render(renderUserBar("none", "expanded"))
    expect(view.getByTestId(tid.userBarPinnedDms)).toHaveAttribute("data-state", "expanded")
    const base = view.container.querySelector('[data-slot="community-user-bar-base"]')
    expect(base).toHaveAttribute("data-pinned-dock-mounted", "true")
    expect(base).toHaveAttribute("data-pinned-dock-joined", "true")

    for (const ext of ["inbox", "profile", "update"] as const) {
      view.rerender(renderUserBar(ext, "expanded"))
      expect(view.queryByTestId(tid.userBarPinnedDms)).toBeNull()
      expect(base).not.toHaveAttribute("data-pinned-dock-mounted")
      expect(base).not.toHaveAttribute("data-pinned-dock-joined")
    }

    // Restores to expanded when extension closes.
    view.rerender(renderUserBar("none", "expanded"))
    expect(view.getByTestId(tid.userBarPinnedDms)).toHaveAttribute("data-state", "expanded")
    expect(base).toHaveAttribute("data-pinned-dock-mounted", "true")
    expect(base).toHaveAttribute("data-pinned-dock-joined", "true")

    // Preserves collapsed state across open/close cycle with continuous dock & unjoined UserBar base.
    view.rerender(renderUserBar("profile", "collapsed"))
    expect(view.queryByTestId(tid.userBarPinnedDms)).toBeNull()
    view.rerender(renderUserBar("none", "collapsed"))
    const collapsedDock = view.getByTestId(tid.userBarPinnedDms)
    expect(collapsedDock).toHaveAttribute("data-state", "collapsed")
    expect(base).toHaveAttribute("data-pinned-dock-mounted", "true")
    expect(base).not.toHaveAttribute("data-pinned-dock-joined")
  })
})

describe("Mobile UserBar base swipe for Pinned DMs drawer", () => {
  function renderMobileBar({
    breakpoint = "mobile",
    snapState = "collapsed",
    items = SAMPLE_ITEMS,
    activeExtension = "none",
    inboxOpening = false,
  }: {
    breakpoint?: "mobile" | "desktop"
    snapState?: UserBarPinnedDmSnapState
    items?: readonly UserBarPinnedDmItem[]
    activeExtension?: UserBarExtensionKind
    inboxOpening?: boolean
  } = {}) {
    const onSnapStateChange = vi.fn()
    const onPickDm = vi.fn()
    const onOpenProfile = vi.fn()
    const onEditProfile = vi.fn()
    const onInboxOpenChange = vi.fn()
    const onOpenUpdate = vi.fn()
    const onDismiss = vi.fn()

    const view = render(
      <UserBar
        breakpoint={breakpoint}
        user={USER}
        hasUnread={false}
        inbox={<div>Inbox</div>}
        inboxOpen={activeExtension === "inbox"}
        inboxOpening={inboxOpening}
        onInboxOpenChange={onInboxOpenChange}
        onOpenProfile={onOpenProfile}
        onEditProfile={onEditProfile}
        extension={{
          active: activeExtension,
          inbox: <div>Inbox panel</div>,
          profile: <div>Profile panel</div>,
          update: activeExtension === "update" ? {
            phase: "expanded",
            targetMachineIds: ["m1"],
            acceptedMachineIds: [],
            failedMachineIds: [],
            pendingMachineIds: [],
          } : null,
          updateBadgePhase: activeExtension === "none" ? "collapsedBadge" : null,
          eligibleMachines: [],
          onOpenUpdate,
          onRequestUpdate: vi.fn(),
          onDismiss,
        }}
        pinnedDms={{
          items,
          snapState,
          onSnapStateChange,
          onPickDm,
        }}
      />,
    )

    const base = view.container.querySelector<HTMLElement>('[data-slot="community-user-bar-base"]')!
    return {
      view,
      base,
      onSnapStateChange,
      onPickDm,
      onOpenProfile,
      onEditProfile,
      onInboxOpenChange,
      onOpenUpdate,
      onDismiss,
    }
  }

  function dispatchPointer(
    target: HTMLElement,
    type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
    {
      clientX = 0,
      clientY = 0,
      pointerId = 1,
      pointerType = "touch",
      isPrimary = true,
      button = 0,
    }: {
      clientX?: number
      clientY?: number
      pointerId?: number
      pointerType?: string
      isPrimary?: boolean
      button?: number
    } = {},
  ) {
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.defineProperties(event, {
      pointerId: { value: pointerId },
      pointerType: { value: pointerType },
      isPrimary: { value: isPrimary },
      button: { value: button },
      clientX: { value: clientX },
      clientY: { value: clientY },
    })
    fireEvent(target, event)
  }

  function swipeElement(
    target: HTMLElement,
    {
      dx = 0,
      dy,
      pointerId = 1,
      pointerType = "touch",
      isPrimary = true,
      emitMove = true,
      emitClick = false,
      holdMs = 0,
    }: {
      dx?: number
      dy: number
      pointerId?: number
      pointerType?: string
      isPrimary?: boolean
      emitMove?: boolean
      emitClick?: boolean
      holdMs?: number
    },
  ) {
    const startX = 120
    const startY = 500
    const baseInit = {
      pointerId,
      pointerType,
      isPrimary,
      button: 0,
    }
    dispatchPointer(target, "pointerdown", { ...baseInit, clientX: startX, clientY: startY })
    if (emitMove) {
      dispatchPointer(target, "pointermove", { ...baseInit, clientX: startX + dx, clientY: startY + dy })
    }
    if (holdMs > 0) {
      act(() => {
        vi.advanceTimersByTime(holdMs)
      })
    }
    dispatchPointer(target, "pointerup", { ...baseInit, clientX: startX + dx, clientY: startY + dy })
    if (emitClick) {
      fireEvent.click(target)
    }
  }

  it("enforces exact expand/collapse thresholds, vertical dominance (> 1.25x), and directional no-ops", () => {
    expect(resolveUserBarPinnedDmsSwipeTarget({ dx: 0, dy: -16, snapState: "collapsed" })).toBe("expanded")
    expect(resolveUserBarPinnedDmsSwipeTarget({ dx: 0, dy: -15, snapState: "collapsed" })).toBeNull()
    expect(resolveUserBarPinnedDmsSwipeTarget({ dx: 0, dy: 18, snapState: "expanded" })).toBe("collapsed")
    expect(resolveUserBarPinnedDmsSwipeTarget({ dx: 0, dy: 17, snapState: "expanded" })).toBeNull()

    expect(resolveUserBarPinnedDmsSwipeTarget({ dx: 16, dy: -20, snapState: "collapsed" })).toBeNull()
    expect(resolveUserBarPinnedDmsSwipeTarget({ dx: 15, dy: -20, snapState: "collapsed" })).toBe("expanded")
    expect(resolveUserBarPinnedDmsSwipeTarget({ dx: 14, dy: 18, snapState: "expanded" })).toBe("collapsed")
    expect(resolveUserBarPinnedDmsSwipeTarget({ dx: 15, dy: 18, snapState: "expanded" })).toBeNull()

    expect(resolveUserBarPinnedDmsSwipeTarget({ dx: 0, dy: -24, snapState: "expanded" })).toBeNull()
    expect(resolveUserBarPinnedDmsSwipeTarget({ dx: 0, dy: 24, snapState: "collapsed" })).toBeNull()
  })

  it.each([
    "blank",
    "name",
    "avatar",
    "update",
    "inbox",
    "settings",
  ] as const)("expands from collapsed and collapses from expanded on touch swipe from %s while suppressing trailing click", (spot) => {
    const getTarget = (ctx: ReturnType<typeof renderMobileBar>) => {
      switch (spot) {
        case "blank":
          return ctx.base
        case "name":
          return ctx.view.getByTestId(tid.userBarName)
        case "avatar":
          return ctx.view.getByRole("button", { name: "Open profile" })
        case "update":
          return ctx.view.getByTestId(tid.daemonUpdateBadge)
        case "inbox":
          return ctx.view.getByTestId(tid.inboxTrigger)
        case "settings":
          return ctx.view.getByTestId(tid.userSettingsOpen)
      }
    }

    const collapsedCtx = renderMobileBar({ snapState: "collapsed" })
    swipeElement(getTarget(collapsedCtx), { dy: -20, dx: 4, pointerId: 10, emitClick: true })
    expect(collapsedCtx.onSnapStateChange).toHaveBeenCalledExactlyOnceWith("expanded")
    expect(collapsedCtx.onOpenProfile).not.toHaveBeenCalled()
    expect(collapsedCtx.onOpenUpdate).not.toHaveBeenCalled()
    expect(collapsedCtx.onInboxOpenChange).not.toHaveBeenCalled()
    expect(collapsedCtx.onEditProfile).not.toHaveBeenCalled()
    collapsedCtx.view.unmount()

    const expandedCtx = renderMobileBar({ snapState: "expanded" })
    swipeElement(getTarget(expandedCtx), { dy: 22, dx: -5, pointerId: 11, emitClick: true })
    expect(expandedCtx.onSnapStateChange).toHaveBeenCalledExactlyOnceWith("collapsed")
    expect(expandedCtx.onOpenProfile).not.toHaveBeenCalled()
    expect(expandedCtx.onOpenUpdate).not.toHaveBeenCalled()
    expect(expandedCtx.onInboxOpenChange).not.toHaveBeenCalled()
    expect(expandedCtx.onEditProfile).not.toHaveBeenCalled()
    expandedCtx.view.unmount()
  })

  it("suppresses trailing click after slow held swipe and fast flick, prevents double-toggle, and resets cleanly for next tap or keyboard activation", () => {
    const ctx = renderMobileBar({ snapState: "collapsed" })
    const avatar = ctx.view.getByRole("button", { name: "Open profile" })
    const settings = ctx.view.getByTestId(tid.userSettingsOpen)
    const inbox = ctx.view.getByTestId(tid.inboxTrigger)

    // Slow held swipe (> 400ms between trigger in pointermove and pointerup) still suppresses trailing click.
    swipeElement(avatar, { dy: -24, pointerId: 1, holdMs: 650, emitClick: true })
    expect(ctx.onSnapStateChange).toHaveBeenCalledExactlyOnceWith("expanded")
    expect(ctx.onOpenProfile).not.toHaveBeenCalled()

    // Fast flick (pointerdown -> pointerup with no intermediate pointermove) triggers and suppresses trailing click.
    ctx.onSnapStateChange.mockClear()
    swipeElement(settings, { dy: -20, pointerId: 2, emitMove: false, emitClick: true })
    expect(ctx.onSnapStateChange).toHaveBeenCalledExactlyOnceWith("expanded")
    expect(ctx.onEditProfile).not.toHaveBeenCalled()

    // Single continuous drag crossing expand threshold then reversing downward cannot double-toggle.
    ctx.onSnapStateChange.mockClear()
    dispatchPointer(inbox, "pointerdown", { pointerId: 3, pointerType: "touch", clientX: 120, clientY: 500 })
    dispatchPointer(inbox, "pointermove", { pointerId: 3, pointerType: "touch", clientX: 120, clientY: 478 })
    dispatchPointer(inbox, "pointermove", { pointerId: 3, pointerType: "touch", clientX: 120, clientY: 540 })
    dispatchPointer(inbox, "pointerup", { pointerId: 3, pointerType: "touch", clientX: 120, clientY: 540 })
    fireEvent.click(inbox)
    expect(ctx.onSnapStateChange).toHaveBeenCalledExactlyOnceWith("expanded")
    expect(ctx.onInboxOpenChange).not.toHaveBeenCalled()

    // When browser emits no trailing click after swipe, the very next normal touch tap fires immediately.
    ctx.onSnapStateChange.mockClear()
    swipeElement(avatar, { dy: -20, pointerId: 4, emitClick: false })
    expect(ctx.onSnapStateChange).toHaveBeenCalledExactlyOnceWith("expanded")
    act(() => {
      vi.advanceTimersByTime(10)
    })
    dispatchPointer(avatar, "pointerdown", { pointerId: 5, pointerType: "touch", clientX: 40, clientY: 500 })
    dispatchPointer(avatar, "pointerup", { pointerId: 5, pointerType: "touch", clientX: 40, clientY: 500 })
    fireEvent.click(avatar)
    expect(ctx.onOpenProfile).toHaveBeenCalledOnce()

    // When browser emits no trailing click after swipe, immediate keyboard activation still fires.
    ctx.onSnapStateChange.mockClear()
    swipeElement(settings, { dy: -20, pointerId: 6, emitClick: false })
    expect(ctx.onSnapStateChange).toHaveBeenCalledExactlyOnceWith("expanded")
    fireEvent.keyDown(settings, { key: "Enter" })
    fireEvent.click(settings)
    expect(ctx.onEditProfile).toHaveBeenCalledOnce()

    // Programmatic click without pointerdown/keydown still fires once suppression window expires.
    ctx.onSnapStateChange.mockClear()
    ctx.onInboxOpenChange.mockClear()
    swipeElement(inbox, { dy: -20, pointerId: 7, emitClick: false })
    expect(ctx.onSnapStateChange).toHaveBeenCalledExactlyOnceWith("expanded")
    act(() => {
      vi.advanceTimersByTime(450)
    })
    fireEvent.click(inbox)
    expect(ctx.onInboxOpenChange).toHaveBeenCalledExactlyOnceWith(true)
  })

  it("handles pointercancel, multi-touch, horizontal drags, short jitter, and wrong-direction no-ops without suppressing clicks", () => {
    const ctx = renderMobileBar({ snapState: "collapsed" })
    const settings = ctx.view.getByTestId(tid.userSettingsOpen)
    const avatar = ctx.view.getByRole("button", { name: "Open profile" })

    // pointercancel mid-gesture does not trigger or suppress.
    dispatchPointer(settings, "pointerdown", { pointerId: 1, pointerType: "touch", clientX: 120, clientY: 500 })
    dispatchPointer(settings, "pointermove", { pointerId: 1, pointerType: "touch", clientX: 120, clientY: 490 })
    dispatchPointer(settings, "pointercancel", { pointerId: 1, pointerType: "touch" })
    fireEvent.click(settings)
    expect(ctx.onSnapStateChange).not.toHaveBeenCalled()
    expect(ctx.onEditProfile).toHaveBeenCalledOnce()

    // Secondary touch (isPrimary: false) cancels active tracking so multi-touch never triggers.
    dispatchPointer(avatar, "pointerdown", { pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 120, clientY: 500 })
    dispatchPointer(avatar, "pointerdown", { pointerId: 3, pointerType: "touch", isPrimary: false, clientX: 180, clientY: 500 })
    dispatchPointer(avatar, "pointermove", { pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 120, clientY: 460 })
    dispatchPointer(avatar, "pointerup", { pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 120, clientY: 460 })
    expect(ctx.onSnapStateChange).not.toHaveBeenCalled()

    // Horizontal-dominant drag does not trigger or suppress click.
    ctx.onOpenProfile.mockClear()
    swipeElement(avatar, { dx: 40, dy: -20, pointerId: 4, emitClick: true })
    expect(ctx.onSnapStateChange).not.toHaveBeenCalled()
    expect(ctx.onOpenProfile).toHaveBeenCalledOnce()

    // Short vertical jitter does not trigger or suppress click.
    ctx.onOpenProfile.mockClear()
    swipeElement(avatar, { dx: 0, dy: -10, pointerId: 5, emitClick: true })
    expect(ctx.onSnapStateChange).not.toHaveBeenCalled()
    expect(ctx.onOpenProfile).toHaveBeenCalledOnce()

    // Wrong-direction swipe (swipe down when already collapsed) is a no-op and does not suppress click.
    ctx.onEditProfile.mockClear()
    swipeElement(settings, { dy: 28, pointerId: 6, emitClick: true })
    expect(ctx.onSnapStateChange).not.toHaveBeenCalled()
    expect(ctx.onEditProfile).toHaveBeenCalledOnce()
    ctx.view.unmount()

    // Wrong-direction swipe (swipe up when already expanded) is a no-op and does not suppress click.
    const expandedCtx = renderMobileBar({ snapState: "expanded" })
    const expandedSettings = expandedCtx.view.getByTestId(tid.userSettingsOpen)
    swipeElement(expandedSettings, { dy: -28, pointerId: 7, emitClick: true })
    expect(expandedCtx.onSnapStateChange).not.toHaveBeenCalled()
    expect(expandedCtx.onEditProfile).toHaveBeenCalledOnce()
  })

  it("keeps desktop and mouse pointers completely unaffected and scopes touch-pan-x strictly to mobile with hasPinnedDock", () => {
    // Desktop: no touch-pan-x, neither touch nor mouse vertical drag triggers or suppresses clicks.
    const desktopCtx = renderMobileBar({ breakpoint: "desktop", snapState: "collapsed" })
    const desktopSettings = desktopCtx.view.getByTestId(tid.userSettingsOpen)
    expect(desktopCtx.base).not.toHaveClass("touch-pan-x")
    swipeElement(desktopSettings, { dy: -28, pointerId: 1, pointerType: "touch", emitClick: true })
    swipeElement(desktopSettings, { dy: -28, pointerId: 2, pointerType: "mouse", emitClick: true })
    expect(desktopCtx.onSnapStateChange).not.toHaveBeenCalled()
    expect(desktopCtx.onEditProfile).toHaveBeenCalledTimes(2)
    desktopCtx.view.unmount()

    // Mobile with hasPinnedDock: touch-pan-x present in both collapsed and expanded, mouse drag ignored.
    const mobileCtx = renderMobileBar({ breakpoint: "mobile", snapState: "collapsed" })
    const mobileSettings = mobileCtx.view.getByTestId(tid.userSettingsOpen)
    expect(mobileCtx.base).toHaveClass("touch-pan-x")
    swipeElement(mobileSettings, { dy: -28, pointerId: 3, pointerType: "mouse", emitClick: true })
    expect(mobileCtx.onSnapStateChange).not.toHaveBeenCalled()
    expect(mobileCtx.onEditProfile).toHaveBeenCalledOnce()
    mobileCtx.view.unmount()

    const mobileExpandedCtx = renderMobileBar({ breakpoint: "mobile", snapState: "expanded" })
    expect(mobileExpandedCtx.base).toHaveClass("touch-pan-x")
    mobileExpandedCtx.view.unmount()

    // Mobile with zero pinned items: no touch-pan-x and no swipe.
    const emptyCtx = renderMobileBar({ breakpoint: "mobile", snapState: "collapsed", items: [] })
    expect(emptyCtx.base).not.toHaveClass("touch-pan-x")
    swipeElement(emptyCtx.base, { dy: -28, pointerId: 4 })
    expect(emptyCtx.onSnapStateChange).not.toHaveBeenCalled()
    emptyCtx.view.unmount()

    // Mobile with open extension (Inbox, Profile, Update) or inboxOpening: no touch-pan-x and extension dismissal intact.
    for (const activeExtension of ["inbox", "profile", "update"] as const) {
      const extCtx = renderMobileBar({ breakpoint: "mobile", snapState: "collapsed", activeExtension })
      expect(extCtx.base).not.toHaveClass("touch-pan-x")
      const avatar = extCtx.view.getByRole("button", { name: "Open profile" })
      swipeElement(avatar, { dy: -28, pointerId: 5, emitClick: true })
      expect(extCtx.onSnapStateChange).not.toHaveBeenCalled()
      expect(extCtx.onDismiss).toHaveBeenCalledOnce()
      expect(extCtx.onOpenProfile).not.toHaveBeenCalled()
      extCtx.view.unmount()
    }

    const openingCtx = renderMobileBar({ breakpoint: "mobile", snapState: "collapsed", inboxOpening: true })
    expect(openingCtx.base).not.toHaveClass("touch-pan-x")
    const openingAvatar = openingCtx.view.getByRole("button", { name: "Open profile" })
    swipeElement(openingAvatar, { dy: -28, pointerId: 6, emitClick: true })
    expect(openingCtx.onSnapStateChange).not.toHaveBeenCalled()
    expect(openingCtx.onInboxOpenChange).toHaveBeenCalledExactlyOnceWith(false)
    expect(openingCtx.onOpenProfile).not.toHaveBeenCalled()
  })

  it("keeps normal mobile taps, grabber swipe/click, and strip swipe intact alongside base swipe", () => {
    const ctx = renderMobileBar({ breakpoint: "mobile", snapState: "expanded" })
    const handle = ctx.view.getByTestId(tid.userBarPinnedDmsToggle)
    const panel = ctx.view.container.querySelector<HTMLElement>('[data-slot="community-user-bar-pinned-dms-panel"]')!
    const avatar = ctx.view.getByRole("button", { name: "Open profile" })
    const name = ctx.view.getByTestId(tid.userBarName)
    const update = ctx.view.getByTestId(tid.daemonUpdateBadge)
    const inbox = ctx.view.getByTestId(tid.inboxTrigger)
    const settings = ctx.view.getByTestId(tid.userSettingsOpen)

    // Normal taps fire all interactive controls.
    fireEvent.click(avatar)
    fireEvent.click(name)
    fireEvent.click(update)
    fireEvent.click(inbox)
    fireEvent.click(settings)
    expect(ctx.onOpenProfile).toHaveBeenCalledTimes(2)
    expect(ctx.onOpenUpdate).toHaveBeenCalledOnce()
    expect(ctx.onInboxOpenChange).toHaveBeenCalledExactlyOnceWith(true)
    expect(ctx.onEditProfile).toHaveBeenCalledOnce()

    // Strip vertical swipe still collapses without interfering with base swipe.
    swipeElement(panel, { dy: 30, dx: 4, pointerId: 20 })
    expect(ctx.onSnapStateChange).toHaveBeenCalledExactlyOnceWith("collapsed")

    // Grabber tap still toggles cleanly.
    ctx.onSnapStateChange.mockClear()
    dispatchPointer(handle, "pointerdown", { pointerId: 21, pointerType: "touch", clientX: 120, clientY: 440 })
    dispatchPointer(handle, "pointerup", { pointerId: 21, pointerType: "touch", clientX: 120, clientY: 440 })
    fireEvent.click(handle)
    expect(ctx.onSnapStateChange).toHaveBeenCalledExactlyOnceWith("collapsed")
  })
})
