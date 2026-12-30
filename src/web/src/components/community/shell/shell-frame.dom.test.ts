import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import type { QueryClient } from "@tanstack/react-query"
import { createElement, StrictMode, useCallback, useEffect, useLayoutEffect, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render as renderDom, screen, waitFor } from "@/test/react-dom-harness"
import { THEME_PORTAL_HOST_ATTR } from "@/lib/theme/pack-contract"
import { useScopedPortalHost } from "@/lib/theme/portal-container"
import { ShellFrame } from "./shell-frame"
import { MobilePage } from "./mobile-page"
import { CommunityServerModuleHost as ServerLayout } from "@/test/community-module-host"
import { useCommunityRuntime, getCommunityRuntime } from "@/stores/community/runtime"
import { communityKeys } from "@/lib/query-keys"
import { useInboxAutoCollapse } from "@/hooks/community/use-inbox-auto-collapse"
import { CommunityShellLayout } from "./community-shell-layout"
import { UserBarExtensionSlot } from "./user-bar/user-bar-extension-slot"
import { useCommunityRouteFrame } from "./community-route-context"
import { normalizeCommunityHref } from "@/lib/community/navigation/community-route"
import { tid } from "@/lib/community/testids"
import type { ShellFrameView } from "./shell-frame-view"
import type { useShellInboxController } from "./inbox/use-shell-inbox-controller"

const mocks = vi.hoisted(() => {
  const serverCache = new Set<string>()
  const handlers = {
    previewImage: vi.fn(),
    previewAttachment: vi.fn(),
    previewForwardedMessages: vi.fn(),
    openPage: vi.fn(),
    openProfile: vi.fn(),
    navigate: vi.fn(),
    cancelPendingNavigation: vi.fn(),
  }
  return {
    nativeNotifications: vi.fn(),
    desktopNative: false,
    desktopTabsMounts: 0,
    desktopTabsUnmounts: 0,
    desktopTabsPortalHost: { current: null as HTMLElement | null },
    desktopTabsLoadControl: { current: null as { onFailure?: () => void } | null },
    discoverDocumentUpdate: vi.fn(),
    lifecycle: false,
    viewerId: "viewer",
    openChanges: vi.fn(),
    outsideAction: vi.fn(),
    currentHref: { current: "/c/channels/s1" },
    selectedHref: { current: "/c/channels/s1" },
    pendingHref: { current: null as string | null },
    navigationPending: { current: false },
    mobileReturnHref: { current: null as string | null },
    serverCache,
    queryClient: {
      getQueryData: (key: unknown[]) => serverCache.has(String(key.at(-1)))
        ? { id: key.at(-1) }
        : undefined,
    },
    projectedServer: { current: undefined as undefined | Record<string, unknown> },
    projectedChannel: { current: undefined as undefined | Record<string, unknown> },
    breakpoint: { current: "desktop" },
    replace: vi.fn(),
    push: vi.fn(),
    registerUiHandlers: vi.fn(),
    observeOwnerDelete: vi.fn(),
    registerOwnerDelete: vi.fn<(...args: unknown[]) => string>(() => "ordinary"),
    flushOwnerDelete: vi.fn(),
    handlers,
    rail: {
      railProps: {},
      navigate: handlers.navigate,
      cancelPendingNavigation: handlers.cancelPendingNavigation,
    },
    railOptions: vi.fn(),
    inboxOptions: vi.fn(),
    profile: {
      previewImage: handlers.previewImage,
      previewAttachment: handlers.previewAttachment,
      previewForwardedMessages: handlers.previewForwardedMessages,
      openPage: handlers.openPage,
      openProfile: handlers.openProfile,
      openUserSettings: vi.fn(),
      closeProfile: vi.fn(),
      closePreview: vi.fn(),
      onAttachmentPreviewOpenChange: vi.fn(),
      onForwardedPreviewOpenChange: vi.fn(),
      onActivePageOpenChange: vi.fn(),
    },
    inbox: {},
    daemonUpdate: {
      update: null,
      eligibleMachines: [],
      collapse: vi.fn(),
      open: vi.fn(),
      request: vi.fn(),
    },
    viewProps: { current: {} as Record<string, unknown> },
  }
})

vi.mock("@alook/shared/mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("@alook/shared/mode")>(),
  isTauri: () => mocks.desktopNative,
  isDesktop: () => mocks.desktopNative,
}))
vi.mock("@/lib/preloadable-lazy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/preloadable-lazy")>()
  return {
    ...actual,
    createPreloadableLazy: (...args: Parameters<typeof actual.createPreloadableLazy>) => {
      const created = actual.createPreloadableLazy(...args)
      const Original = created.Component
      return {
        ...created,
        Component: (props: Record<string, unknown>) => {
          if (typeof props.onBridgeChange === "function" && props.loadControl) {
            mocks.desktopTabsLoadControl.current = props.loadControl as { onFailure?: () => void }
          }
          return createElement(Original as React.ComponentType<Record<string, unknown>>, props)
        },
      }
    },
  }
})
vi.mock("@/lib/business-schema-lifecycle", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/business-schema-lifecycle")>(),
  discoverDocumentUpdate: (...args: unknown[]) => mocks.discoverDocumentUpdate(...args),
}))
vi.mock("./desktop-tabs/desktop-tabs-bundle", () => ({
  DesktopTabsHost: ({ frameHref }: { frameHref: string }) => {
    const portalHost = useScopedPortalHost()
    mocks.desktopTabsPortalHost.current = portalHost
    useEffect(() => {
      mocks.desktopTabsMounts += 1
      return () => {
        mocks.desktopTabsUnmounts += 1
      }
    }, [])
    return createElement("div", {
      "data-testid": "mock-desktop-tabs-host",
      "data-frame-href": frameHref,
    })
  },
}))
vi.mock("@/hooks/community/use-native-system-notifications", () => ({useNativeSystemNotifications: (...args: unknown[]) => mocks.nativeNotifications(...args)}))

