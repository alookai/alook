import { createElement, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { ServerRail, ServerRailPending, ServerRailSkeleton } from "./server-rail"
import { tid } from "@/lib/community/testids"
import type { RailInstruction } from "@/lib/community/navigation/server-rail-model"
import { resolveServerRailOverlayAction } from "./server-rail-actions"

const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  pending: false,
  announce: vi.fn(),
  captureDndOptions: vi.fn(),
  sortableProps: vi.fn(),
  railFolderProps: vi.fn(),
}))

vi.mock("@/hooks/community/mutations", () => ({
  useServerRailCommit: () => ({ mutate: mocks.mutate, isPending: mocks.pending, isCommandPending: () => mocks.pending }),
}))
vi.mock("./use-server-rail-dnd", () => ({
  RailEndDropTarget: () => null,
  RailFolderGapDropTarget: () => null,
  useServerRailDrag: () => ({ entity: null, offset: null }),
  useServerRailDnd: (options: unknown) => {
    mocks.captureDndOptions(options)
    return { cancel: () => {} }
  },
}))
vi.mock("./sortable-server", () => ({
  SortableServer: (props: Record<string, unknown>) => {
    mocks.sortableProps(props)
    const server = props.server as { id: string }
    return createElement("div", {
      "data-sortable-server": "",
      "data-server-id": server.id,
    }, createElement("button", { "data-testid": tid.serverIcon(server.id) }, server.id))
  },
}))
vi.mock("./rail-folder", () => ({
  RailFolder: (props: Record<string, unknown>) => {
    mocks.railFolderProps(props)
    return createElement("div", {
      "data-rail-folder": "",
      "data-folder-id": props.folderId,
    })
  },
}))
vi.mock("./rail-icon", () => ({ RailIcon: () => null }))
vi.mock("../../../brand/animated-alook-logo", () => ({ AnimatedAlookLogo: () => null }))
vi.mock("../../settings/create-server-dialog", () => ({ CreateServerDialog: () => null }))
vi.mock("@/components/ui/skeleton", () => ({
  Skeleton: (props: Record<string, unknown>) => createElement("div", {
    ...props,
    "data-skeleton": "",
  }),
}))
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: ReactNode }) => children,
  TooltipContent: ({ children }: { children: ReactNode }) => children,
}))
vi.mock("@/lib/community-onboarding", () => ({
  completeCommunityOnboarding: vi.fn(),
  isCommunityOnboardingStage: () => false,
}))

const servers = [
  { id: "a", name: "A", initial: "A", active: true, unread: false, mentions: 0, role: "owner" as const, isOwner: true },
  { id: "b", name: "B", initial: "B", active: false, unread: false, mentions: 0, role: "member" as const, isOwner: false },
  { id: "c", name: "C", initial: "C", active: false, unread: false, mentions: 0, role: "admin" as const, isOwner: false },
]
const folders = [{
  id: "one",
  name: "One",
  position: 0,
  servers: [{ id: "b", name: "B", initial: "B" }],
}]
const animationFrames: FrameRequestCallback[] = []

function railElement(currentFolders = folders) {
  return createElement(ServerRail, {
    servers,
    folders: currentFolders,
    view: "server",
    onHome: vi.fn(),
  })
}

function renderRail() {
  return render(railElement())
}

function latestFolderProps(folderId = "one") {
  const props = mocks.railFolderProps.mock.calls
    .toReversed()
    .map(([value]) => value as Record<string, unknown>)
    .find((value) => value.folderId === folderId)
  if (!props) throw new Error(`Expected RailFolder props for ${folderId}`)
  return props
}

function latestSortableProps(serverId: string) {
  const props = mocks.sortableProps.mock.calls
    .toReversed()
    .map(([value]) => value as Record<string, unknown>)
    .find((value) => (value.server as { id: string }).id === serverId)
  if (!props) throw new Error(`Expected SortableServer props for ${serverId}`)
  return props
}

