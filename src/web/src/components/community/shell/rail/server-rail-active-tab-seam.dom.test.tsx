import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { TooltipProvider } from "@/components/ui/tooltip"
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
              onHome={vi.fn()}
              onServer={vi.fn()}
              onServerNavigate={vi.fn()}
            />
          </div>
        </TooltipProvider>
      </CommunityTestProvider>
    )

    const view = render(renderRail("dm"))
    const nav = view.container.querySelector<HTMLElement>('[data-alook="server-rail"]')!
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

    // Switching to a server removes data-flush-top so app-surface keeps its rounded top-left corner.
    view.rerender(renderRail("server", "s1"))
    const serverBox = nav.querySelector<HTMLElement>('[data-rail-active-tab-target="server"] [data-rail-active-tab-box]')!
    vi.spyOn(serverBox, "getBoundingClientRect").mockReturnValue(rect(80, 8, 40, 40))
    act(() => {
      window.dispatchEvent(new Event("resize"))
    })

    const serverTab = nav.querySelector<HTMLElement>('[data-slot="community-server-rail-active-tab"]')!
    expect(serverTab).not.toHaveAttribute("data-flush-top")
    expect(serverTab.querySelector(".alook-rail-active-tab-top-bridge")).toBeNull()
    view.unmount()
  })
})