vi.mock("@/lib/community/ws/scope-eviction", () => ({
  flushOwnerServerDeleteRouteCommit: (...args: unknown[]) => mocks.flushOwnerDelete(...args),
}))
vi.mock("@/lib/community/channels/eject-server", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/community/channels/eject-server")>(),
  observeOwnerServerDeleteRouteCommit: (...args: unknown[]) => mocks.observeOwnerDelete(...args),
  registerOwnerServerDeleteRoute: (...args: unknown[]) => mocks.registerOwnerDelete(...args),
}))
vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => mocks.breakpoint.current,
  useIsMobile: () => mocks.breakpoint.current === "mobile",
}))
vi.mock("next/navigation", () => ({
  usePathname: () => mocks.currentHref.current.split("?")[0],
  useSelectedLayoutSegments: () => mocks.selectedHref.current.split("/").slice(3),
  useSearchParams: () => new URLSearchParams(mocks.currentHref.current.split("?")[1]),
  useRouter: () => ({ push: mocks.push, replace: mocks.replace, prefetch: vi.fn() }),
}))
vi.mock("@/lib/community/navigation/navigation-metadata", () => ({ prepareNavigationMetadata: vi.fn(async () => undefined) }))
vi.mock("react-resizable-panels", () => ({
  useDefaultLayout: () => ({ defaultLayout: undefined, onLayoutChanged: vi.fn() }),
}))
vi.mock("@/components/ui/resizable", () => {
  const Panel = ({ children }: { children: ReactNode }) => createElement("div", null, children)
  return { ResizablePanelGroup: Panel, ResizablePanel: Panel, ResizableHandle: () => null }
})
vi.mock("@/hooks/use-hydrated-client", () => ({ useHydratedClient: () => true }))
vi.mock("./use-community-navigation-controller", async (importOriginal) => {
  const original = await importOriginal<typeof import("./use-community-navigation-controller")>()
  const { useCommunityNavigationController } = original
  return { ...original, useCommunityNavigationController: (frame: Parameters<typeof useCommunityNavigationController>[0]) => {
    const actual = useCommunityNavigationController(frame)
    return mocks.lifecycle ? actual : {
      publishedHref: mocks.currentHref.current,
      navigationPending: mocks.navigationPending.current,
      pendingHref: mocks.pendingHref.current,
      mobileReturnHref: mocks.mobileReturnHref.current,
      push: mocks.push,
      replace: mocks.replace,
      prefetch: vi.fn(),
      resolveAndPush: vi.fn(),
      cancelPendingNavigation: mocks.handlers.cancelPendingNavigation,
      captureIntent: () => {
        const href = mocks.currentHref.current
        return () => mocks.currentHref.current === href
      },
    }
  } }
})
vi.mock("@/stores/community", async (importOriginal) => ({ ...await importOriginal<typeof import("@/stores/community")>(),
  useCommunityStore: Object.assign(vi.fn(), {
    getState: () => ({ registerUiHandlers: mocks.registerUiHandlers }),
  }),
}))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: mocks.viewerId }),
  useOptionalCurrentUserId: () => mocks.viewerId,
}))
vi.mock("@/lib/community-db/projections", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useServerTreeProjection: () => mocks.projectedServer.current,
  useRouteChannelProjection: () => mocks.projectedChannel.current,
}))
vi.mock("./rail/use-shell-rail-controller", () => ({
  useShellRailController: (options: unknown) => {
    mocks.railOptions(options)
    return mocks.rail
  },
}))
vi.mock("./user-bar/use-shell-profile-controller", () => ({
  useShellProfileController: () => mocks.profile,
}))
vi.mock("./inbox/use-shell-inbox-controller", () => ({
  useShellInboxController: (options: Parameters<typeof useShellInboxController>[0]) => {
    mocks.inboxOptions(options)
    const inbox = useInboxAutoCollapse(options)
    const changeInboxOpen = inbox.onOpenChange
    const onOpenChange = useCallback((open: boolean) => {
      mocks.openChanges(open)
      changeInboxOpen(open)
    }, [changeInboxOpen])
    return mocks.lifecycle ? { ...inbox, onOpenChange } : mocks.inbox
  },
}))
vi.mock("./user-bar/use-shell-daemon-update-controller", () => ({
  useShellDaemonUpdateController: () => mocks.daemonUpdate,
}))
vi.mock("./shell-frame-view", () => ({
  ShellFrameView: (props: Record<string, unknown>) => {
    mocks.viewProps.current = props
    if (!mocks.lifecycle) return createElement("div", { "data-testid": "shell-frame-view" })
    const view = props as Parameters<typeof ShellFrameView>[0]
    return createElement(CommunityShellLayout, {
      breakpoint: view.breakpoint,
      surface: view.checkpoint.surface,
      preserveHiddenMobileModules: true,
      rail: null,
      sidebar: createElement("button", { onClick: mocks.outsideAction }, "Outside action"),
      main: view.children,
      userBar: createElement("div", { "data-testid": tid.userBar },
        view.userBarExtension.active === "inbox" ? createElement(UserBarExtensionSlot, {
          active: "inbox",
          inbox: "Inbox contents",
          onDismiss: view.dismissUserBarExtension,
        }) : null,
        createElement("button", {
          "data-testid": tid.inboxTrigger,
          "aria-expanded": view.userBarExtension.active === "inbox",
          "aria-busy": view.inboxOpening || undefined,
          onClick: () => view.onUserBarInboxOpenChange(view.userBarExtension.active !== "inbox" && !view.inboxOpening),
        }, "Inbox trigger"),
      ),
    })
  },
}))

const returnRoot = "/c/channels/s1"
const returnForum = `${returnRoot}/forum`
const returnPost = `${returnRoot}/post`

vi.mock("@/components/community/channels/channel-route", () => ({
  ChannelRoute: ({ channelId, routeCommitted }: { channelId: string; routeCommitted: boolean }) => {
    const parentPath = channelId === "post" ? returnForum : channelId === "thread" ? `${returnRoot}/text` : returnRoot
    const MobilePageHost = MobilePage as React.ComponentType<{
      parentPath: string
      children?: React.ReactNode
    }>
    return createElement(
      MobilePageHost,
      { parentPath },
      createElement(
        "div",
        { "data-testid": `return-leaf-${channelId}`, "data-route-committed": String(routeCommitted) },
        createElement(
          "button",
          { onClick: () => mocks.registerUiHandlers.mock.calls.at(-1)![0].goBackMobile(parentPath) },
          `Back ${channelId}`,
        ),
      ),
    )
  },
}))

let queryClient: QueryClient
function NativeOwner({ children }: { children: React.ReactNode }) { return createElement(CommunityTestProvider, { client: queryClient }, children) }
function render(node: React.ReactNode) { return renderDom(node, { wrapper: NativeOwner }) }

const baseProps = {
  view: "server" as const,
  activeServerId: "s1",
  frameHref: "/c/channels/s1",
  sidebar: () => createElement("sidebar"),
  children: null as ReactNode,
}

function checkpoint() {
  return mocks.viewProps.current.checkpoint as Record<string, unknown>
}

function renderInboxLifecycle(href = "/c/messages/unavailable", breakpoint = "mobile") {
  mocks.lifecycle = true
  mocks.breakpoint.current = breakpoint
  mocks.currentHref.current = href
  let frameHref = normalizeCommunityHref(href).pathname
  let context!: ReturnType<typeof useCommunityRouteFrame>
  function Action() {
    const current = useCommunityRouteFrame()
    useLayoutEffect(() => { context = current }, [current])
    return createElement("button", { onClick: current.openInbox }, "Open Inbox")
  }
  const node = () => createElement(ShellFrame, {
    ...baseProps, view: "dm", activeServerId: undefined, frameHref,
  }, createElement(Action))
  const renderer = render(node())
  return {
    get context() { return context },
    update(options: { publishedHref?: string; frameHref?: string; viewerId?: string } = {}) {
      if (options.publishedHref !== undefined) mocks.currentHref.current = options.publishedHref
      if (options.frameHref !== undefined) frameHref = options.frameHref
      if (options.viewerId !== undefined) mocks.viewerId = options.viewerId
      renderer.rerender(node())
    },
    unmount: renderer.unmount,
  }
}

function expectVisibleInbox() {
  expect(screen.getByTestId(tid.inboxTrigger)).toHaveAttribute("aria-expanded", "true")
  expect(screen.getAllByTestId(tid.userBarExtension)).toHaveLength(1)
  const overlay = screen.getByTestId(tid.inboxTrigger).closest("[data-slot='community-user-bar-overlay']")!
  expect(overlay).not.toHaveAttribute("inert")
  expect(overlay).not.toHaveAttribute("aria-hidden", "true")
  expect(overlay.classList.contains("hidden")).toBe(false)
  expect(screen.getByTestId(tid.userBarExtension)).toHaveTextContent("Inbox contents")
}

function holdReturnExit(popup: HTMLElement) {
  let finish!: () => void
  const finished = new Promise<void>(resolve => { finish = resolve })
  const animations = vi.fn(() => [{ finished, effect: { getTiming: () => ({ duration: 220, iterations: 1 }) } }])
  Object.defineProperty(popup, "getAnimations", { configurable: true, value: animations })
  return { finish, animations }
}

function renderPostReturnLifecycle({ strict = false, child = "post", parent = "forum" } = {}) {
  const childHref = `${returnRoot}/${child}`
  const parentHref = `${returnRoot}/${parent}`
  mocks.lifecycle = true
  mocks.breakpoint.current = "mobile"
  mocks.currentHref.current = childHref
  mocks.selectedHref.current = childHref
  mocks.projectedChannel.current = { id: child, serverId: "s1", parentChannelId: parent }
  const matchMedia = window.matchMedia.bind(window)
  vi.spyOn(window, "matchMedia").mockImplementation(media => Object.defineProperty(matchMedia(media), "matches", {
    value: media === "(max-width: 639px)",
  }))
  let frameHref = childHref
  let context!: ReturnType<typeof useCommunityRouteFrame>
  let runtime!: ReturnType<typeof useCommunityRuntime>
  function Capture() {
    const current = useCommunityRouteFrame()
    const owner = useCommunityRuntime()
    useLayoutEffect(() => { context = current; runtime = owner }, [current, owner])
    return createElement(ServerLayout, null, createElement("div", null, "Server list route"))
  }
  const node = () => {
    const shell = createElement(ShellFrame, { ...baseProps, frameHref }, createElement(Capture))
    return strict ? createElement(StrictMode, null, shell) : shell
  }
  const renderer = render(node())
  return {
    get context() { return context },
    retireOwner: () => runtime.lifecycle.setState(state => ({ ...state, active: false })),
    retireAccess: () => runtime.ws.setState(state => ({ ...state, accessEpoch: state.accessEpoch + 1 })),
    commit(href: string, { frame = true, published = true } = {}) {
      if (frame) { frameHref = href; mocks.selectedHref.current = href }
      if (published) mocks.currentHref.current = href
      mocks.projectedChannel.current = frameHref === childHref
        ? { id: child, serverId: "s1", parentChannelId: parent }
        : frameHref === parentHref ? { id: parent, serverId: "s1", parentChannelId: null } : undefined
      renderer.rerender(node())
    },
  }
}

