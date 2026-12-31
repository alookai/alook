import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { tid } from "@/lib/community/testids"
import { ServerRail } from "./server-rail"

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

describe("ServerRail active tab seam ownership", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("omits overhanging top-bridge elements and sets data-flush-top only when Home is active and visible", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const servers = [
      { id: "s1", name: "Alpha", initial: "A", icon: null, active: false, unread: false, mentions: 0 },
    ]

    const onHome = vi.fn()
    const renderRail = (view: "dm" | "server", activeServerId = "") => (
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <TooltipProvider>
          <div data-community-rail="">
            <ServerRail
              servers={servers.map((s) => ({ ...s, active: view === "server" && s.id === activeServerId }))}
              folders={[]}
              view={view}
              activeServerId={activeServerId}
              bottomInset={0}
              onHome={onHome}
              onServer={vi.fn()}
              onServerNavigate={vi.fn()}
            />
          </div>
        </TooltipProvider>
      </CommunityTestProvider>
    )

    const view = render(renderRail("dm"))
    const nav = view.container.querySelector<HTMLElement>('[data-alook="server-rail"]')!
    const homeBtn = view.getByTestId(tid.homeButton)
    const separator = nav.querySelector<HTMLElement>('[data-slot="community-server-rail-spacer"]')!
    expect(view.queryByTestId(tid.serverRailThreads)).toBeNull()
    expect(homeBtn.compareDocumentPosition(separator) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(homeBtn).toHaveAttribute("aria-current", "page")
    expect(homeBtn).toHaveAttribute("data-active", "true")

    const homeBox = nav.querySelector<HTMLElement>('[data-rail-active-tab-target="home"] [data-rail-active-tab-box]')!
    vi.spyOn(nav, "getBoundingClientRect").mockReturnValue(rect(0, 0, 56, 600))
    vi.spyOn(homeBox, "getBoundingClientRect").mockReturnValue(rect(12, 8, 40, 40))

    act(() => {
      window.dispatchEvent(new Event("resize"))
    })

    const homeTab = nav.querySelector<HTMLElement>('[data-slot="community-server-rail-active-tab"]')!
    expect(homeTab).not.toBeNull()
    expect(homeTab).toHaveAttribute("data-flush-top", "true")
    expect(homeTab.querySelector(".alook-rail-active-tab-top-bridge")).toBeNull()
    expect(homeTab.querySelectorAll(".alook-rail-active-tab-scoop")).toHaveLength(2)

    fireEvent.click(homeBtn)
    expect(onHome).toHaveBeenCalledTimes(1)

    // Switching to a server removes data-flush-top so app-surface keeps its rounded top-left corner.
    view.rerender(renderRail("server", "s1"))
    expect(view.getByTestId(tid.homeButton)).not.toHaveAttribute("data-active")
    expect(view.getByTestId(tid.homeButton)).not.toHaveAttribute("aria-current")
    const serverBox = nav.querySelector<HTMLElement>('[data-rail-active-tab-target="server"] [data-rail-active-tab-box]')!
    vi.spyOn(serverBox, "getBoundingClientRect").mockReturnValue(rect(120, 8, 40, 40))
    act(() => {
      window.dispatchEvent(new Event("resize"))
    })

    const serverTab = nav.querySelector<HTMLElement>('[data-slot="community-server-rail-active-tab"]')!
    expect(serverTab).not.toHaveAttribute("data-flush-top")
    expect(serverTab.querySelector(".alook-rail-active-tab-top-bridge")).toBeNull()
    view.unmount()
  })

  it("resyncs the flush-top Home active tab immediately on alook:geometry-change without ResizeObserver firing", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const servers = [
      { id: "s1", name: "Alpha", initial: "A", icon: null, active: false, unread: false, mentions: 0 },
    ]

    const view = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <TooltipProvider>
          <div data-community-rail="">
            <ServerRail
              servers={servers}
              folders={[]}
              view="dm"
              activeServerId=""
              bottomInset={0}
              onHome={vi.fn()}
              onServer={vi.fn()}
              onServerNavigate={vi.fn()}
            />
          </div>
        </TooltipProvider>
      </CommunityTestProvider>,
    )

    const nav = view.container.querySelector<HTMLElement>('[data-alook="server-rail"]')!
    const homeBox = nav.querySelector<HTMLElement>('[data-rail-active-tab-target="home"] [data-rail-active-tab-box]')!
    let homeTop = 12
    vi.spyOn(nav, "getBoundingClientRect").mockReturnValue(rect(0, 0, 56, 600))
    vi.spyOn(homeBox, "getBoundingClientRect").mockImplementation(() => rect(homeTop, 8, 40, 40))

    act(() => {
      window.dispatchEvent(new Event("alook:geometry-change"))
    })

    const homeTab = nav.querySelector<HTMLElement>('[data-slot="community-server-rail-active-tab"]')!
    expect(homeTab).toHaveAttribute("data-flush-top", "true")
    expect(homeTab.style.transform).toBe("translateY(8px)")

    // Frameless desktop chrome lowers ServerRail padding-top from 12px to 8px without resizing nav.
    homeTop = 8
    act(() => {
      window.dispatchEvent(new Event("alook:geometry-change"))
    })
    expect(homeTab.style.transform).toBe("translateY(4px)")

    view.unmount()
  })
})
