import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createElement, useEffect } from "react"
import { renderToReadableStream } from "react-dom/server.browser"
import { hydrateRoot } from "react-dom/client"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { RemoteIdentityImage } from "@/components/remote-image/remote-image"
import { communityKeys } from "@/lib/query-keys"
import { DmSidebarSlot } from "./dm-sidebar-slot"

const mocks = vi.hoisted(() => ({
  scope: "server",
  avatar: "/peer?v=1",
  peer: "peer-a",
  reads: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  navigate: vi.fn(),
  dmSidebarProps: null as Record<string, unknown> | null,
}))
vi.mock("./community-route-context", () => ({
  useCommunityRouteFrame: () => ({ frame: {
    scope: { kind: mocks.scope },
    href: mocks.scope === "me" ? "/c/me/friends" : "/c/channels/server",
    pathname: mocks.scope === "me" ? "/c/me/friends" : "/c/channels/server",
  } }),
}))
vi.mock("@/stores/community/runtime", () => ({
  useCommunityRuntime: () => ({ ui: {
    get: () => ({ uiHandlers: { navigatePath: mocks.navigate } }),
    actions: { setCurrentChannelId: vi.fn() },
  } }),
}))
vi.mock("@/stores/community", () => ({ useCurrentChannelId: () => null }))
vi.mock("@/hooks/community/use-dms", () => ({
  useDms: () => {
    mocks.reads()
    useEffect(() => {
      mocks.subscribe()
      return () => { mocks.unsubscribe() }
    }, [])
    return { dms: [{ userId: mocks.peer, avatar: mocks.avatar }], isPending: false }
  },
}))
vi.mock("@/hooks/community/use-friends", () => ({
  useFriends: () => ({ blocked: [] }),
  useFriendsPresence: () => undefined,
}))
vi.mock("@/hooks/community/use-inbox", () => ({
  useInboxUnreads: () => ({ friendRequests: [] }),
}))
vi.mock("@/hooks/community/use-channel-following-bots", () => ({
  useDmFollowingBots: () => ({}),
}))
vi.mock("@/hooks/community/mutations/dm", () => ({
  usePinDm: () => ({ mutate: vi.fn() }),
}))
vi.mock("@/components/community/channels/dm/dm-sidebar", () => ({
  DmSidebar: (props: { dms: Array<{ userId: string; avatar: string }>; activeDm?: string | null }) => {
    mocks.dmSidebarProps = props as unknown as Record<string, unknown>
    return (
      <aside data-testid="dm-sidebar-mock" data-active-dm={props.activeDm ?? ""}>
        <input aria-label="Sidebar state" defaultValue="retained" />
        <RemoteIdentityImage src={props.dms[0].avatar} identityKey={props.dms[0].userId} alt="Peer" />
      </aside>
    )
  },
}))
vi.mock("./community-me-routes-bundle", async () => ({
  MeSidebar: (await import("./me-sidebar")).MeSidebar,
}))
beforeAll(async () => {
  await import("./community-me-routes-bundle")
})

beforeEach(() => {
  vi.clearAllMocks()
  mocks.scope = "server"
  mocks.avatar = "/peer?v=1"
  mocks.peer = "peer-a"
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true)
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(48)
  vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(48)
})
afterEach(() => { vi.restoreAllMocks() })