async function returnToProjectedForum(options: { strict?: boolean; child?: string; parent?: string } = {}) {
  const child = options.child ?? "post"
  const parent = options.parent ?? "forum"
  const childHref = `${returnRoot}/${child}`
  const parentHref = `${returnRoot}/${parent}`
  const task = renderPostReturnLifecycle(options)
  const exit = holdReturnExit(screen.getByTestId(`return-leaf-${child}`).closest<HTMLElement>("[data-slot='mobile-page']")!)
  fireEvent.click(screen.getByRole("button", { name: `Back ${child}` }))
  expect(mocks.replace).not.toHaveBeenCalled()
  await waitFor(() => expect(exit.animations).toHaveBeenCalled())
  await act(async () => exit.finish())
  await waitFor(() => expect(screen.getByTestId(`return-leaf-${parent}`)).toBeVisible())
  expect(screen.getByTestId(`return-leaf-${parent}`)).toHaveAttribute("data-route-committed", "false")
  expect(task.context.frame.href).toBe(childHref)
  expect(task.context.navigation.publishedHref).toBe(childHref)
  expect(task.context.navigation.pendingHref).toBe(parentHref)
  expect(task.context.navigation.navigationPending).toBe(true)
  expect(mocks.replace.mock.calls.map(args => args[0])).toEqual([parentHref])
  return task
}

function repeatBack(entry: "button" | "system", page: string) {
  if (entry === "button") fireEvent.click(screen.getByRole("button", { name: `Back ${page}` }))
  else act(() => { window.dispatchEvent(new Event("alook:native-back", { cancelable: true })) })
}

