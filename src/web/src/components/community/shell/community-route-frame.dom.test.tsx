import { createElement, memo, useEffect, type ReactNode } from "react"
import { renderToString } from "react-dom/server"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { CommunityApplicationNavigation } from "@/contexts/community/application-navigation"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityRouteFrame } from "./community-route-frame"
import { useCommunityRouteFrame } from "./community-route-context"
import { CommunitySessionPendingFrame } from "./community-session-pending-frame"
import { commitCommunityChannelRoute } from "@/lib/community/navigation/last-community-route"
import { getLastMeLeaf } from "@/lib/community/navigation/last-me-location"
import { tid } from "@/lib/community/testids"

const mocks = vi.hoisted(() => ({
  segments: ["me", "friends"],
  pathname: "/c/me/friends",
  search: "",
  mergedServerId: "wrong-sidebar-server",
  breakpoint: "desktop",
  userId: "viewer-a",
  push: vi.fn(),
  replace: vi.fn(),
  channel: vi.fn(),
  commitRouteSpy: vi.fn(),
  railRenderSpy: vi.fn(),
  stableRailProps: {} as Record<string, unknown>,
  stableOnOpenMachines: vi.fn(),
  lastFrame: null as { href: string; revision: number; publishedHref: string; navigationPending: boolean; pendingHref: string | null } | null,
}))
vi.mock("next/navigation", () => ({
  useSelectedLayoutSegments: () => mocks.segments,
  useParams: () => ({ serverId: mocks.mergedServerId }),
  usePathname: () => mocks.pathname,
  useSearchParams: () => new URLSearchParams(mocks.search),
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
}))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: mocks.userId }),
}))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false, useBreakpoint: () => mocks.breakpoint }))
vi.mock("@/lib/community-onboarding", () => ({ useCommunityOnboarding: () => null }))
vi.mock("./rail/use-shell-rail-controller", () => ({
  useShellRailController: () => ({
    railProps: mocks.stableRailProps,
    onOpenMachines: mocks.stableOnOpenMachines,
    navigate: vi.fn(),
  }),
}))
vi.mock("./user-bar/use-shell-profile-controller", () => ({
  useShellProfileController: () => ({
    currentUser: { id: mocks.userId, name: mocks.userId, avatar: "V" },
    profile: null, closeProfile: vi.fn(), openProfile: vi.fn(),
  }),
}))
vi.mock("./inbox/use-shell-inbox-controller", () => ({
  useShellInboxController: () => ({ open: false, popoverProps: {}, onOpenChange: vi.fn() }),
}))
vi.mock("./user-bar/use-shell-daemon-update-controller", () => ({
  useShellDaemonUpdateController: () => ({ update: null, eligibleMachines: [], collapse: vi.fn() }),
}))
vi.mock("@/hooks/community/use-running-owned-bots", () => ({
  useRunningOwnedBots: () => ({ runningBots: [] }),
}))
vi.mock("react-resizable-panels", () => ({
  useDefaultLayout: () => ({ defaultLayout: undefined, onLayoutChanged: vi.fn() }),
}))
vi.mock("@/components/ui/resizable", () => {
  const Panel = ({ children }: { children: ReactNode }) => createElement("div", null, children)
  return { ResizablePanelGroup: Panel, ResizablePanel: Panel, ResizableHandle: () => null }
})
vi.mock("./rail/server-rail", () => ({
  ServerRail: memo(function MockServerRail() {
    mocks.railRenderSpy()
    return <div data-testid="rail"><button data-testid="home">Home</button><input data-testid="rail-state" /></div>
  }),
}))
vi.mock("./user-bar/user-bar", () => ({ UserBar: () => <div data-testid="userbar">{mocks.userId}</div> }))
vi.mock("@/components/community/social/friends-route", () => ({ default: () => <div data-testid="main">me/friends</div> }))
vi.mock("./community-me-routes-bundle", async () => ({
  FriendsRoute: (await import("@/components/community/social/friends-route")).default,
  MeSidebar: (await import("./me-sidebar")).MeSidebar,
  DmRoute: (await import("@/components/community/channels/dm/dm-route")).DmRoute,
}))
beforeAll(async () => {
  await import("./community-me-routes-bundle")
})
vi.mock("@/components/brand/alook-loading/alook-loading", () => ({ AlookLoading: () => null }))
vi.mock("./inbox/community-inbox-popover", () => ({ InboxPopover: () => null }))
vi.mock("./shell-frame-overlays", () => ({ ShellFrameOverlays: () => null }))
vi.mock("@/components/community/channels/dm/dm-loading-frame", () => ({
  DmLoadingFrame: () => createElement("div", { "data-testid": "dm-loading-frame" }),
}))
vi.mock("@/components/community/channels/dm/dm-route", () => ({
  DmRoute: ({ dmId, routeCommitted }: { dmId: string; routeCommitted: boolean }) => {
    const { frame, navigation } = useCommunityRouteFrame()
    mocks.lastFrame = {
      href: frame.href,
      revision: frame.revision,
      publishedHref: navigation.publishedHref,
      navigationPending: navigation.navigationPending,
      pendingHref: navigation.pendingHref,
    }
    useEffect(() => {
      if (!routeCommitted) return
      mocks.commitRouteSpy(dmId)
      commitCommunityChannelRoute(mocks.userId, null, dmId)
    }, [dmId, routeCommitted])
    return createElement("main", {
      "data-dm-target": dmId,
      "data-committed": String(routeCommitted),
      "data-frame-revision": String(frame.revision),
    })
  },
}))
vi.mock("@/components/community/channels/channel-route", () => ({
  ChannelRoute: (props: { serverParam: string; channelId: string }) => {
    mocks.channel(props)
    return <div data-testid="channel">{props.serverParam}/{props.channelId}</div>
  },
}))

