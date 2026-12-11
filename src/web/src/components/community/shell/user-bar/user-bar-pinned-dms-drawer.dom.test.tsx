import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { UserBar } from "./user-bar"
import { UserBarPinnedDmsDrawer } from "./user-bar-pinned-dms-drawer"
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
