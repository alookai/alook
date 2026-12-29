import { useRef } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { useServerRailActiveTab, type RailActiveTabGeometry } from "./use-server-rail-active-tab"

function rect(top: number, left: number, width: number, height: number): DOMRect {
  return {
    top,
    left,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect
}

describe("useServerRailActiveTab", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("clamps the active tab to the folder header while an expanding drawer still clips the child server", () => {
    let latest: RailActiveTabGeometry | null = null

    function Harness({ expanded }: { expanded: boolean }) {
      const navRef = useRef<HTMLElement>(null)
      const scrollRef = useRef<HTMLDivElement>(null)
      latest = useServerRailActiveTab({
        navRef,
        scrollRef,
        activeKey: "s1",
        layoutKey: expanded ? "f1:1:1" : ":1:1",
      })
      return (
        <nav ref={navRef} data-testid="nav">
          <div ref={scrollRef} data-testid="scroll">
            <div data-slot="community-rail-folder-surface">
              <div data-rail-active-tab-target={!expanded ? "folder" : undefined}>
                <div data-rail-drag-preview="" data-testid="folder-header" />
              </div>
              <div data-rail-folder-drawer="" data-testid="drawer">
                <div data-rail-active-tab-target={expanded ? "server" : undefined}>
                  <div data-rail-drag-preview="" data-testid="child-server" />
                </div>
              </div>
            </div>
          </div>
        </nav>
      )
    }

    const view = render(<Harness expanded={false} />)
    const nav = view.getByTestId("nav")
    const scroll = view.getByTestId("scroll")
    const folderHeader = view.getByTestId("folder-header")
    const drawer = view.getByTestId("drawer")
    const childServer = view.getByTestId("child-server")

    vi.spyOn(nav, "getBoundingClientRect").mockReturnValue(rect(0, 0, 56, 600))
    vi.spyOn(scroll, "getBoundingClientRect").mockReturnValue(rect(60, 0, 56, 540))
    vi.spyOn(folderHeader, "getBoundingClientRect").mockReturnValue(rect(100, 8, 40, 40))
    // Drawer starts at height 0 while child server is laid out below it
    vi.spyOn(drawer, "getBoundingClientRect").mockReturnValue(rect(140, 0, 56, 0))
    vi.spyOn(childServer, "getBoundingClientRect").mockReturnValue(rect(148, 8, 40, 40))

    // Initial sync while collapsed
    act(() => {
      window.dispatchEvent(new Event("resize"))
    })
    expect(latest).toMatchObject({ top: 96, height: 48, visible: true })

    // Expanding folder: drawer is still 0px tall on frame 0 so active tab stays clamped at folder header (96px), never disappears
    view.rerender(<Harness expanded={true} />)
    expect(latest).not.toBeNull()
    expect(latest).toMatchObject({ top: 96, height: 48, visible: true, animate: false })

    // Once drawer finishes expanding, child server is fully revealed at 148px → tab lands at 144px
    vi.spyOn(drawer, "getBoundingClientRect").mockReturnValue(rect(140, 0, 56, 56))
    act(() => {
      window.dispatchEvent(new Event("resize"))
    })
    expect(latest).toMatchObject({ top: 144, height: 48, visible: true })

    // Collapsing folder glides back up onto the folder icon using the fast folder transition
    view.rerender(<Harness expanded={false} />)
    expect(latest).toMatchObject({
      top: 96,
      height: 48,
      visible: true,
      animate: true,
      folderTransition: true,
    })
  })

  it("measures the untransformed active-tab box instead of a hover-lifted or pressed drag preview", () => {
    let latest: RailActiveTabGeometry | null = null

    function Harness({ activeId }: { activeId: "s1" | "s2" }) {
      const navRef = useRef<HTMLElement>(null)
      const scrollRef = useRef<HTMLDivElement>(null)
      latest = useServerRailActiveTab({
        navRef,
        scrollRef,
        activeKey: activeId,
      })
      return (
        <nav ref={navRef} data-testid="nav">
          <div ref={scrollRef} data-testid="scroll">
            <div data-rail-active-tab-target={activeId === "s1" ? "server" : undefined}>
              <div data-rail-active-tab-box="" data-testid="box-s1">
                <a data-testid="community-server-icon-s1">
                  <div data-rail-drag-preview="" data-testid="preview-s1" />
                </a>
              </div>
            </div>
            <div data-rail-active-tab-target={activeId === "s2" ? "server" : undefined}>
              <div data-rail-active-tab-box="" data-testid="box-s2">
                <a data-testid="community-server-icon-s2">
                  <div data-rail-drag-preview="" data-testid="preview-s2" />
                </a>
              </div>
            </div>
          </div>
        </nav>
      )
    }

    const view = render(<Harness activeId="s1" />)
    const nav = view.getByTestId("nav")
    const scroll = view.getByTestId("scroll")
    const box1 = view.getByTestId("box-s1")
    const preview1 = view.getByTestId("preview-s1")
    const box2 = view.getByTestId("box-s2")
    const preview2 = view.getByTestId("preview-s2")

    vi.spyOn(nav, "getBoundingClientRect").mockReturnValue(rect(0, 0, 56, 600))
    vi.spyOn(scroll, "getBoundingClientRect").mockReturnValue(rect(60, 0, 56, 540))
    vi.spyOn(box1, "getBoundingClientRect").mockReturnValue(rect(72, 8, 40, 40))
    vi.spyOn(preview1, "getBoundingClientRect").mockReturnValue(rect(72, 8, 40, 40))
    // Simulate desktop mouse hover lift (-1px) still mid-transition when clicking s2
    vi.spyOn(box2, "getBoundingClientRect").mockReturnValue(rect(120, 8, 40, 40))
    vi.spyOn(preview2, "getBoundingClientRect").mockReturnValue(rect(119, 8, 40, 40))

    act(() => {
      window.dispatchEvent(new Event("resize"))
    })
    expect(latest).toMatchObject({ top: 68, left: 4, height: 48, visible: true })

    // Switching to s2 must land at 116px (120 - 4), not 115px (119 - 4)
    view.rerender(<Harness activeId="s2" />)
    expect(latest).toMatchObject({ top: 116, left: 4, height: 48, visible: true, animate: true })

    // Even if preview2 is pressed downward (+1.5px) on pointerdown, layout sync stays anchored at 116px
    // without cancelling the in-flight active-tab glide transition.
    vi.spyOn(preview2, "getBoundingClientRect").mockReturnValue(rect(121.5, 8, 40, 40))
    act(() => {
      window.dispatchEvent(new Event("resize"))
    })
    expect(latest).toMatchObject({ top: 116, left: 4, height: 48, visible: true, animate: true })
  })

  it("normalizes active-tab geometry back to local CSS pixels inside transform-scaled ancestors", () => {
    let latest: RailActiveTabGeometry | null = null

    function Harness({ active }: { active: "home" | "s1" }) {
      const navRef = useRef<HTMLElement>(null)
      const scrollRef = useRef<HTMLDivElement>(null)
      latest = useServerRailActiveTab({
        navRef,
        scrollRef,
        activeKey: active,
      })
      return (
        <nav ref={navRef} data-testid="nav">
          <div data-rail-active-tab-target={active === "home" ? "home" : undefined}>
            <div data-rail-active-tab-box="" data-testid="box-home" />
          </div>
          <div ref={scrollRef} data-testid="scroll">
            <div data-rail-active-tab-target={active === "s1" ? "server" : undefined}>
              <div data-rail-active-tab-box="" data-testid="box-s1" />
            </div>
          </div>
        </nav>
      )
    }

    const view = render(<Harness active="s1" />)
    const nav = view.getByTestId("nav")
    const scroll = view.getByTestId("scroll")
    const boxHome = view.getByTestId("box-home")
    const boxServer = view.getByTestId("box-s1")

    Object.defineProperty(nav, "offsetWidth", { configurable: true, value: 56 })
    Object.defineProperty(nav, "offsetHeight", { configurable: true, value: 660 })

    const applyScale = (scale: number) => {
      const originTop = 240
      const originLeft = 24
      vi.spyOn(nav, "getBoundingClientRect").mockReturnValue(rect(originTop, originLeft, 56 * scale, 660 * scale))
      vi.spyOn(scroll, "getBoundingClientRect").mockReturnValue(rect(originTop + 60 * scale, originLeft, 56 * scale, 600 * scale))
      vi.spyOn(boxHome, "getBoundingClientRect").mockReturnValue(rect(originTop + 12 * scale, originLeft + 8 * scale, 40 * scale, 40 * scale))
      vi.spyOn(boxServer, "getBoundingClientRect").mockReturnValue(rect(originTop + 72 * scale, originLeft + 8 * scale, 40 * scale, 40 * scale))
    }

    // Simulate mobile landing feature stage (342 / 1120 ≈ 0.305x):
    // without scale normalization this used to squash onto Home at top≈18, height≈20.
    applyScale(0.305)
    act(() => {
      window.dispatchEvent(new Event("resize"))
    })
    expect(latest).toMatchObject({ top: 68, left: 4, height: 48, flushTop: false, visible: true })

    // Combined stage scale + camera zoom (0.305 * 1.6 = 0.488x) stays locked in local CSS coordinates.
    applyScale(0.305 * 1.6)
    act(() => {
      window.dispatchEvent(new Event("resize"))
    })
    expect(latest).toMatchObject({ top: 68, left: 4, height: 48, flushTop: false, visible: true })

    // Home active (e.g. Free and local / Persistent Memory tabs) also keeps full 48px height when scaled.
    applyScale(0.305)
    view.rerender(<Harness active="home" />)
    expect(latest).toMatchObject({ top: 8, left: 4, height: 48, flushTop: true, visible: true })
  })

  it("tracks active servers analytically with folderTransition during GPU folder motion without rAF polling", () => {
    let latest: RailActiveTabGeometry | null = null

    function Harness({
      offset,
      motionActive,
      layoutKey,
    }: {
      offset: number
      motionActive: boolean
      layoutKey: string
    }) {
      const navRef = useRef<HTMLElement>(null)
      const scrollRef = useRef<HTMLDivElement>(null)
      latest = useServerRailActiveTab({
        navRef,
        scrollRef,
        activeKey: "s-below",
        layoutKey,
        activeEntityOffset: offset,
        folderMotionActive: motionActive,
      })
      return (
        <nav ref={navRef} data-testid="nav">
          <div ref={scrollRef} data-testid="scroll">
            <div data-rail-active-tab-target="server">
              <div data-rail-active-tab-box="" data-testid="box-below" />
            </div>
          </div>
        </nav>
      )
    }

    const view = render(<Harness offset={96} motionActive={false} layoutKey=":4:1:96" />)
    const nav = view.getByTestId("nav")
    const scroll = view.getByTestId("scroll")
    const boxBelow = view.getByTestId("box-below")

    const navRectSpy = vi.spyOn(nav, "getBoundingClientRect").mockReturnValue(rect(0, 0, 56, 600))
    const scrollRectSpy = vi.spyOn(scroll, "getBoundingClientRect").mockReturnValue(rect(117, 0, 56, 360))
    const boxRectSpy = vi.spyOn(boxBelow, "getBoundingClientRect").mockReturnValue(rect(221, 8, 40, 40))

    act(() => {
      window.dispatchEvent(new Event("resize"))
    })
    expect(latest).toMatchObject({ top: 217, left: 4, height: 48, visible: true, animate: false })

    // On frame 0 of folder expand, boxBelow is still mid-transition at 221px in DOM,
    // yet analytical offset (248px) immediately targets 117 + 8 + 248 - 4 = 369px with
    // folderTransition and zero synchronous DOM geometry reads (no forced layout).
    navRectSpy.mockClear()
    scrollRectSpy.mockClear()
    boxRectSpy.mockClear()
    view.rerender(<Harness offset={248} motionActive={true} layoutKey="f1:4:1:248" />)
    expect(navRectSpy).not.toHaveBeenCalled()
    expect(scrollRectSpy).not.toHaveBeenCalled()
    expect(boxRectSpy).not.toHaveBeenCalled()
    expect(latest).toMatchObject({
      top: 369,
      left: 4,
      height: 48,
      visible: true,
      animate: true,
      folderTransition: true,
    })

    // Scrolling updates cachedScrollTop and keeps analytical position aligned.
    scroll.scrollTop = 20
    act(() => {
      scroll.dispatchEvent(new Event("scroll"))
    })
    expect(latest).toMatchObject({ top: 349, left: 4, height: 48, visible: true })

    // Initial mount with folderMotionActive=true seeds cachedNavGeometry via the cold analytical path.
    view.unmount()
    const coldView = render(<Harness offset={96} motionActive={true} layoutKey="f1:4:1:96" />)
    const coldNav = coldView.getByTestId("nav")
    const coldScroll = coldView.getByTestId("scroll")
    const coldBox = coldView.getByTestId("box-below")
    vi.spyOn(coldNav, "getBoundingClientRect").mockReturnValue(rect(0, 0, 56, 600))
    vi.spyOn(coldScroll, "getBoundingClientRect").mockReturnValue(rect(117, 0, 56, 360))
    vi.spyOn(coldBox, "getBoundingClientRect").mockReturnValue(rect(221, 8, 40, 40))
    act(() => {
      window.dispatchEvent(new Event("resize"))
    })
    expect(latest).toMatchObject({ top: 217, left: 4, height: 48, visible: true })
  })
})
