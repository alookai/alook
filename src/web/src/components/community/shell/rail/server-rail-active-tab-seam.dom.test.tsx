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
    const onThreads = vi.fn()
    const renderRail = (view: "dm" | "threads" | "server", activeServerId = "") => (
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
              onThreads={onThreads}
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
    const threadsBtn = view.getByTestId(tid.serverRailThreads)
    const separator = nav.querySelector<HTMLElement>('[data-slot="separator"]')!
    expect(threadsBtn).toHaveAttribute("href", "/c/me/threads")
    expect(threadsBtn).toHaveAttribute("aria-label", "Workbench")
    expect(threadsBtn).toHaveAttribute("data-slot", "community-server-rail-threads")
    expect(threadsBtn).toHaveClass("rounded-[12px]")
    expect(threadsBtn).not.toHaveClass("bg-primary")
    const idleThreadsIcon = threadsBtn.querySelector("svg.lucide-pointer")!
    expect(idleThreadsIcon).not.toBeNull()
    expect(idleThreadsIcon).toHaveAttribute("fill", "none")
    expect(idleThreadsIcon).not.toHaveAttribute("data-filled")
    expect(homeBtn.compareDocumentPosition(threadsBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(threadsBtn.compareDocumentPosition(separator) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(homeBtn).toHaveAttribute("aria-current", "page")
    expect(homeBtn).toHaveAttribute("data-active", "true")
    expect(threadsBtn).not.toHaveAttribute("aria-current")
    expect(threadsBtn).not.toHaveAttribute("data-active")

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

    fireEvent.click(threadsBtn)
    expect(onThreads).toHaveBeenCalledTimes(1)

    // Switching to Threads activates the Threads icon, deactivates Home, and removes data-flush-top.
    view.rerender(renderRail("threads"))
    const activeThreadsBtn = view.getByTestId(tid.serverRailThreads)
    expect(activeThreadsBtn).toHaveAttribute("data-slot", "community-server-rail-threads")
    expect(activeThreadsBtn).toHaveAttribute("data-active", "true")
    expect(activeThreadsBtn).toHaveAttribute("aria-current", "page")
    expect(activeThreadsBtn).toHaveClass("rounded-[12px]", "text-primary", "shadow-inner")
    expect(activeThreadsBtn).not.toHaveClass("bg-primary")
    const activeThreadsIcon = activeThreadsBtn.querySelector("svg.lucide-pointer")!
    expect(activeThreadsIcon).not.toBeNull()
    expect(activeThreadsIcon).toHaveAttribute("fill", "currentColor")
    expect(activeThreadsIcon).toHaveAttribute("data-filled", "true")
    expect(view.getByTestId(tid.homeButton)).not.toHaveAttribute("data-active")
    expect(view.getByTestId(tid.homeButton)).not.toHaveAttribute("aria-current")
    const threadsBox = nav.querySelector<HTMLElement>('[data-rail-active-tab-target="threads"] [data-rail-active-tab-box]')!
    vi.spyOn(threadsBox, "getBoundingClientRect").mockReturnValue(rect(60, 8, 40, 40))
    act(() => {
      window.dispatchEvent(new Event("resize"))
    })

    const threadsTab = nav.querySelector<HTMLElement>('[data-slot="community-server-rail-active-tab"]')!
    expect(threadsTab).not.toHaveAttribute("data-flush-top")
    expect(threadsTab.style.transform).toBe("translateY(56px)")
    expect(threadsTab.querySelectorAll(".alook-rail-active-tab-scoop")).toHaveLength(2)

    fireEvent.click(view.getByTestId(tid.homeButton))
    expect(onHome).toHaveBeenCalledTimes(1)

    // Switching to a server removes data-flush-top so app-surface keeps its rounded top-left corner.
    view.rerender(renderRail("server", "s1"))
    expect(view.getByTestId(tid.serverRailThreads)).not.toHaveAttribute("data-active")
    expect(view.getByTestId(tid.serverRailThreads)).not.toHaveAttribute("aria-current")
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

  it("omits the Threads rail entry when onThreads is not provided and renders it below Home when provided", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const servers = [
      { id: "s1", name: "Alpha", initial: "A", icon: null, active: true, unread: false, mentions: 0 },
    ]
    const renderPreviewRail = (onThreads?: () => void) => (
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <TooltipProvider>
          <ServerRail
            servers={servers}
            folders={[]}
            view="server"
            activeServerId="s1"
            bottomInset={0}
            onHome={vi.fn()}
            onThreads={onThreads}
            onServer={vi.fn()}
            onServerNavigate={vi.fn()}
          />
        </TooltipProvider>
      </CommunityTestProvider>
    )

    const view = render(renderPreviewRail(undefined))
    expect(view.getByTestId(tid.homeButton)).toBeInTheDocument()
    expect(view.queryByTestId(tid.serverRailThreads)).toBeNull()

    const onThreads = vi.fn()
    view.rerender(renderPreviewRail(onThreads))
    const homeBtn = view.getByTestId(tid.homeButton)
    const threadsBtn = view.getByTestId(tid.serverRailThreads)
    const separator = view.container.querySelector<HTMLElement>('[data-slot="separator"]')!
    expect(homeBtn.compareDocumentPosition(threadsBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(threadsBtn.compareDocumentPosition(separator) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(threadsBtn)
    expect(onThreads).toHaveBeenCalledTimes(1)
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
              onThreads={vi.fn()}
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
