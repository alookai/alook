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
})