describe("account-scoped DM sidebar Activity", () => {
  it("hydrates the direct target DM and switches activation without waiting for the old UI store", async () => {
    mocks.scope = "me"
    const tree = <DmSidebarSlot href="/c/me/dm-a" />
    const stream = await renderToReadableStream(tree)
    await stream.allReady
    const container = document.createElement("div")
    container.innerHTML = await new Response(stream).text()
    document.body.appendChild(container)
    const sidebar = container.querySelector("aside")!
    expect(sidebar).toHaveAttribute("data-active-dm", "dm-a")
    const recoveries: unknown[] = []
    let root!: ReturnType<typeof hydrateRoot>
    try {
      await act(async () => { root = hydrateRoot(container, tree, { onRecoverableError: error => { recoveries.push(error) } }) })
      expect(container.querySelector("aside")).toBe(sidebar)
      expect(sidebar).toHaveAttribute("data-active-dm", "dm-a")
      await act(async () => { root.render(<DmSidebarSlot href="/c/me/dm-b" routeCommitted={false} />) })
      expect(sidebar).toHaveAttribute("data-active-dm", "dm-b")
      await act(async () => { root.render(<DmSidebarSlot href="/c/me/friends" />) })
      expect(sidebar).toHaveAttribute("data-active-dm", "")
      await act(async () => { root.render(<DmSidebarSlot href="/c/me/dm-a" />) })
      expect(sidebar).toHaveAttribute("data-active-dm", "dm-a")
      expect(recoveries).toEqual([])
    } finally { await act(async () => { root?.unmount() }); container.remove() }
  })

  it("starts at the first Me visit, preserves real DOM and releases Effects while away", async () => {
    const rendered = render(<DmSidebarSlot />)
    expect(mocks.reads).not.toHaveBeenCalled()
    expect(rendered.container.querySelector("aside")).toBeNull()
    mocks.scope = "me"
    rendered.rerender(<DmSidebarSlot />)
    await waitFor(() => {
      expect(rendered.container.querySelector("img")).not.toBeNull()
    })
    const image = rendered.container.querySelector("img")!
    const input = rendered.getByRole("textbox") as HTMLInputElement
    input.value = "local state"
    expect(image).toHaveClass("opacity-100")
    expect(mocks.subscribe).toHaveBeenCalledTimes(1)

    mocks.scope = "server"
    rendered.rerender(<DmSidebarSlot />)
    expect(image.isConnected).toBe(true)
    expect(image).not.toBeVisible()
    expect(rendered.queryByRole("textbox")).toBeNull()
    expect(mocks.unsubscribe).toHaveBeenCalledTimes(1)

    mocks.scope = "me"
    rendered.rerender(<DmSidebarSlot />)
    expect(rendered.container.querySelector("img")).toBe(image)
    expect(rendered.container.querySelectorAll("aside")).toHaveLength(1)
    expect(rendered.getByRole("textbox")).toBe(input)
    expect(input.value).toBe("local state")
    expect(image).toHaveClass("opacity-100")
    expect(mocks.subscribe).toHaveBeenCalledTimes(2)
  })

  it("obeys a hidden pending checkpoint without discarding the displayed avatar", async () => {
    mocks.scope = "me"
    const rendered = render(<DmSidebarSlot visible />)
    await waitFor(() => {
      expect(rendered.container.querySelector("img")).not.toBeNull()
    })
    const image = rendered.container.querySelector("img")!
    rendered.rerender(<DmSidebarSlot visible={false} />)
    expect(image).not.toBeVisible()
    expect(mocks.unsubscribe).toHaveBeenCalledTimes(1)
    rendered.rerender(<DmSidebarSlot visible />)
    expect(rendered.container.querySelector("img")).toBe(image)
    expect(image).toBeVisible()
    expect(image).toHaveClass("opacity-100")
  })

  it("discards the old subtree at the existing account-key boundary", async () => {
    mocks.scope = "me"
    const rendered = render(createElement(DmSidebarSlot, { key: "account-a" }))
    await waitFor(() => {
      expect(rendered.container.querySelector("img")).not.toBeNull()
    })
    const image = rendered.container.querySelector("img")!
    mocks.scope = "server"
    mocks.peer = "peer-b"
    mocks.avatar = "/other-peer?v=2"
    rendered.rerender(createElement(DmSidebarSlot, { key: "account-b" }))
    expect(image.isConnected).toBe(false)
    expect(rendered.container.querySelector("aside")).toBeNull()
    mocks.scope = "me"
    rendered.rerender(createElement(DmSidebarSlot, { key: "account-b" }))
    await waitFor(() => {
      expect(rendered.container.querySelector("img")).not.toBeNull()
    })
    const replacement = rendered.container.querySelector("img")!
    expect(replacement).not.toBe(image)
    expect(replacement).toHaveAttribute("src", "/other-peer?v=2")
    expect(rendered.container.querySelectorAll("img")).toHaveLength(1)
  })
})