function Sidebar({ serverId }: { serverId: string | null }) {
  const { frame, ownerDeleteRouteScope } = useCommunityRouteFrame()
  const valid = serverId ? frame.scope.kind === "server" && frame.scope.serverId === serverId
    && ownerDeleteRouteScope?.serverId === serverId : frame.scope.kind === "me"
  return valid ? <input data-testid="sidebar" data-server-id={serverId ?? "me"} /> : null
}

let owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>
beforeEach(async () => {
  owner = await createCommunityQueryOwner("viewer-a")
  mocks.userId = "viewer-a"
  mocks.segments = ["me", "friends"]
  mocks.pathname = "/c/me/friends"
  mocks.search = ""
  mocks.breakpoint = "desktop"
  mocks.channel.mockClear()
  mocks.push.mockClear()
  mocks.replace.mockClear()
  mocks.commitRouteSpy.mockClear()
  mocks.lastFrame = null
  window.localStorage.clear()
  window.history.replaceState(null, "", "/")
})

function tree(serverId: string | null = null) {
  return <CommunityTestProvider client={owner.client} registry={owner.registry} retainOwner>
    <CommunityRouteFrame sidebar={<Sidebar key={serverId ?? "me"} serverId={serverId} />}>
      <div data-testid="main">{mocks.segments.join("/")}</div>
    </CommunityRouteFrame>
  </CommunityTestProvider>
}