type MutationCallbacks = {
  onSuccess: (response: { createdFolderIds: Record<string, string> }) => void
  onError: () => void
  onSettled: (data?: unknown, error?: Error | null) => void
}

function latestMutation() {
  const call = mocks.mutate.mock.calls.at(-1)!
  return {
    args: call[0] as { commands: Array<{ kind: string; clientId?: string }> },
    callbacks: call[1] as MutationCallbacks,
  }
}

function drop(instruction: RailInstruction) {
  const options = mocks.captureDndOptions.mock.calls.at(-1)![0] as {
    onDrop: (instruction: RailInstruction) => void
  }
  options.onDrop(instruction)
}

function flushAnimationFrame() {
  const callback = animationFrames.shift()
  if (!callback) throw new Error("Expected a queued animation frame")
  callback(0)
}

async function expectReconciledFocus(target: HTMLElement) {
  expect(document.activeElement).not.toBe(target)
  await act(async () => flushAnimationFrame())
  expect(document.activeElement).not.toBe(target)
  await act(async () => flushAnimationFrame())
  expect(document.activeElement).toBe(target)
}

describe("ServerRail one-in-flight structural guard", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.pending = false
    mocks.mutate.mockImplementation((_args, callbacks: MutationCallbacks) => {
      mocks.pending = true
      const settled = callbacks.onSettled
      callbacks.onSettled = (...values) => {
        mocks.pending = false
        settled(...values)
      }
    })
    animationFrames.length = 0
    vi.stubGlobal("sessionStorage", { getItem: vi.fn(() => null), setItem: vi.fn() })
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      animationFrames.push(callback)
      return animationFrames.length
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("exports an inert data-free rail placeholder", async () => {
    const { container } = render(createElement(ServerRailSkeleton))

    expect(container.querySelector(`[data-testid="${tid.initialRailPending}"]`))
      .not.toBeNull()
    expect(container.querySelectorAll("[data-skeleton]")).toHaveLength(1)
    expect(container.querySelectorAll("button")).toHaveLength(0)
  })

  it("uses the canonical rail frame for pending home, threads, list, and add geometry", async () => {
    const { container } = render(createElement(ServerRailPending, { bottomInset: 60 }))
    const nav = container.querySelector("nav")
    expect(nav).not.toBeNull()
    expect(nav?.getAttribute("aria-hidden")).toBe("true")
    expect(container.querySelectorAll("[data-skeleton]")).toHaveLength(3)
    expect(container.querySelectorAll("button")).toHaveLength(0)
    const homePending = container.querySelector('[data-slot="community-home-logo-pending"]')!
    const threadsPending = container.querySelector('[data-slot="community-threads-rail-pending"]')!
    const separator = container.querySelector('[data-slot="separator"]')!
    expect(homePending).not.toBeNull()
    expect(threadsPending).not.toBeNull()
    expect((threadsPending as HTMLElement).style.borderRadius).toBe("12px")
    expect(threadsPending).not.toHaveClass("rounded-2xl")
    expect(homePending.compareDocumentPosition(threadsPending) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(threadsPending.compareDocumentPosition(separator) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(container.querySelector('[data-slot="community-server-rail-viewport"]')).not.toBeNull()
    expect(container.querySelector(`[data-testid="${tid.serverRailScroll}"]`)).not.toBeNull()
    expect(container.querySelectorAll('[data-slot="community-server-rail-add"]'))
      .toHaveLength(0)
  })

  it("renders the shared Home indicator slot across server and DM views", () => {
    const renderer = render(createElement(ServerRail, {
      servers,
      folders,
      view: "server",
      onHome: vi.fn(),
    }))
    const homeIndicator = () => renderer.getByTestId(tid.homeButton)
      .previousElementSibling as HTMLElement

    expect(homeIndicator()).toHaveAttribute("data-slot", "community-server-rail-indicator")
    const serverClass = homeIndicator().className

    renderer.rerender(createElement(ServerRail, {
      servers,
      folders,
      view: "dm",
      onHome: vi.fn(),
    }))
    expect(homeIndicator()).toHaveAttribute("data-slot", "community-server-rail-indicator")
    expect(homeIndicator().className).not.toBe(serverClass)
  })

  it("does not reconcile again for equivalent canonical projection references", () => {
    const renderer = render(railElement())
    mocks.railFolderProps.mockClear()

    renderer.rerender(railElement(folders.map((folder) => ({
      ...folder,
      servers: folder.servers.map((server) => ({ ...server })),
    }))))

    expect(mocks.railFolderProps).toHaveBeenCalledTimes(1)
  })

  it.each(["top-level", "folder"] as const)(
    "keeps a retained %s Server activation on the latest settled navigation semantics",
    async (placement) => {
      const activationHrefs: string[] = []
      const navigationAt = (publishedHref: string) => vi.fn((id: string) => {
        const href = `/c/channels/${id}`
        if (href === publishedHref) return
        activationHrefs.push(href)
      })
      const activationServers = servers.slice(0, 2)
      const activationFolders = placement === "folder" ? [{
        id: "activation-folder",
        name: "Activation folder",
        position: 0,
        servers: [{ id: "a" }],
      }] : []
      const element = (
        activeServerId: string,
        onServerNavigate: (id: string) => void,
      ) => createElement(ServerRail, {
        servers: activationServers,
        folders: activationFolders,
        activeServerId,
        view: "server",
        onHome: vi.fn(),
        onServerNavigate,
      })
      const renderer = render(element("a", navigationAt("/c/channels/a")))
      if (placement === "folder") {
        await act(async () => (latestFolderProps("activation-folder").onToggle as () => void)())
      }

      const projectedNavigation = navigationAt("/c/channels/a")
      renderer.rerender(element("b", projectedNavigation))
      const retainedActivation = latestSortableProps("a").onClick as () => void

      const settledNavigation = navigationAt("/c/channels/b")
      renderer.rerender(element("b", settledNavigation))
      await act(async () => {
        retainedActivation() // trusted click
        retainedActivation() // native Enter button activation
      })

      expect(projectedNavigation).not.toHaveBeenCalled()
      expect(settledNavigation).toHaveBeenNthCalledWith(1, "a")
      expect(settledNavigation).toHaveBeenNthCalledWith(2, "a")
      expect(activationHrefs).toEqual(["/c/channels/a", "/c/channels/a"])
    },
  )

  it.each(["top-level", "folder"] as const)(
    "keeps retained %s menu callbacks on the latest committed server leaf",
    async (placement) => {
      const hrefs: string[] = []
      const openAt = (activeServerId: string, publishedHref: string, overlay: "settings" | "invite" | "notifications") => (id?: string) => {
        const action = resolveServerRailOverlayAction({
          targetServerId: id!,
          activeServerId,
          publishedHref,
          hasActiveOpener: false,
          overlay,
        })
        if (action.kind === "navigate") hrefs.push(action.href)
      }
      const menuFolders = placement === "folder" ? [{
        id: "menu-folder", name: "Menu", position: 0, servers: [servers[0]],
      }] : []
      const element = (committed: string) => createElement(ServerRail, {
        servers, folders: menuFolders, view: "server", activeServerId: "a",
        onHome: vi.fn(),
        onLeaveServer: vi.fn(),
        onOpenSettings: openAt(committed, `/c/channels/${committed}/channel`, "settings"),
        onOpenInvitePopover: openAt(committed, `/c/channels/${committed}/channel`, "invite"),
        onOpenNotifications: openAt(committed, `/c/channels/${committed}/channel`, "notifications"),
      })
      const renderer = render(element("b"))
      if (placement === "folder") {
        await act(async () => (latestFolderProps("menu-folder").onToggle as () => void)())
      }
      const settings = latestSortableProps("a").onOpenSettings as () => void
      const invite = latestSortableProps("a").onOpenInvitePopover as () => void
      const notifications = latestSortableProps("a").onOpenNotifications as () => void
      // Ordinary member "b" gets Server settings (personal tabs only), Notification Settings,
      // and Leave server even inside a folder.
      expect(typeof latestSortableProps("b").onOpenSettings).toBe("function")
      expect(typeof latestSortableProps("b").onOpenNotifications).toBe("function")
      expect(typeof latestSortableProps("b").onLeave).toBe("function")
      expect(typeof latestSortableProps("a").onLeave).toBe("function")
      renderer.rerender(element("a"))
      await act(async () => { settings(); invite(); notifications() })
      expect(hrefs).toEqual([
        "/c/channels/a/channel?settings=1",
        "/c/channels/a/channel?invite=1",
        "/c/channels/a/channel?notifications=1",
      ])
    },
  )

  it.each([
    ["empty", 0],
    ["one", 1],
    ["multiple", 6],
    ["overflow", 48],
  ] as const)("keeps one count-independent viewport around a %s server list", async (_label, count) => {
    const cardinalityServers = Array.from({ length: count }, (_, index) => ({
      id: `server-${index}`,
      name: `Server ${index}`,
      initial: "S",
      active: index === 0,
      unread: false,
      mentions: 0,
    }))
    const { container } = render(createElement(ServerRail, {
      servers: cardinalityServers,
      folders: [],
      view: "server",
      onHome: vi.fn(),
    }))

    expect(container.querySelectorAll('[data-slot="community-server-rail-viewport"]'))
      .toHaveLength(1)
    expect(container.querySelectorAll("[data-sortable-server]")).toHaveLength(count)
    expect(container.querySelector(`[data-testid="${tid.serverRailScroll}"]`)).not.toBeNull()
    expect(container.querySelectorAll('[data-slot="community-server-rail-add"]'))
      .toHaveLength(1)
  })

  it("keeps the scroll node mounted across pending, empty, and populated transitions", () => {
    const element = (loading: boolean, currentServers = servers.slice(0, 0)) => createElement(ServerRail, {
      servers: currentServers,
      folders: [],
      serversLoading: loading,
      view: "dm",
      onHome: vi.fn(),
    })
    const renderer = render(element(true))
    const scroll = renderer.getByTestId(tid.serverRailScroll)
    const divider = () => renderer.container.querySelector('nav > div:first-child [data-slot="separator"]')
    expect(divider()).not.toBeNull()
    expect(renderer.container.querySelector(`[data-testid="${tid.initialRailPending}"]`)).not.toBeNull()
    expect(renderer.container.querySelector('[data-slot="community-server-rail-add"]')).toBeNull()

    renderer.rerender(element(false))
    expect(renderer.getByTestId(tid.serverRailScroll)).toBe(scroll)
    expect(divider()).toBeNull()
    expect(scroll).toBeEmptyDOMElement()
    expect(renderer.container.querySelector('[data-slot="community-server-rail-add"]')).not.toBeNull()

    renderer.rerender(element(false, servers))
    expect(renderer.getByTestId(tid.serverRailScroll)).toBe(scroll)
    expect(divider()).not.toBeNull()
    expect(scroll.querySelectorAll("[data-sortable-server]")).toHaveLength(servers.length)
  })

  it("propagates bottomInset to the Add slot custom property", () => {
    const { container } = render(createElement(ServerRail, {
      servers,
      folders: [],
      view: "server",
      bottomInset: 24,
      onHome: vi.fn(),
    }))
    const add = container.querySelector<HTMLElement>('[data-slot="community-server-rail-add"]')
    expect(add).not.toBeNull()
    expect(add?.style.getPropertyValue("--community-rail-bottom-inset")).toBe("24px")
  })

  it("omits Add for unresolved empty data and keeps it for nonempty revalidation", async () => {
    const renderer = render(createElement(ServerRail, {
      servers: [],
      folders: [],
      serversLoading: true,
      view: "dm",
      onHome: vi.fn(),
    }))
    expect(renderer.container.querySelectorAll('[data-slot="community-server-rail-add"]'))
      .toHaveLength(0)

    renderer.rerender(createElement(ServerRail, {
      servers: [servers[0]],
      folders: [],
      serversLoading: true,
      view: "dm",
      onHome: vi.fn(),
    }))
    expect(renderer.container.querySelectorAll('[data-slot="community-server-rail-add"]'))
      .toHaveLength(1)
  })

  it("aggregates unread only while collapsed and preserves it on the expanded child", async () => {
    const unreadServers = servers.map((server) => ({
      ...server,
      unread: server.id === "b",
    }))
    render(createElement(ServerRail, {
      servers: unreadServers,
      folders,
      view: "server",
      onHome: vi.fn(),
    }))

    expect(latestFolderProps()).toMatchObject({
      open: false,
      active: false,
      unread: true,
    })

    await act(async () => (latestFolderProps().onToggle as () => void)())

    expect(latestFolderProps()).toMatchObject({
      open: true,
      active: false,
      unread: false,
    })
    expect((latestSortableProps("b").server as { unread: boolean }).unread).toBe(true)
  })

  it.each([false, true])("allows one PATCH when two drop callbacks race, reverse=%s", async (reverse) => {
    const view = renderRail()
    const first: RailInstruction = { operation: "reorder-after", source: { kind: "server", id: "a" }, target: { kind: "server", id: "c" } }
    const second: RailInstruction = { operation: "reorder-before", source: { kind: "server", id: "c" }, target: { kind: "server", id: "a" } }
    await act(async () => { drop(reverse ? second : first); drop(reverse ? first : second) })
    expect(mocks.mutate).toHaveBeenCalledTimes(1)
    expect(view.container.querySelector('[role="status"]')?.textContent).toBe("A server rail move is already being saved")
    await act(async () => { mocks.mutate.mock.calls[0]![1].onSettled() })
    await act(async () => drop(reverse ? first : second))
    expect(mocks.mutate).toHaveBeenCalledTimes(2)
  })

  it("keeps immediate rejected-operation focus on one animation frame", async () => {
    const view = renderRail()
    const target = view.getByTestId(tid.serverIcon("a"))
    await act(async () => drop({
      operation: "reorder-after",
      source: { kind: "server", id: "a" },
      target: { kind: "server", id: "a" },
    }))

    expect(mocks.mutate).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(target)
    await act(async () => flushAnimationFrame())
    expect(document.activeElement).toBe(target)
    expect(animationFrames).toHaveLength(0)
  })

  it.each(["success", "error"] as const)(
    "returns drag source focus only after the mutation settles: %s",
    async (outcome) => {
      const view = renderRail()
      const target = view.getByTestId(tid.serverIcon("a"))
      await act(async () => drop({
        operation: "reorder-after",
        source: { kind: "server", id: "a" },
        target: { kind: "server", id: "b" },
      }))
      const { callbacks } = latestMutation()

      await act(async () => {
        if (outcome === "success") callbacks.onSuccess({ createdFolderIds: {} })
        else callbacks.onError()
      })
      expect(document.activeElement).not.toBe(target)

      await act(async () => callbacks.onSettled(
        undefined,
        outcome === "error" ? new Error("failed") : null,
      ))
      await expectReconciledFocus(target)
    },
  )

  it.each(["success", "error"] as const)(
    "returns combine-created-group focus to its source server after settle: %s",
    async (outcome) => {
      const view = renderRail()
      const target = view.getByTestId(tid.serverIcon("a"))
      await act(async () => drop({
        operation: "combine",
        source: { kind: "server", id: "a" },
        target: { kind: "server", id: "c" },
      }))
      const { args, callbacks } = latestMutation()

      await act(async () => {
        if (outcome === "success") {
          const clientId = args.commands.find((command) => command.kind === "create-folder")?.clientId
          callbacks.onSuccess({ createdFolderIds: clientId ? { [clientId]: "created" } : {} })
        } else {
          callbacks.onError()
        }
      })
      expect(document.activeElement).not.toBe(target)

      await act(async () => callbacks.onSettled(
        undefined,
        outcome === "error" ? new Error("failed") : null,
      ))
      await expectReconciledFocus(target)
    },
  )

  it("preserves a user collapse while a created group id is reconciling", async () => {
    const renderer = renderRail()
    await act(async () => drop({
      operation: "combine",
      source: { kind: "server", id: "a" },
      target: { kind: "server", id: "c" },
    }))
    const { args, callbacks } = latestMutation()
    const clientId = args.commands.find((command) => command.kind === "create-folder")?.clientId
    expect(clientId).toBeDefined()
    renderer.rerender(railElement([
      ...folders,
      { id: clientId!, name: "Group", position: 1, servers: [servers[0], servers[2]] },
    ]))
    expect(latestFolderProps(clientId).open).toBe(true)

    await act(async () => (latestFolderProps(clientId).onToggle as () => void)())
    expect(latestFolderProps(clientId).open).toBe(false)
    renderer.rerender(railElement([
      ...folders,
      {
        id: "created",
        name: "Group",
        position: 1,
        servers: [
          { id: "a", name: "A", initial: "A" },
          { id: "c", name: "C", initial: "C" },
        ],
      },
    ]))
    await act(async () => callbacks.onSuccess({
      createdFolderIds: clientId ? { [clientId]: "created" } : {},
    }))

    expect(latestFolderProps("created").open).toBe(false)
  })

  it("keeps a created group expanded when cache reconciliation replaces its id", async () => {
    const renderer = renderRail()
    await act(async () => drop({
      operation: "combine",
      source: { kind: "server", id: "a" },
      target: { kind: "server", id: "c" },
    }))
    const { args, callbacks } = latestMutation()
    const clientId = args.commands.find((command) => command.kind === "create-folder")?.clientId
    expect(clientId).toBeDefined()

    renderer.rerender(railElement([
      ...folders,
      {
        id: "created",
        name: "Group",
        position: 1,
        servers: [
          { id: "a", name: "A", initial: "A" },
          { id: "c", name: "C", initial: "C" },
        ],
      },
    ]))
    await act(async () => callbacks.onSuccess({
      createdFolderIds: clientId ? { [clientId]: "created" } : {},
    }))

    expect(latestFolderProps("created").open).toBe(true)
  })

  it("has no Ungroup callback and keeps the same folder backdrop across toggle", async () => {
    const view = renderRail()
    expect(latestFolderProps().onUngroup).toBeUndefined()
    const background = view.container.querySelector('[data-slot="community-rail-folder-backdrop"]')
    expect(background).not.toBeNull()
    await act(async () => (latestFolderProps().onToggle as () => void)())
    expect(view.container.querySelector('[data-slot="community-rail-folder-backdrop"]')).toBe(background)
    expect(latestFolderProps().open).toBe(true)
    await act(async () => (latestFolderProps().onToggle as () => void)())
    expect(latestFolderProps().open).toBe(false)
    view.rerender(railElement([{ ...folders[0]!, servers: [{ id: "a", name: "A", initial: "A" }] }]))
    expect(latestFolderProps().active).toBe(true)
    expect(mocks.mutate).not.toHaveBeenCalled()
  })

  it("keeps folder expansion unchanged while hovering and cancelling without a mutation", async () => {
    renderRail()
    const options = mocks.captureDndOptions.mock.calls.at(-1)![0] as { onDragStart: (source: { kind: "server"; id: string }) => void; onPreview: (instruction: RailInstruction) => void; onCancel: () => void }
    await act(async () => options.onDragStart({ kind: "server", id: "a" }))
    await act(async () => options.onPreview({ source: { kind: "server", id: "a" }, target: { kind: "folder", id: "one" }, operation: "combine" }))
    expect(latestFolderProps().open).toBe(false)
    await act(async () => options.onCancel())
    expect(latestFolderProps().open).toBe(false)
    expect(mocks.mutate).not.toHaveBeenCalled()
  })

  it("locks rail items minHeight while dragging an expanded folder and clears it on cancel or drop", async () => {
    const view = renderRail()
    await act(async () => (latestFolderProps("one").onToggle as () => void)())
    expect(latestFolderProps("one").open).toBe(true)

    const items = view.container.querySelector('[data-slot="community-server-rail-items"]') as HTMLElement
    expect(items).not.toBeNull()
    Object.defineProperty(items, "offsetHeight", { configurable: true, value: 960 })

    const options = mocks.captureDndOptions.mock.calls.at(-1)![0] as {
      onDragStart: (source: { kind: "folder"; id: string }) => void
      onCancel: () => void
    }
    await act(async () => options.onDragStart({ kind: "folder", id: "one" }))
    expect(latestFolderProps("one").open).toBe(false)
    expect(items.style.minHeight).toBe("960px")

    await act(async () => options.onCancel())
    expect(latestFolderProps("one").open).toBe(true)
    expect(items.style.minHeight).toBe("")
    view.unmount()
  })

  it("aggregates child server mentions into collapsed folder unread and mention badge props", async () => {
    const view = render(createElement(ServerRail, {
      servers: [
        { id: "a", name: "A", initial: "A", active: true, unread: false, mentions: 0 },
        { id: "b", name: "B", initial: "B", active: false, unread: false, mentions: 2 },
        { id: "c", name: "C", initial: "C", active: false, unread: false, mentions: 3 },
      ],
      folders: [{
        id: "one",
        name: "One",
        position: 0,
        servers: [
          { id: "b", name: "B", initial: "B" },
          { id: "c", name: "C", initial: "C" },
        ],
      }],
      view: "server",
      onHome: vi.fn(),
    }))
    expect(latestFolderProps("one")).toMatchObject({ open: false, unread: true, mentions: 5 })

    // Expanding clears the collapsed folder aggregate indicators while individual child servers are visible.
    await act(async () => (latestFolderProps("one").onToggle as () => void)())
    expect(latestFolderProps("one")).toMatchObject({ open: true, unread: false, mentions: 0 })
    view.unmount()
  })

  it("gates rail context-menu Invite to Server by server invitePolicy capability", () => {
    const onOpenInvitePopover = vi.fn()
    const view = render(createElement(ServerRail, {
      servers: [
        { id: "srv-owner", name: "Owner", initial: "O", active: false, unread: false, mentions: 0, role: "owner", isOwner: true, invitePolicy: "admins_only" },
        { id: "srv-admin", name: "Admin", initial: "A", active: false, unread: false, mentions: 0, role: "admin", isOwner: false, invitePolicy: "admins_only" },
        { id: "srv-member-restricted", name: "Restricted", initial: "R", active: false, unread: false, mentions: 0, role: "member", isOwner: false, invitePolicy: "admins_only" },
        { id: "srv-member-open", name: "Open", initial: "P", active: false, unread: false, mentions: 0, role: "member", isOwner: false, invitePolicy: "everyone" },
      ],
      folders: [],
      view: "server",
      onHome: vi.fn(),
      onOpenInvitePopover,
    }))

    expect(latestSortableProps("srv-owner").onOpenInvitePopover).toEqual(expect.any(Function))
    expect(latestSortableProps("srv-admin").onOpenInvitePopover).toEqual(expect.any(Function))
    expect(latestSortableProps("srv-member-restricted").onOpenInvitePopover).toBeUndefined()
    expect(latestSortableProps("srv-member-open").onOpenInvitePopover).toEqual(expect.any(Function))
    view.unmount()
  })

})

vi.mock("next/link", async () => ({ default: (await import("@/test/community-link-mock")).CommunityLinkMock }))