it("shows the selected Me sidebar before the committed server frame moves and keeps its original node", async () => {
  mocks.scope = "server"
  const view = render(<DmSidebarSlot href="/c/me/friends" routeCommitted={false} />)
  const input = await view.findByRole("textbox") as HTMLInputElement
  input.value = "Target sidebar state"
  mocks.scope = "me"
  view.rerender(<DmSidebarSlot href="/c/me/friends" routeCommitted />)
  expect(view.getByRole("textbox")).toBe(input)
  expect(input).toHaveValue("Target sidebar state")
})

it("renders full-height DmSidebar on Home and legacy work redirect routes without DMs/Threads tabs", async () => {
  mocks.scope = "me"
  const view = render(<DmSidebarSlot href="/c/me/friends" routeCommitted />)
  expect(await view.findByTestId("dm-sidebar-mock")).toBeInTheDocument()
  expect(view.queryByRole("tab")).toBeNull()

  view.rerender(<DmSidebarSlot href="/c/me/threads" routeCommitted />)
  expect(view.getByTestId("dm-sidebar-mock")).toBeInTheDocument()
  expect(view.queryByRole("tab")).toBeNull()

  view.rerender(<DmSidebarSlot href="/c/me/threads/wt-42" routeCommitted />)
  expect(view.getByTestId("dm-sidebar-mock")).toBeInTheDocument()
  expect(view.queryByRole("tab")).toBeNull()

  view.rerender(<DmSidebarSlot href="/c/me/dm-a" routeCommitted />)
  expect(view.getByTestId("dm-sidebar-mock")).toHaveAttribute("data-active-dm", "dm-a")
  expect(view.queryByRole("tab")).toBeNull()
})

it("arms warm/cold channel.switch telemetry on DM pick and wires MeSidebar navigation actions", async () => {
  const analytics = await import("@/lib/analytics-foundation")
  const startSpy = vi.spyOn(analytics, "startAnalyticsTimer")
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(communityKeys.dmMessages("dm-warm"), { pages: [{ messages: [] }], pageParams: [] })
  mocks.scope = "me"
  const view = render(
    <QueryClientProvider client={client}>
      <DmSidebarSlot href="/c/me/dm-a" routeCommitted />
    </QueryClientProvider>,
  )
  try {
    expect(await view.findByTestId("dm-sidebar-mock")).toBeInTheDocument()
    const props = mocks.dmSidebarProps as {
      onPickDm: (id: string) => void
      onShowFriends: () => void
      onNewFriend: () => void
      onShowMachines: () => void
      onShowBots: () => void
      onShowPrivacy: () => void
      onShowSchedule: () => void
    }
    props.onPickDm("dm-cold")
    expect(startSpy).toHaveBeenLastCalledWith("nav", "channel.switch", {
      surface: "dm",
      target: "cold",
      matchId: "dm-cold",
      preservePointerDown: true,
    })
    props.onPickDm("dm-warm")
    expect(startSpy).toHaveBeenLastCalledWith("nav", "channel.switch", {
      surface: "dm",
      target: "warm",
      matchId: "dm-warm",
      preservePointerDown: true,
    })
    startSpy.mockClear()
    props.onPickDm("dm-a")
    expect(startSpy).not.toHaveBeenCalled()

    props.onShowFriends()
    props.onNewFriend()
    props.onShowMachines()
    props.onShowBots()
    props.onShowPrivacy()
    props.onShowSchedule()
    expect(mocks.navigate).toHaveBeenCalledWith("/c/me/friends")
    expect(mocks.navigate).toHaveBeenCalledWith("/c/me/friends?tab=new")
    expect(mocks.navigate).toHaveBeenCalledWith("/c/me/machines")
    expect(mocks.navigate).toHaveBeenCalledWith("/c/me/bots")
    expect(mocks.navigate).toHaveBeenCalledWith("/c/me/privacy")
    expect(mocks.navigate).toHaveBeenCalledWith("/c/me/schedule")
  } finally {
    view.unmount()
    startSpy.mockRestore()
    analytics.resetAnalyticsFoundationForTests()
    client.clear()
  }
})