describe("common committed community frame", () => {
  it("keeps the unresolved root neutral inside the common route frame", () => {
    mocks.segments = []
    mocks.pathname = "/c"
    const html = renderToString(<CommunityTestProvider client={owner.client} registry={owner.registry} retainOwner>
      <CommunityRouteFrame sidebar={null}><CommunitySessionPendingFrame pathname="/c" /></CommunityRouteFrame>
    </CommunityTestProvider>)
    expect(html.split(`data-testid="${tid.initialFrame}"`)).toHaveLength(2)
    expect(html).not.toContain('data-slot="community-shell-root"')
    expect(html).not.toContain('data-testid="rail"')
    expect(html).not.toContain('data-testid="userbar"')
  })

  it("retains global nodes and state across me/server and preserves same-server sidebar", async () => {
    const view = render(tree())
    await act(async () => {})
    const rail = view.getByTestId("rail")
    const home = view.getByTestId("home")
    const userbar = view.getByTestId("userbar")
    fireEvent.change(view.getByTestId("rail-state"), { target: { value: "retained" } })
    for (const [serverId, leaf] of [["a", "one"], ["a", "two"], ["b", "one"], [null, "friends"]] as const) {
      mocks.segments = serverId ? ["channels", serverId, leaf] : ["me", leaf]
      mocks.pathname = `/c/${mocks.segments.join("/")}`
      const previousSidebar = view.queryByTestId("sidebar")
      const previousServer = previousSidebar?.getAttribute("data-server-id")
      view.rerender(tree(serverId))
      expect(view.getByTestId("rail")).toBe(rail)
      expect(view.getByTestId("home")).toBe(home)
      expect(view.getByTestId("userbar")).toBe(userbar)
      expect(view.getByTestId("rail-state")).toHaveValue("retained")
      if (previousServer === serverId) expect(view.getByTestId("sidebar")).toBe(previousSidebar)
      expect(owner.registry.runtime.ui.get().currentServerId).toBe(serverId)
    }
    act(() => owner.registry.runtime.ws.setState((state) => ({ ...state, accessEpoch: state.accessEpoch + 1 })))
    expect(view.getByTestId("rail")).toBe(rail)
  })

  it("commits the URL without a layout-segment handshake and still gates a mismatched sidebar", async () => {
    const view = render(tree())
    await act(async () => {})
    mocks.pathname = "/c/channels/b/two"
    view.rerender(tree("b"))
    expect(view.getByTestId("sidebar")).toHaveAttribute("data-server-id", "b")
    expect(owner.registry.runtime.ui.get().currentServerId).toBe("b")
    expect(view.queryByText("me/friends")).toBeNull()
    view.rerender(tree("a"))
    expect(view.queryByTestId("sidebar")).toBeNull()
    expect(owner.registry.runtime.ui.get().currentServerId).toBe("b")
  })

  it.each(["url-first", "segments-first"])("gates DM query effects on exact publication in %s order", async order => {
    mocks.segments = ["me", "dm-a"]
    mocks.pathname = "/c/me/dm-a"
    const view = render(tree())
    await waitFor(() => {
      expect(view.container.querySelector('[data-dm-target="dm-a"]')).toHaveAttribute("data-committed", "true")
    })
    act(() => owner.runtime.ui.get().uiHandlers.navigatePath?.("/c/me/dm-b?seq=7"))
    const body = view.container.querySelector('[data-dm-target="dm-b"]')!
    expect(body).toHaveAttribute("data-committed", "false")
    if (order === "url-first") { mocks.pathname = "/c/me/dm-b"; mocks.search = "seq=7" }
    else mocks.segments = ["me", "dm-b"]
    view.rerender(tree())
    expect(view.container.querySelector('[data-dm-target="dm-b"]')).toBe(body)
    expect(body).toHaveAttribute("data-committed", order === "url-first" ? "true" : "false")
    mocks.segments = ["me", "dm-b"]
    mocks.pathname = "/c/me/dm-b"
    mocks.search = "seq=7"
    view.rerender(tree())
    expect(view.container.querySelector('[data-dm-target="dm-b"]')).toBe(body)
    expect(body).toHaveAttribute("data-committed", "true")
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/c/me/dm-b?seq=7")
  })

  it("preserves hidden global mobile nodes and rebuilds them for a new account", async () => {
    mocks.breakpoint = "mobile"
    mocks.segments = ["me"]
    const view = render(tree())
    await act(async () => {})
    const home = view.getByTestId("home")
    const userbar = view.getByTestId("userbar")
    mocks.segments = ["me", "dm-a"]
    mocks.pathname = "/c/me/dm-a"
    view.rerender(tree())
    expect(view.getByTestId("home")).toBe(home)
    expect(view.getByTestId("rail").parentElement).toHaveAttribute("inert")
    expect(view.getByTestId("userbar")).toBe(userbar)
    expect(userbar.parentElement).toHaveAttribute("aria-hidden", "true")
    expect(userbar.parentElement).toHaveAttribute("inert")
    owner = await createCommunityQueryOwner("viewer-b")
    mocks.userId = "viewer-b"
    view.rerender(tree())
    expect(view.getByTestId("home")).not.toBe(home)
    expect(view.getByTestId("userbar")).not.toBe(userbar)
  })

  it("takes server and channel identity from the URL despite stale segment or slot params", () => {
    mocks.segments = ["wrong-server", "wrong-channel"]
    mocks.pathname = "/c/channels/a/channel-a"
    mocks.search = "msg=own-anchor&threadView=full"
    const node = () => <CommunityTestProvider client={owner.client} registry={owner.registry} retainOwner>
      <CommunityRouteFrame sidebar={null}>{null}</CommunityRouteFrame>
    </CommunityTestProvider>
    const view = render(node())
    expect(mocks.channel).toHaveBeenLastCalledWith({
      serverParam: "a", channelId: "channel-a",
      targetHref: "/c/channels/a/channel-a?msg=own-anchor&threadView=full", routeCommitted: true,
    })
    mocks.pathname = "/c/channels/b/channel-b"
    mocks.search = "seq=9"
    view.rerender(node())
    expect(mocks.channel).toHaveBeenLastCalledWith({
      serverParam: "b", channelId: "channel-b", targetHref: "/c/channels/b/channel-b?seq=9", routeCommitted: true,
    })
  })

  it("commits in-app DM navigation synchronously on Frame 1 without Next.js wait or double-commit", async () => {
    mocks.segments = ["me", "friends"]
    mocks.pathname = "/c/me/friends"
    window.history.replaceState(null, "", "/c/me/friends")

    const appTree = () => (
      <CommunityApplicationNavigation value={true}>
        <CommunityTestProvider client={owner.client} registry={owner.registry} retainOwner>
          <CommunityRouteFrame sidebar={<Sidebar serverId={null} />}>
            <div data-testid="main">{mocks.segments.join("/")}</div>
          </CommunityRouteFrame>
        </CommunityTestProvider>
      </CommunityApplicationNavigation>
    )

    const view = render(appTree())
    await act(async () => {})
    expect(mocks.commitRouteSpy).not.toHaveBeenCalled()

    act(() => owner.runtime.ui.get().uiHandlers.navigatePath?.("/c/me/dm-sync"))

    expect(window.location.pathname).toBe("/c/me/dm-sync")
    expect(mocks.push).not.toHaveBeenCalled()
    const frame1Body = view.container.querySelector('[data-dm-target="dm-sync"]')
    expect(frame1Body).toHaveAttribute("data-committed", "true")
    expect(frame1Body).toHaveAttribute("data-frame-revision", "1")
    expect(mocks.lastFrame).toEqual({
      href: "/c/me/dm-sync",
      revision: 1,
      publishedHref: "/c/me/dm-sync",
      navigationPending: false,
      pendingHref: null,
    })
    expect(mocks.commitRouteSpy).toHaveBeenCalledExactlyOnceWith("dm-sync")
    expect(getLastMeLeaf()).toBe("dm-sync")

    mocks.segments = ["me", "dm-sync"]
    mocks.pathname = "/c/me/dm-sync"
    view.rerender(appTree())
    await act(async () => {})

    const bodyAfterCatchUp = view.container.querySelector('[data-dm-target="dm-sync"]')
    expect(bodyAfterCatchUp).toHaveAttribute("data-committed", "true")
    expect(bodyAfterCatchUp).toHaveAttribute("data-frame-revision", "1")
    expect(mocks.lastFrame).toEqual({
      href: "/c/me/dm-sync",
      revision: 1,
      publishedHref: "/c/me/dm-sync",
      navigationPending: false,
      pendingHref: null,
    })
    expect(mocks.commitRouteSpy).toHaveBeenCalledExactlyOnceWith("dm-sync")
  })

  it("keeps memoized ServerRail at zero Frame-1 re-renders across same-server in-app channel switches", async () => {
    mocks.segments = ["channels", "s1", "c1"]
    mocks.pathname = "/c/channels/s1/c1"
    window.history.replaceState(null, "", "/c/channels/s1/c1")
    mocks.railRenderSpy.mockClear()

    const appTree = () => (
      <CommunityApplicationNavigation value={true}>
        <CommunityTestProvider client={owner.client} registry={owner.registry} retainOwner>
          <CommunityRouteFrame sidebar={<Sidebar serverId="s1" />}>
            <div data-testid="main">{mocks.segments.join("/")}</div>
          </CommunityRouteFrame>
        </CommunityTestProvider>
      </CommunityApplicationNavigation>
    )

    const view = render(appTree())
    await act(async () => {})
    const rendersBeforeSwitch = mocks.railRenderSpy.mock.calls.length
    expect(rendersBeforeSwitch).toBeGreaterThan(0)

    act(() => owner.runtime.ui.get().uiHandlers.navigatePath?.("/c/channels/s1/c2"))

    expect(window.location.pathname).toBe("/c/channels/s1/c2")
    expect(mocks.railRenderSpy).toHaveBeenCalledTimes(rendersBeforeSwitch)
    view.unmount()
  })
})