describe("ShellFrame orchestration", () => {
  beforeEach(async () => {
    const owner = await createCommunityQueryOwner()
    queryClient = owner.client
    const register = owner.runtime.ui.actions.registerUiHandlers
    vi.spyOn(owner.runtime.ui.actions, "registerUiHandlers").mockImplementation((handlers) => { mocks.registerUiHandlers(handlers); register(handlers) })
    mocks.lifecycle = false
    mocks.viewerId = "viewer"
    mocks.openChanges.mockReset()
    mocks.outsideAction.mockReset()
    mocks.push.mockReset()
    mocks.replace.mockReset()
    mocks.currentHref.current = "/c/channels/s1"
    mocks.selectedHref.current = "/c/channels/s1"
    mocks.pendingHref.current = null
    mocks.navigationPending.current = false
    mocks.mobileReturnHref.current = null
    mocks.serverCache.clear()
    mocks.projectedServer.current = undefined
    mocks.projectedChannel.current = undefined
    mocks.breakpoint.current = "desktop"
    mocks.registerUiHandlers.mockClear()
    mocks.observeOwnerDelete.mockClear()
    mocks.registerOwnerDelete.mockClear()
    mocks.flushOwnerDelete.mockClear()
    mocks.replace.mockClear()
    mocks.push.mockClear()
    mocks.railOptions.mockClear()
    mocks.inboxOptions.mockClear()
  })

  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it("does not rewrite the committed frame from an eagerly published pathname", () => {
    const renderer = render(createElement(ShellFrame, baseProps))
    expect(checkpoint().surface).toBe("list")
    expect(checkpoint().targetHref).toBe("/c/channels/s1")

    mocks.currentHref.current = "/c/channels/s1/c1?keep=1"
    renderer.rerender(createElement(ShellFrame, baseProps, "next"))
    expect(checkpoint().surface).toBe("list")
  })

  it("advances the committed descriptor from layout-owned frameHref", () => {
    mocks.currentHref.current = "/c/channels/s1/c2"
    mocks.pendingHref.current = "/c/channels/s1/c2"
    mocks.navigationPending.current = true
    const sourceProps = { ...baseProps, frameHref: "/c/channels/s1/c1" }
    const renderer = render(createElement(ShellFrame, sourceProps))
    expect(checkpoint().mode).toBe("same-scope-leaf")

    renderer.rerender(createElement(ShellFrame, {
      ...sourceProps,
      frameHref: "/c/channels/s1/c2",
    }))
    expect(checkpoint().mode).toBe("committed")
    expect(mocks.observeOwnerDelete).toHaveBeenLastCalledWith(queryClient, "/c/channels/s1/c2")
    expect(mocks.flushOwnerDelete).toHaveBeenLastCalledWith(
      queryClient,
    )
    expect(mocks.observeOwnerDelete.mock.invocationCallOrder.at(-1)).toBeLessThan(
      mocks.flushOwnerDelete.mock.invocationCallOrder.at(-1) ?? 0,
    )
  })

  it("registers the route token at the same committed-frame boundary", () => {
    type DeleteRouteToken = NonNullable<
      React.ComponentProps<typeof ShellFrame>["ownerDeleteRouteScope"]
    >["token"]
    const token = {} as unknown as DeleteRouteToken
    mocks.registerOwnerDelete.mockReturnValueOnce("participant")

    render(createElement(ShellFrame, {
      ...baseProps,
      ownerDeleteRouteScope: { serverId: "s1", token },
    }))

    expect(mocks.registerOwnerDelete).toHaveBeenCalledWith(queryClient, "s1", token)
    expect(mocks.registerOwnerDelete.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.observeOwnerDelete.mock.invocationCallOrder[0] ?? 0,
    )
  })

  it("keeps the committed surface until exact frame evidence arrives", () => {
    mocks.currentHref.current = "/c/channels/s1/c1"
    mocks.pendingHref.current = "/c/channels/s1"
    mocks.navigationPending.current = true
    const sourceProps = { ...baseProps, frameHref: "/c/channels/s1/c1" }
    const renderer = render(createElement(ShellFrame, sourceProps))
    expect(checkpoint()).toMatchObject({
      surface: "list",
      targetHref: "/c/channels/s1",
      main: { kind: "module-route", module: "server-landing" },
    })
    expect(mocks.inboxOptions).toHaveBeenLastCalledWith(expect.objectContaining({
      publishedHref: "/c/channels/s1/c1",
      navigationPending: true,
      pendingHref: "/c/channels/s1",
    }))

    mocks.pendingHref.current = "/c/me/dm_1?from=inbox"
    renderer.rerender(createElement(ShellFrame, sourceProps, "next"))
    expect(checkpoint()).toMatchObject({
      surface: "detail",
      targetHref: "/c/me/dm_1?from=inbox",
    })
  })

  it("projects one cold cross-server target into rail, middle, and right", () => {
    mocks.currentHref.current = "/c/channels/s1/c1"
    mocks.pendingHref.current = "/c/channels/s2"
    mocks.navigationPending.current = true
    render(createElement(ShellFrame, {
      ...baseProps,
      frameHref: "/c/channels/s1/c1",
    }))

    expect(checkpoint()).toMatchObject({
      mode: "cold-scope",
      surface: "list",
      targetHref: "/c/channels/s2",
      sidebar: { kind: "keep" },
    })
    expect(mocks.railOptions).toHaveBeenLastCalledWith(expect.objectContaining({
      activeServerId: "s1",
      projectedView: "server",
      projectedActiveServerId: "s2",
    }))
  })

  it("uses the canonical server-tree projection as a warm server target", () => {
    mocks.currentHref.current = "/c/channels/s1/c1"
    mocks.pendingHref.current = "/c/channels/s2"
    mocks.navigationPending.current = true
    mocks.projectedServer.current = {
      id: "s2",
      categories: [{ channels: [{ id: "c2" }] }],
    }

    render(createElement(ShellFrame, {
      ...baseProps,
      frameHref: "/c/channels/s1/c1",
    }))

    expect(checkpoint()).toMatchObject({
      mode: "warm-scope",
      main: { kind: "module-route", module: "server-landing" },
    })
  })

  it("delegates a same-server canonical conversation target to its stable route host", () => {
    mocks.currentHref.current = "/c/channels/s1/c1"
    mocks.pendingHref.current = "/c/channels/s1/c2"
    mocks.navigationPending.current = true
    mocks.projectedChannel.current = { id: "c2", type: "forum" }

    render(createElement(ShellFrame, {
      ...baseProps,
      frameHref: "/c/channels/s1/c1",
    }))

    expect(checkpoint()).toMatchObject({
      mode: "same-scope-leaf",
      main: {
        kind: "server-route",
        href: "/c/channels/s1/c2",
      },
    })
  })

  it("lets an exact warm target skip both forced checkpoints without relabeling A", () => {
    mocks.currentHref.current = "/c/channels/s1/c1"
    mocks.pendingHref.current = "/c/channels/s2"
    mocks.navigationPending.current = true
    queryClient.setQueryData(communityKeys.server("s2"), { id: "s2" })
    render(createElement(ShellFrame, {
      ...baseProps,
      frameHref: "/c/channels/s1/c1",
    }))

    expect(checkpoint()).toMatchObject({
      mode: "warm-scope",
      surface: "list",
      targetHref: "/c/channels/s2",
      main: { kind: "module-route", module: "server-landing" },
    })
    expect(mocks.railOptions).toHaveBeenLastCalledWith(expect.objectContaining({
      activeServerId: "s1",
      projectedView: "server",
      projectedActiveServerId: "s2",
    }))
  })

  it("replaces a mobile detail with its semantic parent", () => {
    mocks.breakpoint.current = "mobile"
    mocks.currentHref.current = "/c/channels/s1/c1"
    render(createElement(ShellFrame, {
      ...baseProps,
      frameHref: "/c/channels/s1/c1",
    }))
    const handlers = mocks.registerUiHandlers.mock.calls.at(-1)?.[0]
    handlers.goBackMobile()
    expect(mocks.replace).toHaveBeenLastCalledWith("/c/channels/s1", { resume: true })
  })

  it.each([
    { finished: true, current: true, boundary: "none" },
    { finished: true, current: false, boundary: "intent" },
    { finished: false, current: true, boundary: "none" },
    { finished: true, current: true, boundary: "access" },
    { finished: true, current: true, boundary: "owner" },
    { finished: true, current: true, boundary: "width" },
  ])("guards pending-page return after motion: $finished / $current / $boundary", async ({ finished, current, boundary }) => {
    const matchMedia = window.matchMedia.bind(window)
    let narrow = true
    vi.spyOn(window, "matchMedia").mockImplementation(media => Object.defineProperty(matchMedia(media), "matches", { value: media === "(max-width: 639px)" && narrow }))
    mocks.breakpoint.current = "mobile"
    mocks.currentHref.current = "/c/channels/s1/c1"
    render(createElement(ShellFrame, { ...baseProps, frameHref: mocks.currentHref.current }))
    let settle!: (finished: boolean) => void
    const exitEntry = vi.fn(() => new Promise<boolean>(resolve => { settle = resolve }))
    const resetExit = vi.fn()
    const ref = mocks.viewProps.current.mobileMotionRef as { current: unknown }
    ref.current = { exitEntry, resetExit, isExiting: () => false }
    act(() => mocks.registerUiHandlers.mock.calls.at(-1)![0].goBackMobile())
    expect(exitEntry).toHaveBeenCalledOnce()
    expect(mocks.replace).not.toHaveBeenCalled()
    if (!current) mocks.currentHref.current = "/c/channels/s2/c2"
    const runtime = getCommunityRuntime(queryClient)
    if (boundary === "access") act(() => runtime.ws.setState(state => ({ ...state, accessEpoch: state.accessEpoch + 1 })))
    if (boundary === "owner") act(() => runtime.lifecycle.setState(state => ({ ...state, active: false })))
    if (boundary === "width") narrow = false
    await act(async () => settle(finished))
    const valid = current && boundary === "none"
    if (finished && valid) {
      expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/channels/s1", { resume: true })
    } else expect(mocks.replace).not.toHaveBeenCalled()
    expect(resetExit).toHaveBeenCalledTimes(finished && !valid ? 1 : 0)
  })

  it.each([
    ["/c/channels/s1/thread1", { id: "thread1", serverId: "s1", parentChannelId: "parent1" }, "/c/channels/s1/parent1"],
    ["/c/channels/s1/c1", { id: "c1", serverId: "s1", parentChannelId: null }, "/c/channels/s1"],
    ["/c/channels/s1/c1", { id: "c1", serverId: "s2", parentChannelId: "wrong" }, "/c/channels/s1"],
    ["/c/channels/s1", undefined, null],
    ["/c/me/dm1", undefined, "/c/me"],
    ["/c/me", undefined, null],
  ])("returns to the structural parent from %s and stops at list roots", (href, channel, expected) => {
    mocks.breakpoint.current = "mobile"
    mocks.currentHref.current = href
    mocks.projectedChannel.current = channel
    const renderer = render(createElement(ShellFrame, { ...baseProps, frameHref: href }))
    const event = new Event("alook:native-back", { cancelable: true })
    act(() => { window.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
    if (expected) expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(expected, { resume: true })
    else expect(mocks.replace).not.toHaveBeenCalled()
    renderer.unmount()
  })

  it.each([
    ["/c/channels/s1/thread1", { id: "thread1", serverId: "s1", parentChannelId: "parent1" }, "/c/channels/s1", "/c/channels/s1"],
    ["/c/channels/s1/thread1", { id: "thread1", serverId: "s1", parentChannelId: "parent1" }, "/c/channels/s1/c2", "/c/channels/s1/c2"],
    ["/c/channels/s1/thread1", { id: "thread1", serverId: "s1", parentChannelId: "parent1" }, "/c/me", "/c/me"],
    ["/c/me/sc1", { id: "sc1", serverId: null, parentChannelId: "dm1" }, "/c/me", "/c/me"],
    ["/c/me/sc1", { id: "sc1", serverId: null, parentChannelId: "dm1" }, null, "/c/me/dm1"],
  ])("routes native back on thread %s with mobileReturnHref=%s to %s", (href, channel, returnHref, expected) => {
    mocks.breakpoint.current = "mobile"
    mocks.currentHref.current = href
    mocks.projectedChannel.current = channel
    mocks.mobileReturnHref.current = returnHref
    const renderer = render(createElement(ShellFrame, { ...baseProps, frameHref: href }))
    const event = new Event("alook:native-back", { cancelable: true })
    act(() => { window.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(expected, { resume: true })
    renderer.unmount()
  })

  it("supersedes an in-flight navigation with the committed page before returning further", () => {
    mocks.breakpoint.current = "mobile"
    mocks.navigationPending.current = true
    mocks.pendingHref.current = "/c/channels/s1/c2"
    const renderer = render(createElement(ShellFrame, { ...baseProps, frameHref: "/c/channels/s1" }))
    act(() => { window.dispatchEvent(new Event("alook:native-back", { cancelable: true })) })
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/channels/s1")
    renderer.unmount()
  })

  it("registers the shared navigation and UI handlers", () => {
    const renderer = render(createElement(ShellFrame, {
      ...baseProps,
      frameHref: "/c/channels/s1/c1",
    }))
    const first = mocks.registerUiHandlers.mock.calls.at(-1)?.[0]
    expect(Object.keys(first).sort()).toEqual([
      "cancelPendingNavigation",
      "goBackMobile",
      "navigate",
      "navigatePath",
      "openPage",
      "openProfile",
      "openUserSettings",
      "preloadMediaOverlays",
      "previewAttachment",
      "previewForwardedMessages",
      "previewImage",
      "replacePath",
    ])

    mocks.currentHref.current = "/c/channels/s1/c1?msg=m1"
    renderer.rerender(createElement(ShellFrame, {
      ...baseProps,
      frameHref: "/c/channels/s1/c1",
    }, "message"))
    const withMessage = mocks.registerUiHandlers.mock.calls.at(-1)?.[0]
    withMessage.goBackMobile()
    expect(mocks.replace).toHaveBeenLastCalledWith("/c/channels/s1")

    renderer.rerender(createElement(ShellFrame, {
      ...baseProps,
      frameHref: "/c/channels/s1/c1",
    }, "rerender"))
    const second = mocks.registerUiHandlers.mock.calls.at(-1)?.[0]
    expect(second.navigatePath).toBe(withMessage.navigatePath)
    expect(second.replacePath).toBe(withMessage.replacePath)
  })

  it("passes the single resolved breakpoint to the rail controller", () => {
    mocks.breakpoint.current = "unknown"
    const renderer = render(createElement(ShellFrame, baseProps))
    expect(mocks.railOptions).toHaveBeenLastCalledWith(expect.objectContaining({ breakpoint: "unknown" }))

    mocks.breakpoint.current = "mobile"
    renderer.rerender(createElement(ShellFrame, baseProps, "mobile"))
    expect(mocks.railOptions).toHaveBeenLastCalledWith(expect.objectContaining({ breakpoint: "mobile" }))
  })

  describe("user-bar Inbox during list navigation", () => {
    const destination = "/c/channels/s1?from=inbox"

    it.each(["frame-first", "publication-first"])("opens once after the current complete destination, %s", (order) => {
      const shell = renderInboxLifecycle("/c/channels/s1/c1")
      act(() => shell.context.navigation.push(destination))
      const trigger = screen.getByTestId(tid.inboxTrigger)
      expect(trigger.closest("[data-slot='community-user-bar-overlay']")).not.toHaveAttribute("inert")
      fireEvent.click(trigger)
      expect(trigger).toHaveAttribute("aria-busy", "true")
      expect(trigger).toHaveAttribute("aria-expanded", "false")
      expect(mocks.push).toHaveBeenCalledExactlyOnceWith(destination)
      if (order === "frame-first") shell.update({ frameHref: "/c/channels/s1" })
      else shell.update({ publishedHref: destination })
      expect(mocks.openChanges).not.toHaveBeenCalledWith(true)
      shell.update({ frameHref: "/c/channels/s1", publishedHref: destination })
      expectVisibleInbox()
      expect(trigger).not.toHaveAttribute("aria-busy")
      expect(mocks.openChanges).toHaveBeenCalledExactlyOnceWith(true)
      shell.update()
      expect(mocks.openChanges).toHaveBeenCalledTimes(1)
      fireEvent.click(trigger)
      expect(trigger).toHaveAttribute("aria-expanded", "false")
      expect(mocks.openChanges.mock.calls).toEqual([[true], [false]])
    })

    it("waits for the known full query URL, then keeps normal navigation auto-collapse", () => {
      const shell = renderInboxLifecycle("/c/channels/s1/c1")
      act(() => shell.context.navigation.push(destination))
      fireEvent.click(screen.getByTestId(tid.inboxTrigger))
      shell.update({ frameHref: "/c/channels/s1", publishedHref: "/c/channels/s1" })
      expect(mocks.openChanges).not.toHaveBeenCalledWith(true)
      shell.update({ publishedHref: destination })
      expectVisibleInbox()
      shell.update({ publishedHref: "/c/channels/s1?from=other" })
      expect(screen.getByTestId(tid.inboxTrigger)).toHaveAttribute("aria-expanded", "false")
    })

    it("opens directly on a settled query list and defers a query-only pending commit", () => {
      const shell = renderInboxLifecycle(destination)
      fireEvent.click(screen.getByTestId(tid.inboxTrigger))
      expectVisibleInbox()
      fireEvent.click(screen.getByTestId(tid.inboxTrigger))
      const next = "/c/channels/s1?from=next"
      act(() => shell.context.navigation.push(next))
      fireEvent.click(screen.getByTestId(tid.inboxTrigger))
      expect(screen.getByTestId(tid.inboxTrigger)).toHaveAttribute("aria-busy", "true")
      shell.update({ publishedHref: next })
      expectVisibleInbox()
      expect(mocks.push).toHaveBeenCalledExactlyOnceWith(next)
    })

    it("waits for publication if the structural frame arrives without a local pending target", () => {
      const shell = renderInboxLifecycle("/c/channels/s1/c1")
      shell.update({ frameHref: "/c/channels/s1" })
      fireEvent.click(screen.getByTestId(tid.inboxTrigger))
      expect(mocks.openChanges).not.toHaveBeenCalledWith(true)
      shell.update({ publishedHref: destination })
      expectVisibleInbox()
      expect(mocks.push).not.toHaveBeenCalled()
    })

    it("cancels on the second click without cancelling navigation or reviving at the same URL", () => {
      const shell = renderInboxLifecycle("/c/channels/s1/c1")
      act(() => shell.context.navigation.push(destination))
      fireEvent.click(screen.getByTestId(tid.inboxTrigger))
      fireEvent.click(screen.getByTestId(tid.inboxTrigger))
      expect(shell.context.navigation.pendingHref).toBe(destination)
      shell.update({ frameHref: "/c/channels/s1", publishedHref: destination })
      shell.update({ frameHref: "/c/me", publishedHref: "/c/me" })
      shell.update({ frameHref: "/c/channels/s1", publishedHref: destination })
      expect(mocks.openChanges).not.toHaveBeenCalledWith(true)
      expect(screen.queryByTestId(tid.userBarExtension)).toBeNull()
    })

    it.each(["push", "pushImmediate", "replace", "resolver", "cancel", "Back"])(
      "discards a user-bar request on %s before a later identical destination", async (entry) => {
        const shell = renderInboxLifecycle("/c/channels/s1/c1")
        act(() => shell.context.navigation.push(destination))
        fireEvent.click(screen.getByTestId(tid.inboxTrigger))
        await act(async () => {
          const nav = shell.context.navigation
          if (entry === "push") nav.push("/c/me")
          if (entry === "pushImmediate") nav.pushImmediate("/c/me")
          if (entry === "replace") nav.replace("/c/me")
          if (entry === "resolver") await nav.resolveAndPush(async () => "/c/me")
          if (entry === "cancel") nav.cancelPendingNavigation()
          if (entry === "Back") window.dispatchEvent(new Event("popstate"))
        })
        shell.update({ frameHref: "/c/me", publishedHref: "/c/me" })
        shell.update({ frameHref: "/c/channels/s1", publishedHref: destination })
        expect(mocks.openChanges).not.toHaveBeenCalledWith(true)
      },
    )

    it.each(["profile", "update", "dismiss"])("cancels pending opening before the %s extension action", (action) => {
      const shell = renderInboxLifecycle("/c/channels/s1/c1")
      mocks.handlers.openProfile.mockClear()
      act(() => shell.context.navigation.push(destination))
      fireEvent.click(screen.getByTestId(tid.inboxTrigger))
      act(() => {
        const view = mocks.viewProps.current as Parameters<typeof ShellFrameView>[0]
        if (action === "profile") view.onUserBarOpenProfile("Viewer", {} as React.MouseEvent)
        if (action === "update") view.onUserBarOpenUpdate()
        if (action === "dismiss") view.dismissUserBarExtension()
      })
      shell.update({ frameHref: "/c/channels/s1", publishedHref: destination })
      expect(mocks.openChanges).not.toHaveBeenCalledWith(true)
      if (action === "profile") expect(mocks.handlers.openProfile).not.toHaveBeenCalled()
    })

    it.each(["mobile", "desktop"] as const)("dismisses open Inbox on %s onUserBarOpenProfile instead of opening profile until the next click", (breakpoint) => {
      const shell = renderInboxLifecycle("/c/channels/s1", breakpoint)
      mocks.handlers.openProfile.mockClear()
      fireEvent.click(screen.getByTestId(tid.inboxTrigger))
      expectVisibleInbox()

      act(() => {
        const view = mocks.viewProps.current as Parameters<typeof ShellFrameView>[0]
        view.onUserBarOpenProfile("Viewer", {} as React.MouseEvent)
      })
      expect(screen.queryByTestId(tid.userBarExtension)).toBeNull()
      expect(mocks.openChanges).toHaveBeenLastCalledWith(false)
      expect(mocks.handlers.openProfile).not.toHaveBeenCalled()

      ;(mocks.profile as Record<string, unknown>).profile = { data: { userId: "viewer" } }
      try {
        act(() => {
          const view = mocks.viewProps.current as Parameters<typeof ShellFrameView>[0]
          view.onUserBarOpenProfile("Viewer", {} as React.MouseEvent)
        })
        expect(mocks.handlers.openProfile).toHaveBeenCalledOnce()
        expect((mocks.viewProps.current as Parameters<typeof ShellFrameView>[0]).userBarExtension.active).toBe("profile")
      } finally {
        delete (mocks.profile as Record<string, unknown>).profile
      }
    })

    it("discards a pending user-bar request on account change", () => {
      const shell = renderInboxLifecycle("/c/channels/s1/c1")
      act(() => shell.context.navigation.push(destination))
      fireEvent.click(screen.getByTestId(tid.inboxTrigger))
      shell.update({ viewerId: "other" })
      shell.update({ viewerId: "viewer" })
      shell.update({ frameHref: "/c/channels/s1", publishedHref: destination })
      expect(mocks.openChanges).not.toHaveBeenCalledWith(true)
    })
  })

  describe("shared Open Inbox commit handoff", () => {
    it("opens once after exact frame, publication and auto-collapse, then dismisses Inbox on outside click without activating underlying controls", () => {
      const shell = renderInboxLifecycle()
      const overlay = screen.getByTestId(tid.inboxTrigger).closest("[data-slot='community-user-bar-overlay']")!
      expect(overlay).toHaveAttribute("inert")
      expect(overlay.classList.contains("hidden")).toBe(false)
      fireEvent.click(screen.getByRole("button", { name: "Open Inbox" }))
      expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/c/me")
      expect(shell.context.navigation.navigationPending).toBe(true)
      expect(screen.queryByTestId(tid.userBarExtension)).toBeNull()
      shell.update({ publishedHref: "/c/me" })
      expect(shell.context.navigation.navigationPending).toBe(true)
      expect(mocks.openChanges).not.toHaveBeenCalled()
      shell.update({ frameHref: "/c/me" })
      expect(shell.context.navigation.navigationPending).toBe(false)
      expectVisibleInbox()
      expect(mocks.openChanges).toHaveBeenCalledExactlyOnceWith(true)
      shell.update()
      expect(mocks.openChanges).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByRole("button", { name: "Outside action" }))
      expect(mocks.outsideAction).not.toHaveBeenCalled()
      expect(mocks.openChanges).toHaveBeenLastCalledWith(false)
      expect(screen.getByTestId(tid.inboxTrigger)).toHaveAttribute("aria-expanded", "false")
      fireEvent.click(screen.getByRole("button", { name: "Outside action" }))
      expect(mocks.outsideAction).toHaveBeenCalledTimes(1)
    })

    it("waits for publication when the exact frame settles first", () => {
      const shell = renderInboxLifecycle()
      fireEvent.click(screen.getByRole("button", { name: "Open Inbox" }))
      shell.update({ frameHref: "/c/me" })
      expect(shell.context.navigation.navigationPending).toBe(true)
      expect(mocks.openChanges).not.toHaveBeenCalled()
      shell.update({ publishedHref: "/c/me" })
      expectVisibleInbox()
      expect(mocks.openChanges).toHaveBeenCalledExactlyOnceWith(true)
    })

    it.each([["desktop", "/c/messages/unavailable"], ["mobile", "/c/me"]])(
      "keeps direct opening on %s at %s", (breakpoint, href) => {
        const shell = renderInboxLifecycle(href, breakpoint)
        act(() => shell.context.openInbox!())
        expect(mocks.push).not.toHaveBeenCalled()
        expectVisibleInbox()
        fireEvent.click(screen.getByTestId(tid.inboxTrigger))
        expect(screen.getByTestId(tid.inboxTrigger)).toHaveAttribute("aria-expanded", "false")
      },
    )

    it.each(["push", "replace", "resolver", "cancel", "Back"])(
      "discards the request on %s and does not revive on a later same URL", async (entry) => {
        const shell = renderInboxLifecycle()
        fireEvent.click(screen.getByRole("button", { name: "Open Inbox" }))
        await act(async () => {
          const nav = shell.context.navigation
          if (entry === "push") nav.push("/c/me/friends")
          if (entry === "replace") nav.replace("/c/me/friends")
          if (entry === "resolver") await nav.resolveAndPush(async () => "/c/me/friends")
          if (entry === "cancel") nav.cancelPendingNavigation()
          if (entry === "Back") window.dispatchEvent(new Event("popstate"))
        })
        shell.update({ publishedHref: "/c/me", frameHref: "/c/me" })
        shell.update({ publishedHref: "/c/me/friends", frameHref: "/c/me/friends" })
        shell.update({ publishedHref: "/c/me", frameHref: "/c/me" })
        expect(mocks.openChanges).not.toHaveBeenCalledWith(true)
        expect(screen.queryByTestId(tid.userBarExtension)).toBeNull()
      },
    )

    it("discards on account change even if the original account returns before the destination", () => {
      const shell = renderInboxLifecycle()
      fireEvent.click(screen.getByRole("button", { name: "Open Inbox" }))
      shell.update({ viewerId: "other-viewer" })
      shell.update({ viewerId: "viewer" })
      shell.update({ publishedHref: "/c/me", frameHref: "/c/me" })
      expect(mocks.openChanges).not.toHaveBeenCalledWith(true)
    })

    it("clears a synchronous push failure and cannot reopen on a later destination commit", () => {
      const shell = renderInboxLifecycle()
      mocks.push.mockImplementationOnce(() => { throw new Error("push failed") })
      act(() => { expect(() => shell.context.openInbox!()).toThrow("push failed") })
      expect(shell.context.navigation.navigationPending).toBe(false)
      expect(shell.context.navigation.pendingHref).toBeNull()
      shell.update({ publishedHref: "/c/me", frameHref: "/c/me" })
      expect(mocks.openChanges).not.toHaveBeenCalledWith(true)
    })

    it("loses the request on unmount", () => {
      const shell = renderInboxLifecycle()
      fireEvent.click(screen.getByRole("button", { name: "Open Inbox" }))
      shell.unmount()
      renderInboxLifecycle("/c/me")
      expect(mocks.openChanges).not.toHaveBeenCalledWith(true)
      expect(screen.queryByTestId(tid.userBarExtension)).toBeNull()
    })

    it("keeps a repeated external request pending until its latest exact commit", () => {
      const shell = renderInboxLifecycle()
      fireEvent.click(screen.getByRole("button", { name: "Open Inbox" }))
      act(() => shell.context.openInbox!())
      expect(mocks.push).toHaveBeenCalledTimes(2)
      expect(mocks.openChanges).not.toHaveBeenCalled()
      shell.update({ publishedHref: "/c/me", frameHref: "/c/me" })
      expectVisibleInbox()
      expect(mocks.openChanges).toHaveBeenCalledExactlyOnceWith(true)
    })
  })

  describe("accepted mobile parent return", () => {
    it.each([
      { entry: "button", child: "post", parent: "forum" },
      { entry: "system", child: "post", parent: "forum" },
      { entry: "button", child: "thread", parent: "text" },
      { entry: "system", child: "thread", parent: "text" },
    ] as const)("continues $child through its displayed $parent on $entry Back before parent publication", async ({ entry, child, parent }) => {
      const task = await returnToProjectedForum({ child, parent })
      const exit = holdReturnExit(screen.getByTestId(`return-leaf-${parent}`).closest<HTMLElement>("[data-slot='mobile-page']")!)
      repeatBack(entry, parent)
      repeatBack(entry, parent)
      await waitFor(() => expect(exit.animations).toHaveBeenCalled())
      await act(async () => exit.finish())
      expect(mocks.replace.mock.calls.map(args => args[0])).toEqual([`${returnRoot}/${parent}`, returnRoot])
      expect(task.context.navigation.pendingHref).toBe(returnRoot)
      expect(screen.getByRole("button", { name: "Outside action" })).toBeVisible()
      task.commit(`${returnRoot}/${parent}`)
      expect(task.context.navigation.pendingHref).toBe(returnRoot)
      expect(task.context.navigation.navigationPending).toBe(true)
      expect(screen.queryByTestId(`return-leaf-${child}`)).toBeNull()
      expect(screen.queryByTestId(`return-leaf-${parent}`)).toBeNull()
      task.commit(returnRoot)
      await waitFor(() => expect(task.context.navigation.navigationPending).toBe(false))
      expect(task.context.frame.href).toBe(returnRoot)
    })

    it("continues the accepted parent return through StrictMode lifecycle replay", async () => {
      const task = await returnToProjectedForum({ strict: true })
      const exit = holdReturnExit(screen.getByTestId("return-leaf-forum").closest<HTMLElement>("[data-slot='mobile-page']")!)
      repeatBack("button", "forum")
      await waitFor(() => expect(exit.animations).toHaveBeenCalled())
      await act(async () => exit.finish())
      expect(mocks.replace.mock.calls.map(args => args[0])).toEqual([returnForum, returnRoot])
      task.commit(returnRoot)
      await waitFor(() => expect(task.context.navigation.navigationPending).toBe(false))
      expect(screen.getByRole("button", { name: "Outside action" })).toBeVisible()
    })

    it.each(["frame-first", "publication-first", "during-exit"] as const)("preserves the next Back when the previous parent commits %s", async (order) => {
      const task = await returnToProjectedForum()
      task.commit(returnForum, { frame: order === "frame-first", published: order === "publication-first" })
      expect(task.context.navigation.navigationPending).toBe(true)
      expect(task.context.navigation.pendingHref).toBe(returnForum)
      const popup = screen.getByTestId("return-leaf-forum").closest<HTMLElement>("[data-slot='mobile-page']")!
      const exit = holdReturnExit(popup)
      repeatBack("button", "forum")
      await waitFor(() => expect(exit.animations).toHaveBeenCalled())
      expect(mocks.replace.mock.calls.map(args => args[0])).toEqual([returnForum])
      task.commit(returnForum)
      await waitFor(() => expect(task.context.navigation.navigationPending).toBe(false))
      expect(popup).toHaveAttribute("data-closed")
      await act(async () => exit.finish())
      expect(mocks.replace.mock.calls.map(args => args[0])).toEqual([returnForum, returnRoot])
      expect(task.context.navigation.pendingHref).toBe(returnRoot)
      expect(screen.queryByTestId("return-leaf-post")).toBeNull()
    })

    it("coalesces a repeated destination from the departed page without cancelling the displayed parent", async () => {
      const task = await returnToProjectedForum()
      act(() => mocks.registerUiHandlers.mock.calls.at(-1)![0].goBackMobile(returnForum))
      expect(mocks.replace.mock.calls.map(args => args[0])).toEqual([returnForum])
      expect(task.context.navigation.pendingHref).toBe(returnForum)
      expect(screen.getByTestId("return-leaf-forum")).toBeVisible()
    })

    it.each(["newer intent", "retired owner", "retired access"] as const)("retires a second closing return after a %s", async (boundary) => {
      const task = await returnToProjectedForum()
      const exit = holdReturnExit(screen.getByTestId("return-leaf-forum").closest<HTMLElement>("[data-slot='mobile-page']")!)
      repeatBack("button", "forum")
      await waitFor(() => expect(exit.animations).toHaveBeenCalled())
      task.commit(returnForum)
      act(() => {
        if (boundary === "newer intent") task.context.navigation.push(`${returnRoot}/other`)
        else if (boundary === "retired owner") task.retireOwner()
        else task.retireAccess()
      })
      await act(async () => exit.finish())
      expect(mocks.replace.mock.calls.map(args => args[0])).toEqual([returnForum])
      expect(task.context.navigation.pendingHref).not.toBe(returnRoot)
    })

    it("returns from a fully committed forum to the semantic server list", async () => {
      const task = await returnToProjectedForum()
      task.commit(returnForum)
      await waitFor(() => expect(task.context.navigation.navigationPending).toBe(false))
      expect(task.context.frame.href).toBe(returnForum)
      const exit = holdReturnExit(screen.getByTestId("return-leaf-forum").closest<HTMLElement>("[data-slot='mobile-page']")!)
      fireEvent.click(screen.getByRole("button", { name: "Back forum" }))
      await waitFor(() => expect(exit.animations).toHaveBeenCalled())
      await act(async () => exit.finish())
      expect(mocks.replace.mock.calls.map(args => args[0])).toEqual([returnForum, returnRoot])
      const panel = document.querySelector<HTMLElement>("[data-slot='community-main-panel-content']")!
      expect(panel).toHaveAttribute("hidden")
      expect(panel).toHaveAttribute("inert")
      expect(screen.queryByTestId("return-leaf-post")).toBeNull()
      task.commit(returnRoot)
      await waitFor(() => expect(task.context.navigation.navigationPending).toBe(false))
      expect(task.context.frame.href).toBe(returnRoot)
      expect(screen.getByRole("button", { name: "Outside action" })).toBeVisible()
    })

    it.each(["button", "system"] as const)("still cancels an ordinary forward navigation on %s Back", async (entry) => {
      const task = renderPostReturnLifecycle()
      const destination = `${returnRoot}/other`
      act(() => task.context.navigation.push(destination))
      await waitFor(() => expect(screen.getByTestId("return-leaf-other")).toBeVisible())
      expect(task.context.navigation.pendingHref).toBe(destination)
      expect(task.context.frame.href).toBe(returnPost)
      repeatBack(entry, "other")
      expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(returnPost)
      await waitFor(() => expect(task.context.navigation.navigationPending).toBe(false))
      expect(screen.getByTestId("return-leaf-post")).toBeVisible()
      expect(screen.queryByTestId("return-leaf-other")).toBeNull()
    })

    it.each(["newer intent", "retired owner", "retired access"] as const)("does not publish an old closing return after a %s", async (boundary) => {
      const task = renderPostReturnLifecycle()
      const exit = holdReturnExit(screen.getByTestId("return-leaf-post").closest<HTMLElement>("[data-slot='mobile-page']")!)
      fireEvent.click(screen.getByRole("button", { name: "Back post" }))
      await waitFor(() => expect(exit.animations).toHaveBeenCalled())
      act(() => {
        if (boundary === "newer intent") task.context.navigation.push(`${returnRoot}/other`)
        else if (boundary === "retired owner") task.retireOwner()
        else task.retireAccess()
      })
      await act(async () => exit.finish())
      expect(mocks.replace).not.toHaveBeenCalled()
      expect(task.context.navigation.pendingHref).toBe(boundary === "newer intent" ? `${returnRoot}/other` : null)
      expect(screen.queryByTestId("return-leaf-forum")).toBeNull()
    })
  })

it.each(["header", "native"].flatMap(mode => ["/c/channels/s2/c2", "/c/messages/unavailable"].map(href => ({ mode, href }))))("exits visible pending $href before cancelling through $mode Back", async ({ mode, href }) => {
  const matchMedia = window.matchMedia.bind(window)
  vi.spyOn(window, "matchMedia").mockImplementation(media => Object.defineProperty(matchMedia(media), "matches", { value: media === "(max-width: 639px)" }))
  mocks.breakpoint.current = "mobile"
  mocks.currentHref.current = "/c/channels/s1"
  mocks.pendingHref.current = href
  mocks.navigationPending.current = true
  const view = render(createElement(ShellFrame, { ...baseProps, frameHref: mocks.currentHref.current }))
  let settle!: (finished: boolean) => void
  const exitEntry = vi.fn(() => new Promise<boolean>(resolve => { settle = resolve }))
  const ref = mocks.viewProps.current.mobileMotionRef as { current: unknown }
  ref.current = { exitEntry, resetExit: vi.fn(), isExiting: () => false }
  expect(checkpoint()).toMatchObject({ surface: "detail", targetHref: href })
  act(() => {
    if (mode === "native") window.dispatchEvent(new Event("alook:native-back", { cancelable: true }))
    else mocks.registerUiHandlers.mock.calls.at(-1)![0].goBackMobile()
  })
  expect(exitEntry).toHaveBeenCalledOnce()
  expect(mocks.replace).not.toHaveBeenCalled()
  await act(async () => settle(true))
  expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/channels/s1", { resume: true })
  view.unmount()
})

it.each(["header", "native"])("cancels an ordinary pending cross-scope target through the same %s Back handler", mode => {
  mocks.breakpoint.current = "mobile"
  mocks.currentHref.current = "/c/channels/s1/c1"
  mocks.pendingHref.current = "/c/me/friends?tab=new"
  mocks.navigationPending.current = true
  const view = render(createElement(ShellFrame, { ...baseProps, frameHref: "/c/channels/s1/c1" }))
  act(() => {
    if (mode === "native") window.dispatchEvent(new Event("alook:native-back", { cancelable: true }))
    else mocks.registerUiHandlers.mock.calls.at(-1)?.[0].goBackMobile()
  })
  expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/channels/s1/c1")
  view.unmount()
})

it("dismisses attachment preview, forwarded messages, image preview, page, and profile overlays before navigatePath pushes", () => {
  const callOrder: string[] = []
  mocks.profile.closeProfile.mockImplementation(() => { callOrder.push("closeProfile") })
  mocks.profile.closePreview.mockImplementation(() => { callOrder.push("closePreview") })
  mocks.profile.onAttachmentPreviewOpenChange.mockImplementation((open: boolean) => { callOrder.push(`attachment:${open}`) })
  mocks.profile.onForwardedPreviewOpenChange.mockImplementation((open: boolean) => { callOrder.push(`forwarded:${open}`) })
  mocks.profile.onActivePageOpenChange.mockImplementation((open: boolean) => { callOrder.push(`page:${open}`) })
  mocks.push.mockImplementation((href: string) => { callOrder.push(`push:${href}`) })

  const view = render(createElement(ShellFrame, { ...baseProps, frameHref: "/c/channels/s1/c1" }))
  const navigatePath = getCommunityRuntime(queryClient).ui.get().uiHandlers.navigatePath
  expect(navigatePath).toBeTypeOf("function")

  act(() => {
    navigatePath!("/c/me/privacy?bot=bot-moose&filter=builtin.emails")
  })

  expect(callOrder).toEqual([
    "closeProfile",
    "closePreview",
    "attachment:false",
    "forwarded:false",
    "page:false",
    "push:/c/me/privacy?bot=bot-moose&filter=builtin.emails",
  ])
  view.unmount()
})

it("keeps LazyDesktopTabsHost stably mounted across community-root-redirect inside shell theme scope with one portal host", async () => {
  mocks.desktopNative = true
  mocks.desktopTabsMounts = 0
  mocks.desktopTabsUnmounts = 0
  mocks.desktopTabsPortalHost.current = null
  mocks.lifecycle = true
  mocks.breakpoint.current = "desktop"
  mocks.currentHref.current = "/c"

  const view = render(createElement(ShellFrame, { ...baseProps, frameHref: "/c" }))
  try {
    const hostEl = await screen.findByTestId("mock-desktop-tabs-host")
    const scopeEl = hostEl.closest<HTMLElement>('[data-slot="community-desktop-tabs-scope"]')
    expect(scopeEl).not.toBeNull()
    expect(scopeEl).toHaveClass("alook-tn", "contents")
    expect(scopeEl).toHaveAttribute("data-tn-mode")

    const shellPortalHosts = document.body.querySelectorAll(`[${THEME_PORTAL_HOST_ATTR}="shell"]`)
    expect(shellPortalHosts).toHaveLength(1)
    expect(mocks.desktopTabsPortalHost.current).toBe(shellPortalHosts[0])
    expect(mocks.desktopTabsMounts).toBe(1)
    expect(mocks.desktopTabsUnmounts).toBe(0)

    // Settling from community-root-redirect (/c) to a concrete channel must not remount DesktopTabsHost.
    mocks.currentHref.current = "/c/channels/s1/c1"
    view.rerender(createElement(ShellFrame, { ...baseProps, frameHref: "/c/channels/s1/c1" }))
    expect(screen.getByTestId("mock-desktop-tabs-host")).toBe(hostEl)
    expect(mocks.desktopTabsMounts).toBe(1)
    expect(mocks.desktopTabsUnmounts).toBe(0)
    expect(document.body.querySelectorAll(`[${THEME_PORTAL_HOST_ATTR}="shell"]`)).toHaveLength(1)
  } finally {
    view.unmount()
    mocks.desktopNative = false
  }
  expect(mocks.desktopTabsUnmounts).toBe(1)
  expect(document.body.querySelectorAll(`[${THEME_PORTAL_HOST_ATTR}="shell"]`)).toHaveLength(0)
})

it("registers openUserSettings uiHandler that dismisses an active Inbox extension before opening UserSettings on the requested tab", () => {
  mocks.profile.openUserSettings.mockReset()
  const onInboxOpenChange = vi.fn()
  const prevInbox = mocks.inbox
  mocks.inbox = { open: true, onOpenChange: onInboxOpenChange }
  const view = render(createElement(ShellFrame, baseProps))
  try {
    const onUserBarInboxOpenChange = mocks.viewProps.current.onUserBarInboxOpenChange as (open: boolean) => void
    act(() => {
      onUserBarInboxOpenChange(true)
    })
    const openUserSettings = getCommunityRuntime(queryClient).ui.get().uiHandlers.openUserSettings
    expect(openUserSettings).toBeTypeOf("function")

    act(() => {
      openUserSettings!("appearance")
    })
    expect(onInboxOpenChange).toHaveBeenCalledWith(false)
    expect(mocks.profile.openUserSettings).toHaveBeenCalledExactlyOnceWith("appearance")
  } finally {
    view.unmount()
    mocks.inbox = prevInbox
  }
})

it("toggles Inbox on Cmd+I without a focused desktop slot and preserves CommunityRouteContext identity", () => {
  const inboxState = { open: false }
  const onInboxOpenChange = vi.fn((next: boolean) => { inboxState.open = next })
  const prevInbox = mocks.inbox
  mocks.inbox = {
    get open() { return inboxState.open },
    onOpenChange: onInboxOpenChange,
  }
  mocks.breakpoint.current = "desktop"
  mocks.currentHref.current = "/c/channels/s1/c1"
  const capturedContexts: unknown[] = []
  function RouteContextProbe() {
    capturedContexts.push(useCommunityRouteFrame())
    return null
  }
  const view = render(
    createElement(ShellFrame, { ...baseProps, frameHref: "/c/channels/s1/c1" }, createElement(RouteContextProbe)),
  )
  try {
    const initialContext = capturedContexts.at(-1)
    act(() => {
      fireEvent.keyDown(window, { key: "i", metaKey: true })
    })
    expect(onInboxOpenChange).toHaveBeenLastCalledWith(true)
    expect((mocks.viewProps.current.userBarExtension as { active: string }).active).toBe("inbox")

    act(() => {
      fireEvent.keyDown(window, { key: "i", metaKey: true })
    })
    expect(onInboxOpenChange).toHaveBeenLastCalledWith(false)
    expect((mocks.viewProps.current.userBarExtension as { active: string }).active).toBe("none")
    expect(capturedContexts.at(-1)).toBe(initialContext)
  } finally {
    view.unmount()
    mocks.inbox = prevInbox
  }
})

it("clears desktop tab bridge and triggers document update discovery when LazyDesktopTabsHost fails", async () => {
  mocks.desktopNative = true
  mocks.desktopTabsLoadControl.current = null
  mocks.discoverDocumentUpdate.mockClear()
  mocks.breakpoint.current = "desktop"
  mocks.currentHref.current = "/c/channels/s1/c1"
  const view = render(createElement(ShellFrame, { ...baseProps, frameHref: "/c/channels/s1/c1" }))
  try {
    const loadControl = mocks.desktopTabsLoadControl.current as { onFailure?: () => void } | null
    expect(loadControl?.onFailure).toBeTypeOf("function")
    act(() => {
      loadControl?.onFailure?.()
    })
    expect(mocks.discoverDocumentUpdate).toHaveBeenCalledWith({ reloadIfClean: true, force: true })
  } finally {
    view.unmount()
    mocks.desktopNative = false
  }
})

})