it("recovers a rejecting MeSidebar via Try again and via navigating away and back", async () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    let attempt = 0
    const loaderSpy = vi.fn()
    const loadBundle = () => {
      attempt += 1
      loaderSpy(attempt)
      if (attempt === 1) {
        return Promise.reject(new Error("ChunkLoadError: Loading chunk me-sidebar failed"))
      }
      return Promise.resolve({
        MeSidebar: ({ pathname }: { pathname: string }) => (
          <aside data-testid="recovered-me-sidebar" data-pathname={pathname}>
            MeSidebar recovered #{attempt}
          </aside>
        ),
      })
    }

    vi.resetModules()
    vi.doMock("./community-me-routes-bundle", loadBundle)
    const { DmSidebarSlot: FreshDmSidebarSlot } = await import("./dm-sidebar-slot")

    mocks.scope = "me"
    const view = render(
      <div data-testid="outer-shell">
        <nav data-testid="outer-rail" />
        <FreshDmSidebarSlot href="/c/me/friends" routeCommitted />
      </div>,
    )
    const rail = view.getByTestId("outer-rail")

    await waitFor(() => {
      expect(view.getByRole("alert")).toHaveTextContent("Couldn't load this view")
    })
    expect(loaderSpy).toHaveBeenCalledTimes(1)
    expect(view.getByTestId("outer-rail")).toBe(rail)

    fireEvent.click(view.getByRole("button", { name: "Try again" }))
    await waitFor(() => {
      expect(view.getByTestId("recovered-me-sidebar")).toHaveTextContent("MeSidebar recovered #2")
    })
    expect(loaderSpy).toHaveBeenCalledTimes(2)
    expect(view.getByTestId("outer-rail")).toBe(rail)
    view.unmount()

    // Navigate away and return without clicking Try again
    attempt = 0
    loaderSpy.mockClear()
    vi.resetModules()
    vi.doMock("./community-me-routes-bundle", loadBundle)
    const { DmSidebarSlot: FreshDmSidebarSlotNav } = await import("./dm-sidebar-slot")

    mocks.scope = "me"
    const navView = render(
      <div data-testid="outer-shell">
        <nav data-testid="outer-rail" />
        <FreshDmSidebarSlotNav href="/c/me/friends" routeCommitted />
      </div>,
    )
    const navRail = navView.getByTestId("outer-rail")

    await waitFor(() => {
      expect(navView.getByRole("alert")).toHaveTextContent("Couldn't load this view")
    })
    expect(loaderSpy).toHaveBeenCalledTimes(1)

    mocks.scope = "server"
    navView.rerender(
      <div data-testid="outer-shell">
        <nav data-testid="outer-rail" />
        <FreshDmSidebarSlotNav href="/c/channels/server" routeCommitted />
      </div>,
    )

    mocks.scope = "me"
    navView.rerender(
      <div data-testid="outer-shell">
        <nav data-testid="outer-rail" />
        <FreshDmSidebarSlotNav href="/c/me/friends" routeCommitted />
      </div>,
    )
    await waitFor(() => {
      expect(navView.getByTestId("recovered-me-sidebar")).toHaveTextContent("MeSidebar recovered #2")
    })
    expect(loaderSpy).toHaveBeenCalledTimes(2)
    expect(navView.getByTestId("outer-rail")).toBe(navRail)
    navView.unmount()
  } finally {
    vi.doUnmock("./community-me-routes-bundle")
    consoleError.mockRestore()
  }
})

it("renders MeDmSidebar (never WorkThreadsSidebar) even when passed a legacy /c/me/threads path", async () => {
  const { MeSidebar } = await import("./me-sidebar")
  const view = render(<MeSidebar pathname="/c/me/threads/wt_1" routeCommitted />)
  expect(view.getByTestId("dm-sidebar-mock")).toBeInTheDocument()
  expect(view.queryByTestId("work-threads-sidebar")).toBeNull()
  view.unmount()
})
