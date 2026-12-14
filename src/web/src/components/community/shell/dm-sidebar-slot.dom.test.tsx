import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { createElement, useEffect } from "react"
import { renderToString } from "react-dom/server"
import { hydrateRoot } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { RemoteIdentityImage } from "@/components/remote-image/remote-image"
import { DmSidebarSlot } from "./dm-sidebar-slot"

const mocks = vi.hoisted(() => ({
  scope: "server",
  avatar: "/peer?v=1",
  peer: "peer-a",
  reads: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  navigate: vi.fn(),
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
  DmSidebar: ({ dms, activeDm }: { dms: Array<{ userId: string; avatar: string }>; activeDm?: string | null }) => <aside data-testid="dm-sidebar-mock" data-active-dm={activeDm ?? ""}>
    <input aria-label="Sidebar state" defaultValue="retained" />
    <RemoteIdentityImage src={dms[0].avatar} identityKey={dms[0].userId} alt="Peer" />
  </aside>,
}))
vi.mock("@/components/community/work/work-threads-sidebar", () => ({
  WorkThreadsSidebar: ({ activeChannelId }: { activeChannelId: string | null }) => (
    <aside data-testid="work-threads-sidebar" data-active-thread={activeChannelId ?? ""} />
  ),
}))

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
    const container = document.createElement("div")
    container.innerHTML = renderToString(tree)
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

  it("starts at the first Me visit, preserves real DOM and releases Effects while away", () => {
    const rendered = render(<DmSidebarSlot />)
    expect(mocks.reads).not.toHaveBeenCalled()
    expect(rendered.container.querySelector("aside")).toBeNull()
    mocks.scope = "me"
    rendered.rerender(<DmSidebarSlot />)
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

  it("obeys a hidden pending checkpoint without discarding the displayed avatar", () => {
    mocks.scope = "me"
    const rendered = render(<DmSidebarSlot visible />)
    const image = rendered.container.querySelector("img")!
    rendered.rerender(<DmSidebarSlot visible={false} />)
    expect(image).not.toBeVisible()
    expect(mocks.unsubscribe).toHaveBeenCalledTimes(1)
    rendered.rerender(<DmSidebarSlot visible />)
    expect(rendered.container.querySelector("img")).toBe(image)
    expect(image).toBeVisible()
    expect(image).toHaveClass("opacity-100")
  })

  it("discards the old subtree at the existing account-key boundary", () => {
    mocks.scope = "me"
    const rendered = render(createElement(DmSidebarSlot, { key: "account-a" }))
    const image = rendered.container.querySelector("img")!
    mocks.scope = "server"
    mocks.peer = "peer-b"
    mocks.avatar = "/other-peer?v=2"
    rendered.rerender(createElement(DmSidebarSlot, { key: "account-b" }))
    expect(image.isConnected).toBe(false)
    expect(rendered.container.querySelector("aside")).toBeNull()
    mocks.scope = "me"
    rendered.rerender(createElement(DmSidebarSlot, { key: "account-b" }))
    const replacement = rendered.container.querySelector("img")!
    expect(replacement).not.toBe(image)
    expect(replacement).toHaveAttribute("src", "/other-peer?v=2")
    expect(rendered.container.querySelectorAll("img")).toHaveLength(1)
  })
})


it("shows the selected Me sidebar before the committed server frame moves and keeps its original node", () => {
  mocks.scope = "server"
  const view = render(<DmSidebarSlot href="/c/me/friends" routeCommitted={false} />)
  const input = view.getByRole("textbox") as HTMLInputElement
  input.value = "Target sidebar state"
  mocks.scope = "me"
  view.rerender(<DmSidebarSlot href="/c/me/friends" routeCommitted />)
  expect(view.getByRole("textbox")).toBe(input)
  expect(input).toHaveValue("Target sidebar state")
})

it("renders full-height DmSidebar on Home routes and full-height WorkThreadsSidebar on Threads routes without DMs/Threads tabs", () => {
  mocks.scope = "me"
  const view = render(<DmSidebarSlot href="/c/me/friends" routeCommitted />)
  expect(view.queryByRole("tab")).toBeNull()
  expect(view.getByTestId("dm-sidebar-mock")).toBeInTheDocument()
  expect(view.queryByTestId("work-threads-sidebar")).toBeNull()

  view.rerender(<DmSidebarSlot href="/c/me/threads" routeCommitted />)
  expect(view.getByTestId("work-threads-sidebar")).toBeInTheDocument()
  expect(view.getByTestId("work-threads-sidebar")).toHaveAttribute("data-active-thread", "")
  expect(view.queryByTestId("dm-sidebar-mock")).toBeNull()
  expect(view.queryByRole("tab")).toBeNull()

  view.rerender(<DmSidebarSlot href="/c/me/threads/wt-42" routeCommitted />)
  expect(view.getByTestId("work-threads-sidebar")).toHaveAttribute("data-active-thread", "wt-42")
  expect(view.queryByRole("tab")).toBeNull()

  view.rerender(<DmSidebarSlot href="/c/me/dm-a" routeCommitted />)
  expect(view.getByTestId("dm-sidebar-mock")).toHaveAttribute("data-active-dm", "dm-a")
  expect(view.queryByTestId("work-threads-sidebar")).toBeNull()
  expect(view.queryByRole("tab")).toBeNull()
})

it("keeps CreateBotSheet and CreateGroupDmDialog lazy-loaded off the /c shell boot bundle", () => {
  const source = readFileSync(resolve(import.meta.dirname, "dm-sidebar-slot.tsx"), "utf8")
  expect(source).not.toMatch(/^\s*import\s+.*create-bot-sheet/m)
  expect(source).not.toMatch(/^\s*import\s+.*create-group-dm-dialog/m)
  expect(source).toMatch(/dynamic\(\s*\(\)\s*=>\s*import\(["']@\/components\/community\/bots\/create-bot-sheet["']\)/)
  expect(source).toMatch(/dynamic\(\s*\(\)\s*=>\s*import\(["']@\/components\/community\/channels\/dm\/create-group-dm-dialog["']\)/)
})
