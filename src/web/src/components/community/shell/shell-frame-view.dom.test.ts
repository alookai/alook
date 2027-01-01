import { createElement, useLayoutEffect, useState, type ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, createMatchMediaMock, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { useOpenDesktopPane } from "@/contexts/community/desktop-pane-context"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import * as themeStyles from "@/lib/theme/theme-styles"
import * as surfaceContinuityMotion from "@/hooks/use-surface-continuity-motion"
import { resolveSidebarRailOrderIndex, ShellFrameView } from "./shell-frame-view"
import { clearLoadedDmRoute, registerLoadedDmRoute } from "./dm-route-cache"
import { DmRoute } from "@/components/community/channels/dm/dm-route"
import { CommunitySessionPendingFrame } from "./community-session-pending-frame"
import { normalizeCommunityHref, resolveCommunityCheckpointPlan, type CommunityCheckpointPlan, type CommunitySurface } from "@/lib/community/navigation/community-route"
import {
  COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE,
  COMMUNITY_SIDEBAR_MIN_WIDTH,
  desktopUserBarInitialOverlayCssWidth,
} from "./shell-frame-geometry"

vi.mock("./mobile-page", () => ({ MobilePage: ({ children }: { children: ReactNode }) => children }))

const mocks = vi.hoisted(() => ({
  onLayoutChanged: vi.fn(),
  dmMount: vi.fn(),
  dmUnmount: vi.fn(),
  defaultLayout: {
    current: undefined as { sidebar: number; main: number } | undefined,
  },
  hydratedClient: {
    current: true,
  },
  defaultLayoutOptions: vi.fn(),
  groupProps: vi.fn(),
  handleProps: vi.fn(),
  panelProps: vi.fn(),
  sidebarPanelHandle: {
    getSize: vi.fn(),
    resize: vi.fn(),
  },
  panelGroupHandle: {
    getLayout: vi.fn(),
    setLayout: vi.fn(),
  },
  sidebarElement: {
    current: null as HTMLElement | null,
  },
  railProps: vi.fn(),
  overlayProps: vi.fn(),
  pendingProps: vi.fn(),
  channelSkeletonProps: vi.fn(),
  userBarProps: vi.fn(),
  runningBots: [] as Array<{ id: string }>,
}))

vi.mock("@/components/community/channels/dm/dm-route", () => ({
  DmRoute: ({ dmId, routeCommitted }: { dmId: string; routeCommitted: boolean }) => {
    useLayoutEffect(() => { mocks.dmMount(dmId); return () => { mocks.dmUnmount(dmId) } }, [dmId])
    return createElement("main", { "data-dm-target": dmId, "data-committed": String(routeCommitted) }, "Cached DM")
  },
}))
vi.mock("./community-me-routes-bundle", async () => ({
  DmRoute: (await import("@/components/community/channels/dm/dm-route")).DmRoute,
}))
beforeAll(async () => {
  await import("./community-me-routes-bundle")
})
vi.mock("./community-module-route", () => ({
  CommunityModuleRoute: ({href, routeCommitted}: {href: string; routeCommitted: boolean}) => createElement("main", {"data-module-target": href, "data-committed": String(routeCommitted)}, createElement("input", {"aria-label": "Retained module state"})),
}))
vi.mock("react-resizable-panels", () => ({
  useDefaultLayout: (options: Record<string, unknown>) => {
    mocks.defaultLayoutOptions(options)
    return {
      defaultLayout: mocks.defaultLayout.current,
      onLayoutChanged: mocks.onLayoutChanged,
    }
  },
}))
vi.mock("@/hooks/use-hydrated-client", () => ({
  useHydratedClient: () => mocks.hydratedClient.current,
}))
vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => "desktop",
  useIsMobile: () => false,
}))
vi.mock("@/hooks/community/use-running-owned-bots", () => ({
  useRunningOwnedBots: () => ({
    runningBots: mocks.runningBots,
    initialLoading: false,
    unavailable: false,
  }),
}))
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children, ...props }: Record<string, unknown>) => {
    useLayoutEffect(() => {
      const groupRef = props.groupRef as { current: unknown } | undefined
      if (!groupRef) return
      groupRef.current = mocks.panelGroupHandle
      return () => { groupRef.current = null }
    }, [props.groupRef])
    mocks.groupProps(props)
    return createElement("div", { "data-panel-group": "", className: props.className }, children as ReactNode)
  },
  ResizablePanel: ({ children, ...props }: Record<string, unknown>) => {
    useLayoutEffect(() => {
      if (props.id !== "sidebar") return
      const panelRef = props.panelRef as { current: unknown } | undefined
      if (!panelRef) return
      panelRef.current = mocks.sidebarPanelHandle
      return () => { panelRef.current = null }
    }, [props.id, props.panelRef])
    mocks.panelProps(props)
    return createElement("div", {
      ref: (node: HTMLDivElement | null) => {
        if (props.id !== "sidebar") return
        mocks.sidebarElement.current = node
        if (node && !node.style.width) node.style.width = "317px"
      },
      "data-slot": "resizable-panel",
      "data-testid": props.id,
      "data-mobile-active": props["data-mobile-active"],
      "data-mobile-hidden": props["data-mobile-hidden"],
      hidden: props.hidden,
      className: props.className,
    }, children as ReactNode)
  },
  ResizableHandle: (props: Record<string, unknown>) => {
    mocks.handleProps(props)
    return createElement("div", {
      "data-panel-handle": "",
      className: props.className,
      ref: (node: HTMLDivElement | null) => {
        const elementRef = props.elementRef as { current: HTMLDivElement | null }
        elementRef.current = node
      },
    })
  },
}))
vi.mock("@/components/ui/app-surface", () => ({
  AppSurface: ({ children, ...props }: Record<string, unknown>) => createElement("div", { ...props, "data-app-surface": "" }, children as ReactNode),
}))
vi.mock("./shell", () => ({
  Shell: ({ children, ...props }: Record<string, unknown>) => createElement("div", { ...props, "data-shell-root": "" }, children as ReactNode),
}))
vi.mock("./server-sidebar-slot", () => ({ ServerSidebarSlot: () => null }))
vi.mock("./dm-sidebar-slot", () => ({ DmSidebarSlot: () => null }))
vi.mock("./rail/server-rail", () => ({
  ServerRail: (props: Record<string, unknown>) => {
    mocks.railProps(props)
    return createElement("div", { "data-server-rail": "" })
  },
  ServerRailPending: () => createElement("div", { "data-server-rail-pending": "" }),
}))
vi.mock("./user-bar/user-bar", () => ({
  UserBar: (props: Record<string, unknown>) => {
    mocks.userBarProps(props)
    return createElement("div", { "data-user-bar": "" })
  },
  UserBarSkeleton: () => createElement("div", { "data-user-bar-skeleton": "" }),
}))
vi.mock("./inbox/community-inbox-popover", () => ({
  InboxPopover: () => createElement("div", { "data-inbox-popover": "" }),
}))
vi.mock("./shell-frame-overlays", () => ({
  ShellFrameOverlays: (props: Record<string, unknown>) => {
    mocks.overlayProps(props)
    return createElement("div", { "data-shell-overlays": "" })
  },
}))
vi.mock("./community-pending-frame", () => ({
  CommunityPendingFrame: (props: Record<string, unknown>) => {
    mocks.pendingProps(props)
    return createElement("div", {
      "data-channel-loading-frame": "",
    })
  },
}))
vi.mock("@/components/community/channels/sidebar/channel-sidebar", () => ({
  ChannelSidebarSkeleton: (props: Record<string, unknown>) => {
    mocks.channelSkeletonProps(props)
    return createElement("div", { "data-channel-sidebar-skeleton": "" })
  },
}))
vi.mock("@/components/community/channels/dm/dm-sidebar-skeleton", () => ({
  DmSidebarSkeleton: () => createElement("div", { "data-dm-sidebar-skeleton": "" }),
}))

function latestProps(capture: ReturnType<typeof vi.fn>, id?: string) {
  const props = capture.mock.calls
    .toReversed()
    .map(([value]) => value as Record<string, unknown>)
    .find((value) => id === undefined || value.id === id)
  if (!props) throw new Error(`Expected captured props${id ? ` for ${id}` : ""}`)
  return props
}

function committedCheckpoint(
  href: string,
  surface: CommunitySurface,
): CommunityCheckpointPlan {
  return {
    mode: "committed",
    surface,
    targetHref: href,
    rail: { kind: "keep" },
    sidebar: { kind: "keep" },
    main: { kind: "keep" },
  }
}

function sameScopePendingCheckpoint(
  committedHref: string,
  committedSurface: CommunitySurface,
  targetHref: string,
): CommunityCheckpointPlan {
  return {
    ...committedCheckpoint(committedHref, committedSurface),
    mode: "same-scope-leaf",
    targetHref,
  }
}

type ShellFrameViewProps = React.ComponentProps<typeof ShellFrameView>
type ShellExtensionProps = Pick<
  ShellFrameViewProps,
  | "children"
  | "inboxOpening"
  | "userBarExtension"
  | "daemonUpdate"
  | "onUserBarInboxOpenChange"
  | "onUserBarOpenProfile"
  | "onUserBarOpenUpdate"
  | "dismissUserBarExtension"
>

const rail = { railProps: { activeServerId: "s1" } } as unknown as ShellFrameViewProps["rail"]
const profile = {
  currentUser: { id: "u1", name: "User", avatar: "U" },
  openProfile: vi.fn(),
  openUserSettings: vi.fn(),
  profile: {
    initialStatusEmoji: "🌱",
    initialStatusText: "Growing",
  },
} as unknown as ShellFrameViewProps["profile"]
const inbox = {
  popoverProps: { unreads: [], unreadDms: [], mentions: [], marked: [], onOpenForumThread: vi.fn() },
  hasUnread: false,
  open: false,
  onOpenChange: vi.fn(),
} as unknown as ShellFrameViewProps["inbox"]
const extensionProps = {
  children: null,
  inboxOpening: false,
  userBarExtension: { active: "none", updateTargetMachineIds: [] },
  daemonUpdate: { update: null, eligibleMachines: [], request: vi.fn() },
  onUserBarInboxOpenChange: vi.fn(),
  onUserBarOpenProfile: vi.fn(),
  onUserBarOpenUpdate: vi.fn(),
  dismissUserBarExtension: vi.fn(),
} as unknown as ShellExtensionProps

let animateDescriptor: PropertyDescriptor | undefined

const defaultSidebar = () => createElement("sidebar-content")

function shellProps(overrides: Record<string, unknown> = {}) {
  return {
    ...extensionProps,
    breakpoint: "desktop" as const,
    checkpoint: committedCheckpoint("/c/me", "list"),
    sidebar: defaultSidebar,
    rail,
    profile,
    inbox,
    ...overrides,
  }
}

function renderShell(overrides: Record<string, unknown> = {}, child: ReactNode = createElement("main-content")) {
  return render(createElement(ShellFrameView, shellProps(overrides), child))
}

function stubElementAnimate() {
  const animate = vi.fn<(...args: unknown[]) => {
    cancel: ReturnType<typeof vi.fn>
    addEventListener: ReturnType<typeof vi.fn>
    removeEventListener: ReturnType<typeof vi.fn>
  }>(() => ({
    cancel: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
  Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: animate })
  return animate
}

describe("ShellFrameView", () => {
  it("keeps neutral root presentation under the same host before a target consumer takes over", () => {
    const common = shellProps({ breakpoint: "unknown" as const, sidebar: () => null })
    const root: CommunityCheckpointPlan = { ...committedCheckpoint("/c", "list"), main: { kind: "module-route", href: "/c", module: "route-resolution" } }
    const target: CommunityCheckpointPlan = { ...committedCheckpoint("/c/me/friends", "list"), main: { kind: "module-route", href: "/c/me/friends", module: "friends" } }
    const view = render(createElement(ShellFrameView, { ...common, checkpoint: root }))
    expect(view.container.querySelector('[data-slot="community-shell-root"]')).toBeNull()
    expect(view.container.querySelector('[aria-label="Loading Alook"][aria-busy="true"]')).not.toBeNull()
    expect(view.container.querySelector('[data-server-rail], [data-user-bar], [data-shell-overlays]')).toBeNull()
    expect(view.container.querySelector('[data-module-target="/c"]')).not.toBeNull()
    view.rerender(createElement(ShellFrameView, { ...common, breakpoint: "desktop", checkpoint: target, routeCommitted: false }))
    const input = view.getByRole("textbox") as HTMLInputElement
    input.value = "Target draft"
    expect(view.container.querySelector('[data-slot="community-shell-root"]')).not.toBeNull()
    view.rerender(createElement(ShellFrameView, { ...common, breakpoint: "desktop", checkpoint: target, routeCommitted: true }))
    expect(view.getByRole("textbox")).toBe(input)
    expect(input).toHaveValue("Target draft")
  })

  beforeEach(() => {
    vi.unstubAllGlobals()
    mocks.onLayoutChanged.mockClear()
    mocks.dmMount.mockClear()
    mocks.dmUnmount.mockClear()
    mocks.groupProps.mockClear()
    mocks.handleProps.mockClear()
    mocks.panelProps.mockClear()
    mocks.sidebarPanelHandle.getSize.mockReset()
    mocks.sidebarPanelHandle.getSize.mockReturnValue({
      asPercentage: 24,
      inPixels: 317,
    })
    mocks.sidebarPanelHandle.resize.mockReset()
    mocks.panelGroupHandle.getLayout.mockReset()
    mocks.panelGroupHandle.setLayout.mockReset()
    mocks.sidebarElement.current = null
    mocks.defaultLayoutOptions.mockClear()
    mocks.railProps.mockClear()
    mocks.overlayProps.mockClear()
    mocks.pendingProps.mockClear()
    mocks.channelSkeletonProps.mockClear()
    mocks.userBarProps.mockClear()
    mocks.runningBots = []
    mocks.defaultLayout.current = undefined
    mocks.hydratedClient.current = true
    animateDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate")
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })))
  })

  afterEach(() => {
    document.documentElement.removeAttribute(COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE)
    if (animateDescriptor) Object.defineProperty(HTMLElement.prototype, "animate", animateDescriptor)
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).animate
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each(["/c/channels/s2/c2?threadView=full", "/c/me/friends?tab=new", "/c/me/bots?audit=b1", "/c/me/machines?reconnect=m1"])("retains the selected real-consumer slot through commit for %s", href => {
    const source = {...normalizeCommunityHref("/c/channels/s1/c1"), revision: 1}
    const target = {...normalizeCommunityHref(href.split("?")[0]!), revision: 2}
    const props = (committed: boolean) => ({...extensionProps, breakpoint: "desktop" as const, routeCommitted: committed, rail, profile, inbox,
      sidebar: () => createElement("sidebar-content"), checkpoint: resolveCommunityCheckpointPlan({committedFrame: committed ? target : source, targetHref: href, pending: !committed, targetReady: true})})
    const view = render(createElement(ShellFrameView, props(false), createElement("old-next-page")))
    const body = view.container.querySelector("[data-module-target]")!
    const input = view.getByLabelText("Retained module state") as HTMLInputElement
    input.value = "Retained"
    expect(body).toHaveAttribute("data-module-target", href)
    expect(body).toHaveAttribute("data-committed", "false")
    expect(view.container.querySelector("old-next-page")).toBeNull()
    view.rerender(createElement(ShellFrameView, props(true), createElement("new-next-page")))
    expect(view.container.querySelector("[data-module-target]")).toBe(body)
    expect(view.getByLabelText("Retained module state")).toBe(input)
    expect(input).toHaveValue("Retained")
    expect(body).toHaveAttribute("data-committed", "true")
    expect(view.container.querySelector("new-next-page")).toBeNull()
  })

  it("mounts the selected DM before Next publication and retains the same body at commit", async () => {
    const props = (dmId: string, routeCommitted = false) => ({
      ...extensionProps, breakpoint: "desktop" as const, routeCommitted, rail, profile, inbox,
      sidebar: () => createElement("sidebar-content"),
      checkpoint: { ...committedCheckpoint(`/c/me/${dmId}`, "detail"),
        main: { kind: "dm-route" as const, dmId, href: `/c/me/${dmId}` } },
    })
    const view = render(createElement(ShellFrameView, props("a"), createElement("old-next-page")))
    await waitFor(() => {
      expect(view.container.querySelector('[data-dm-target="a"]')).toHaveAttribute("data-committed", "false")
    })
    const body = view.container.querySelector('[data-dm-target="a"]')!
    expect(view.container.querySelector("old-next-page")).toBeNull()
    view.rerender(createElement(ShellFrameView, props("a", true), createElement("new-next-page")))
    expect(view.container.querySelector('[data-dm-target="a"]')).toBe(body)
    expect(body).toHaveAttribute("data-committed", "true")
    expect(mocks.dmMount).toHaveBeenCalledExactlyOnceWith("a")
    view.rerender(createElement(ShellFrameView, props("b")))
    view.rerender(createElement(ShellFrameView, props("c")))
    expect(view.container.querySelectorAll("[data-dm-target]")).toHaveLength(1)
    expect(view.container.querySelector('[data-dm-target="c"]')).toHaveAttribute("data-committed", "false")
    expect(mocks.dmUnmount.mock.calls.map(([id]) => id)).toEqual(["a", "b"])
    view.rerender(createElement(ShellFrameView, props("a", true)))
    expect(view.container.querySelector('[data-dm-target="a"]')).toHaveAttribute("data-committed", "true")
  })

  it("keeps responsive detail shell zones while the breakpoint is unknown", async () => {
    const renderer = renderShell({
      breakpoint: "unknown",
      checkpoint: committedCheckpoint("/c/me/dm_1", "detail"),
    })
    expect(renderer.container.querySelectorAll("[data-channel-loading-frame]")).toHaveLength(0)
    const initialRailWrapper = renderer.container.querySelector('[class*="invisible sm:visible sm:contents"]')!
    expect(initialRailWrapper).toHaveAttribute("inert")
    expect(initialRailWrapper).toHaveAttribute("aria-hidden", "true")
    expect(renderer.container.querySelector('[data-slot="community-shell-body"]')).not.toBeNull()
    expect(renderer.container.querySelector('[data-app-surface]')).not.toBeNull()
    expect(renderer.container.querySelectorAll("sidebar-content")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("[data-user-bar]")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("main-content")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("[data-shell-overlays]")).toHaveLength(0)
    expect(latestProps(mocks.panelProps, "sidebar")["data-mobile-hidden"]).toBe(true)
    expect(latestProps(mocks.panelProps, "main")["data-mobile-active"]).toBe(true)
    expect(latestProps(mocks.panelProps, "main")["data-mobile-layer"]).toBe(true)
    expect(latestProps(mocks.panelProps, "main")["data-mobile-hidden"]).toBeUndefined()
    expect(latestProps(mocks.groupProps)).toBeDefined()
    expect(latestProps(mocks.panelProps, "sidebar").hidden).toBeUndefined()
    expect(latestProps(mocks.panelProps, "main").hidden).toBeUndefined()
    expect(latestProps(mocks.panelProps, "sidebar").disabled).toBe(true)
    expect(latestProps(mocks.panelProps, "main").disabled).toBe(true)
    expect(latestProps(mocks.handleProps).disabled).toBe(true)
    expect(renderer.container.querySelector(
      '[data-slot="community-sidebar-panel-content"]',
    )?.className).toContain("max-sm:hidden")
  })

  it("projects the shared live running-bot count into the User Bar", () => {
    mocks.runningBots = [{ id: "bot_1" }, { id: "bot_2" }]
    const renderer = renderShell()

    expect(latestProps(mocks.userBarProps).user).toMatchObject({
      id: "u1",
      runningBotCount: 2,
    })
    renderer.unmount()
  })

  it("keeps rail, sidebar, and UserBar in the unknown list shell", async () => {
    const renderer = renderShell({ breakpoint: "unknown" })
    expect(renderer.container.querySelectorAll("[data-server-rail]")).toHaveLength(1)
    expect(renderer.container.querySelector("[data-community-rail]")).not.toHaveAttribute("inert")
    expect(renderer.container.querySelector("[data-community-rail]")).not.toHaveAttribute("aria-hidden")
    expect(renderer.container.querySelectorAll("sidebar-content")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("[data-user-bar]")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("[data-channel-loading-frame]")).toHaveLength(0)
    expect(renderer.container.querySelectorAll("main-content")).toHaveLength(1)
    expect(latestProps(mocks.panelProps, "sidebar")["data-mobile-active"]).toBe(true)
    expect(latestProps(mocks.panelProps, "main")["data-mobile-hidden"]).toBe(true)
    expect(renderer.container.querySelector(
      '[data-slot="community-main-panel-content"]',
    )?.className).toContain("max-sm:hidden")
  })

  it("keeps the desktop panel geometry, order, and seeded overlay call", async () => {
    const sidebar = vi.fn(defaultSidebar)
    const renderer = renderShell({
      checkpoint: committedCheckpoint("/c/channels/s1/c1", "detail"),
      sidebar,
      extraDialogs: createElement("extra-dialog"),
    })

    const shell = renderer.container.querySelector("[data-shell-root]")!
    expect(shell.querySelector("[data-community-rail]")).not.toHaveAttribute("inert")
    expect(shell.querySelector("[data-community-rail]")).not.toHaveAttribute("aria-hidden")
    const hostTypes = [...shell.querySelectorAll("*")].map((node) => (
      node.hasAttribute("data-server-rail") ? "server-rail"
        : node.hasAttribute("data-app-surface") ? "app-surface"
        : node.hasAttribute("data-user-bar") ? "user-bar"
        : node.hasAttribute("data-shell-overlays") ? "shell-overlays" : node.tagName
    ))
    expect(hostTypes.indexOf("server-rail")).toBeLessThan(hostTypes.indexOf("app-surface"))
    expect(hostTypes.indexOf("app-surface")).toBeLessThan(hostTypes.indexOf("user-bar"))
    expect(hostTypes.indexOf("user-bar")).toBeLessThan(hostTypes.indexOf("shell-overlays"))
    expect(renderer.container.querySelectorAll("[data-shell-overlays]")).toHaveLength(1)
    expect(latestProps(mocks.railProps).bottomInset).toBe(60)
    expect(renderer.container.querySelectorAll("[data-community-rail].flex.min-h-0")).toHaveLength(1)
    const group = latestProps(mocks.groupProps, "community-shell")
    expect(group.id).toBe("community-shell")
    expect(group.orientation).toBe("horizontal")
    expect(group.disabled).toBe(false)
    expect(group.defaultLayout).toBeUndefined()
    expect(group.onLayoutChanged).toBe(mocks.onLayoutChanged)
    const defaultLayoutOptions = latestProps(mocks.defaultLayoutOptions)
    expect(defaultLayoutOptions).toMatchObject({
      id: "community-shell",
      onlySaveAfterUserInteractions: true,
    })
    expect(defaultLayoutOptions.storage).toMatchObject({
      getItem: expect.any(Function),
      setItem: expect.any(Function),
    })
    const sidebarPanel = latestProps(mocks.panelProps, "sidebar")
    const mainPanel = latestProps(mocks.panelProps, "main")
    expect(sidebarPanel).toMatchObject({
      id: "sidebar",
      disabled: false,
      defaultSize: 317,
      minSize: COMMUNITY_SIDEBAR_MIN_WIDTH,
      maxSize: 360,
      groupResizeBehavior: "preserve-pixel-size",
    })
    expect(mainPanel).toMatchObject({
      id: "main",
      disabled: false,
      groupResizeBehavior: "preserve-relative-size",
    })
    expect(latestProps(mocks.handleProps).disabled).toBe(false)
    expect(mainPanel.defaultSize).toBeUndefined()
    expect("profileStatusSeeds" in latestProps(mocks.overlayProps)).toBe(false)
    expect(sidebar).toHaveBeenCalledWith()
    const userBarOverlay = renderer.container.querySelector<HTMLElement>(
      '[data-slot="community-user-bar-overlay"]',
    )!
    const userBarUnderlay = userBarOverlay.querySelector<HTMLElement>(
      '[data-slot="community-user-bar-underlay"]',
    )!
    expect(userBarUnderlay).toHaveAttribute("aria-hidden", "true")
    expect(userBarUnderlay.style.height).toBe("60px")
    expect(userBarOverlay.style.getPropertyValue("--community-desktop-user-bar-width")).toBe(
      "375px",
    )
    await act(async () => {
      const onResize = latestProps(mocks.panelProps, "sidebar").onResize as (
        size: { asPercentage: number; inPixels: number },
      ) => void
      onResize({ asPercentage: 30, inPixels: 300 })
    })
    expect(userBarOverlay.style.getPropertyValue("--community-desktop-user-bar-width"))
      .toBe("358px")

    const renderedSidebar = renderer.container.querySelector<HTMLElement>(
      '[data-slot="community-sidebar-panel-content"]',
    )!
    vi.spyOn(renderedSidebar, "getBoundingClientRect").mockReturnValue({
      ...renderedSidebar.getBoundingClientRect(),
      width: 299.25,
    })
    await act(async () => {
      const onResize = latestProps(mocks.panelProps, "sidebar").onResize as (
        size: { asPercentage: number; inPixels: number },
      ) => void
      onResize({ asPercentage: 30, inPixels: 300 })
    })
    expect(userBarOverlay.style.getPropertyValue("--community-desktop-user-bar-width"))
      .toBe("357.25px")

    renderer.unmount()
  })

  it("seeds the User bar from the persisted panel percentage before pixel sizing", () => {
    mocks.defaultLayout.current = { sidebar: 18.75, main: 81.25 }
    const renderer = renderShell()

    const group = latestProps(mocks.groupProps, "community-shell")
    expect(group.defaultLayout).toEqual({ sidebar: 18.75, main: 81.25 })
    expect(renderer.container.querySelector<HTMLElement>(
      '[data-slot="community-user-bar-overlay"]',
    )!.style.getPropertyValue("--community-desktop-user-bar-width")).toBe(
      `calc(clamp(${COMMUNITY_SIDEBAR_MIN_WIDTH}px, calc(18.75% - 0.5625px), 360px) + 58px)`,
    )
  })

  it("applies persisted layout after hydration without replacing the sidebar tree", async () => {
    mocks.hydratedClient.current = false
    const common = shellProps()
    const renderer = render(createElement(ShellFrameView, common, createElement("main-content")))
    const sidebarBeforeHydration = renderer.container.querySelector("sidebar-content")

    mocks.defaultLayout.current = { sidebar: 18.75, main: 81.25 }
    mocks.hydratedClient.current = true
    await act(async () => {
      renderer.rerender(createElement(ShellFrameView, common, createElement("main-content")))
    })

    expect(renderer.container.querySelector("sidebar-content")).toBe(sidebarBeforeHydration)
    expect(mocks.panelGroupHandle.setLayout).toHaveBeenCalledOnce()
    expect(mocks.panelGroupHandle.setLayout).toHaveBeenCalledWith({
      sidebar: 18.75,
      main: 81.25,
    })

    renderer.unmount()
  })

  it("persists the library double-click reset as a user interaction", async () => {
    const resetLayout = { sidebar: 26, main: 74 }
    mocks.panelGroupHandle.getLayout.mockReturnValue(resetLayout)
    const renderer = renderShell()

    await act(async () => {
      renderer.container.querySelector<HTMLElement>("[data-panel-handle]")!
        .dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))
    })

    expect(mocks.sidebarPanelHandle.resize).toHaveBeenCalledOnce()
    expect(mocks.sidebarPanelHandle.resize).toHaveBeenCalledWith(317)
    expect(mocks.onLayoutChanged).toHaveBeenCalledOnce()
    expect(mocks.onLayoutChanged).toHaveBeenCalledWith(
      resetLayout,
      { isUserInteraction: true },
    )
    renderer.unmount()
  })

  it.each([100, COMMUNITY_SIDEBAR_MIN_WIDTH, 160, 240, 350, 360])(
    "keeps session-pending and loaded shells at the saved %ipx width from the first animation frame",
    async (savedWidth) => {
      const savedPercentage = savedWidth / 10
      mocks.hydratedClient.current = false
      mocks.defaultLayout.current = {
        sidebar: savedPercentage,
        main: 100 - savedPercentage,
      }
      mocks.panelGroupHandle.setLayout.mockImplementation((layout: { sidebar: number }) => {
        const width = Math.min(360, Math.max(COMMUNITY_SIDEBAR_MIN_WIDTH, layout.sidebar * 10))
        if (mocks.sidebarElement.current) {
          mocks.sidebarElement.current.style.width = `${width}px`
        }
      })
      const animationFrames: FrameRequestCallback[] = []
      vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
        animationFrames.push(callback)
        return animationFrames.length
      }))
      const frames: Array<{ sidebar: number; userBar: string }> = []
      const captureNextFrame = async () => {
        requestAnimationFrame(() => {
          frames.push({
            sidebar: Number.parseFloat(mocks.sidebarElement.current?.style.width ?? "0"),
            userBar: renderer.container.querySelector<HTMLElement>(
              '[data-slot="community-user-bar-overlay"]',
            )?.style.getPropertyValue("--community-desktop-user-bar-width") ?? "",
          })
        })
        await act(async () => {
          for (const callback of animationFrames.splice(0)) callback(0)
        })
      }
      const common = {
        ...extensionProps,
        breakpoint: "desktop" as const,
        sidebar: () => createElement("loaded-sidebar"),
        rail,
        profile,
        inbox,
      }
      const renderer = render(createElement(
        CommunitySessionPendingFrame,
        { pathname: "/c/channels/s2/c2" },
      ))
      expect(renderer.container.querySelector("[data-channel-sidebar-skeleton]"))
        .not.toBeNull()
      await captureNextFrame()

      mocks.hydratedClient.current = true
      renderer.rerender(createElement(
        ShellFrameView,
        { ...common, checkpoint: committedCheckpoint("/c/channels/s2/c2", "detail") },
        createElement("loaded-main"),
      ))
      await captureNextFrame()

      expect(frames).toEqual([
        {
          sidebar: Math.max(COMMUNITY_SIDEBAR_MIN_WIDTH, savedWidth),
          userBar: desktopUserBarInitialOverlayCssWidth(savedPercentage),
        },
        {
          sidebar: Math.max(COMMUNITY_SIDEBAR_MIN_WIDTH, savedWidth),
          userBar: desktopUserBarInitialOverlayCssWidth(savedPercentage),
        },
      ])
      renderer.unmount()
    },
  )

  it("composes the server-root list surface with desktop rail, sidebar, and landing content", async () => {
    const sidebar = vi.fn(defaultSidebar)
    const renderer = renderShell({ checkpoint: committedCheckpoint("/c/channels/s1", "list"), sidebar })

    expect(renderer.container.querySelectorAll("[data-server-rail]")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("[data-community-rail].flex.min-h-0")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("sidebar-content")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("main-content")).toHaveLength(1)
    expect(sidebar).toHaveBeenCalledWith()

    renderer.unmount()
  })

  it("keeps one responsive skeleton while mobile nav and detail geometry stay distinct", async () => {
    const sidebar = vi.fn(defaultSidebar)
    const renderer = renderShell({ breakpoint: "mobile", sidebar })
    expect(renderer.container.querySelectorAll("[data-server-rail]")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("[data-user-bar]")).toHaveLength(1)
    const mobileSidebarPanel = latestProps(mocks.panelProps, "sidebar")
    expect(mobileSidebarPanel.id).toBe("sidebar")
    expect(latestProps(mocks.panelProps, "main").id).toBe("main")
    const mobileUserBarOverlay = renderer.container.querySelector<HTMLElement>(
      '[data-slot="community-user-bar-overlay"]',
    )!
    expect(mobileUserBarOverlay.querySelectorAll(
      '[data-slot="community-user-bar-underlay"]',
    )).toHaveLength(1)
    expect(mobileUserBarOverlay.style.width).toBe("calc(100% + 56px)")
    expect(mobileUserBarOverlay.style.marginLeft).toBe("-56px")
    expect(renderer.container.querySelector("[data-app-surface]")).not.toBeNull()
    expect(renderer.container.querySelectorAll("main-content")).toHaveLength(1)
    expect(mobileSidebarPanel.hidden).toBeUndefined()
    expect(latestProps(mocks.panelProps, "main").hidden).toBeUndefined()
    expect(mobileSidebarPanel.disabled).toBe(true)
    expect(latestProps(mocks.panelProps, "main").disabled).toBe(true)
    expect(latestProps(mocks.handleProps).disabled).toBe(true)
    expect(mobileSidebarPanel["data-mobile-active"]).toBe(true)
    expect(mobileSidebarPanel["data-mobile-hidden"]).toBeUndefined()
    expect(latestProps(mocks.panelProps, "main")["data-mobile-active"]).toBeUndefined()
    expect(latestProps(mocks.panelProps, "main")["data-mobile-hidden"]).toBe(true)
    expect(latestProps(mocks.panelProps, "main")["data-mobile-layer"]).toBeUndefined()
    expect(latestProps(mocks.groupProps).disabled).toBe(true)
    expect(renderer.container.querySelectorAll("[data-shell-overlays]")).toHaveLength(1)
    const listMotion = renderer.container.querySelector('[data-community-mobile-surface="list"]')!
    expect(listMotion).not.toHaveAttribute("hidden")
    expect(renderer.container.querySelector(
      '[data-slot="community-main-panel-content"]',
    )).toHaveAttribute("hidden")
    expect("profileStatusSeeds" in latestProps(mocks.overlayProps)).toBe(false)
    expect(sidebar).toHaveBeenCalledWith({ noHeader: false })

    renderer.rerender(createElement(
      ShellFrameView,
      shellProps({ breakpoint: "mobile", checkpoint: committedCheckpoint("/c/me/dm_1", "detail"), sidebar }),
      createElement("main-content"),
    ))
    expect(renderer.container.querySelectorAll("[data-server-rail]")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("[data-user-bar]")).toHaveLength(1)
    expect(renderer.container.querySelectorAll('[data-slot="community-user-bar-overlay"]')).toHaveLength(1)
    expect(renderer.container.querySelectorAll('[data-slot="community-user-bar-underlay"]')).toHaveLength(1)
    expect(renderer.container.querySelectorAll("[data-app-surface]")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("main-content")).toHaveLength(1)
    expect(latestProps(mocks.panelProps, "sidebar").hidden).toBeUndefined()
    expect(latestProps(mocks.panelProps, "main").hidden).toBeUndefined()
    expect(latestProps(mocks.panelProps, "sidebar")["data-mobile-active"]).toBe(true)
    expect(latestProps(mocks.panelProps, "sidebar")["data-mobile-hidden"]).toBeUndefined()
    expect(latestProps(mocks.panelProps, "main")["data-mobile-active"]).toBeUndefined()
    expect(latestProps(mocks.panelProps, "main")["data-mobile-hidden"]).toBeUndefined()
    expect(latestProps(mocks.panelProps, "main")["data-mobile-layer"]).toBe(true)
    expect(renderer.container.querySelectorAll("[data-shell-overlays]")).toHaveLength(1)
    const detailMotion = renderer.container.querySelector('[data-community-mobile-surface="detail"]')!
    expect(detailMotion).not.toHaveAttribute("hidden")
    const detailSidebar = renderer.container.querySelector(
      '[data-slot="community-sidebar-panel-content"]',
    )!
    expect(detailSidebar).not.toHaveAttribute("hidden")
    expect(detailSidebar).toHaveAttribute("inert")
    expect(detailSidebar).toHaveAttribute("aria-hidden", "true")
    expect(renderer.container.querySelector('[data-slot="community-shell-root"]'))
      .not.toHaveAttribute("data-mobile-back-phase")
  })

  it.each([false, true])("animates one mobile list-to-detail handoff without replaying resolved content (reduced=%s)", async (reducedMotion) => {
    const animate = vi.fn<(...args: unknown[]) => { cancel: ReturnType<typeof vi.fn> }>(() => ({ cancel: vi.fn() }))
    Object.defineProperty(HTMLElement.prototype, "animate", {
      configurable: true,
      value: animate,
    })
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: reducedMotion })))
    let sidebarMounts = 0
    function StatefulSidebar() {
      const [identity] = useState(() => ++sidebarMounts)
      return createElement(
        "div",
        { "data-testid": "community-channel-sidebar-scroll" },
        createElement("div", { "data-testid": "sidebar-dnd-owner", "data-identity": identity }),
      )
    }
    const sidebar = () => createElement(StatefulSidebar)
    const common = {
      ...extensionProps,
      breakpoint: "mobile" as const,
      sidebar,
      rail,
      profile,
      inbox,
    }
    const renderer = render(createElement(
      ShellFrameView,
      { ...common, checkpoint: committedCheckpoint("/c/channels/s1/c1", "detail") },
      createElement("main-content", { "data-href": "/c/channels/s1/c1" }),
    ))
    expect(animate).not.toHaveBeenCalled()
    const sidebarPanel = renderer.container.querySelector<HTMLElement>('[data-testid="sidebar"]')!
    const mainPanel = renderer.container.querySelector<HTMLElement>('[data-testid="main"]')!
    const sidebarScroll = renderer.container.querySelector<HTMLElement>(
      '[data-testid="community-channel-sidebar-scroll"]',
    )!
    const dndOwner = renderer.container.querySelector<HTMLElement>('[data-testid="sidebar-dnd-owner"]')!
    sidebarScroll.scrollTop = 37
    dndOwner.dataset.owner = "stable"

    renderer.rerender(createElement(
      ShellFrameView,
      { ...common, checkpoint: committedCheckpoint("/c/channels/s1", "list") },
      createElement("main-content", { "data-href": "/c/channels/s1" }),
    ))
    expect(animate).not.toHaveBeenCalled()
    expect(renderer.container.querySelector('[data-testid="sidebar"]')).toBe(sidebarPanel)
    expect(renderer.container.querySelector('[data-testid="main"]')).toBe(mainPanel)
    expect(renderer.container.querySelector('[data-testid="community-channel-sidebar-scroll"]'))
      .toBe(sidebarScroll)
    expect(renderer.container.querySelector('[data-testid="sidebar-dnd-owner"]')).toBe(dndOwner)
    expect(sidebarScroll.scrollTop).toBe(37)
    expect(dndOwner.dataset.owner).toBe("stable")

    renderer.rerender(createElement(
      ShellFrameView,
      {
        ...common,
        checkpoint: {
          mode: "same-scope-leaf",
          surface: "detail",
          targetHref: "/c/channels/s1/c2",
          rail: { kind: "keep" },
          sidebar: { kind: "keep" },
          main: { kind: "target-skeleton", href: "/c/channels/s1/c2" },
        },
      },
      createElement("main-content"),
    ))
    const expectedCalls = reducedMotion ? 1 : 2
    expect(animate).toHaveBeenCalledTimes(expectedCalls)
    expect(animate.mock.contexts[0]).toBe(renderer.container.querySelector('[data-slot="community-main-panel-content"]'))
    if (reducedMotion) {
      expect(animate.mock.calls[0][0]).toEqual([{ opacity: 0 }, { opacity: 1 }])
    } else {
      expect(animate.mock.contexts[1]).toBe(renderer.container.querySelector('[data-slot="community-sidebar-panel-content"]'))
      expect(animate.mock.calls[1][0]).toEqual([
        { transform: "translate3d(0, 0, 0)", opacity: 1 },
        { transform: "translate3d(-24%, 0, 0)", opacity: 0.88 },
      ])
    }
    expect(renderer.container.querySelector("[data-channel-loading-frame]")).not.toBeNull()
    expect(mocks.pendingProps).toHaveBeenLastCalledWith(expect.objectContaining({
      href: "/c/channels/s1/c2",
    }))
    expect(renderer.container.querySelector("[data-community-mobile-transition]")).toBeNull()

    renderer.rerender(createElement(
      ShellFrameView,
      { ...common, checkpoint: committedCheckpoint("/c/channels/s1/c2", "detail") },
      createElement("main-content", { "data-href": "/c/channels/s1/c2" }),
    ))
    expect(animate).toHaveBeenCalledTimes(expectedCalls)

    renderer.rerender(createElement(
      ShellFrameView,
      {
        ...common,
        checkpoint: {
          mode: "same-scope-leaf",
          surface: "detail",
          targetHref: "/c/channels/s1/c3",
          rail: { kind: "keep" },
          sidebar: { kind: "keep" },
          main: {
            kind: "target-skeleton",
            href: "/c/channels/s1/c3",
          },
        },
      },
      createElement("main-content"),
    ))
    expect(mocks.pendingProps).toHaveBeenLastCalledWith(expect.objectContaining({
      href: "/c/channels/s1/c3",
    }))
    renderer.rerender(createElement(
      ShellFrameView,
      {
        ...common,
        checkpoint: {
          mode: "same-scope-leaf",
          surface: "detail",
          targetHref: "/c/channels/s1/c3",
          rail: { kind: "keep" },
          sidebar: { kind: "keep" },
          main: { kind: "target-skeleton", href: "/c/channels/s1/c3" },
        },
      },
      createElement("main-content"),
    ))
    expect(animate).toHaveBeenCalledTimes(expectedCalls)

    renderer.rerender(createElement(
      ShellFrameView,
      { ...common, checkpoint: committedCheckpoint("/c/channels/s1/c2", "detail") },
      createElement("main-content"),
    ))
    expect(animate).toHaveBeenCalledTimes(expectedCalls)
    expect(renderer.container.querySelector('[data-testid="sidebar"]')).toBe(sidebarPanel)
    expect(renderer.container.querySelector('[data-testid="main"]')).toBe(mainPanel)
    expect(renderer.container.querySelector('[data-testid="community-channel-sidebar-scroll"]'))
      .toBe(sidebarScroll)
    expect(renderer.container.querySelector('[data-testid="sidebar-dnd-owner"]')).toBe(dndOwner)
    expect(sidebarScroll.scrollTop).toBe(37)
    expect(dndOwner.dataset.owner).toBe("stable")
    expect(sidebarMounts).toBe(1)
  })


  it("preserves child component identity across the 639 to 640 breakpoint", async () => {
    let mounts = 0
    function StatefulMain() {
      const [identity] = useState(() => ++mounts)
      return createElement("div", { "data-stateful-main": "", "data-identity": identity })
    }
    const common = shellProps({ checkpoint: committedCheckpoint("/c/me/dm_1", "detail") })
    const renderer = render(createElement(ShellFrameView, { ...common, breakpoint: "mobile" }, createElement(StatefulMain)))
    expect(renderer.container.querySelector("[data-stateful-main]")?.getAttribute("data-identity")).toBe("1")

    renderer.rerender(createElement(ShellFrameView, { ...common, breakpoint: "desktop" }, createElement(StatefulMain)))
    expect(renderer.container.querySelector("[data-stateful-main]")?.getAttribute("data-identity")).toBe("1")
    expect(mounts).toBe(1)
  })

  it("keeps one panel-owned resize callback across breakpoint changes", async () => {
    const common = shellProps({ sidebar: vi.fn(defaultSidebar) })
    const renderer = render(createElement(ShellFrameView, common, createElement("main-content")))
    const onResize = latestProps(mocks.panelProps, "sidebar").onResize
    expect(onResize).toBeTypeOf("function")

    renderer.rerender(createElement(ShellFrameView, { ...common, breakpoint: "mobile" }, createElement("main-content")))
    expect(latestProps(mocks.panelProps, "sidebar").onResize).toBe(onResize)

    await act(async () => {
      renderer.rerender(createElement(ShellFrameView, common, createElement("main-content")))
    })
    expect(latestProps(mocks.panelProps, "sidebar").onResize).toBe(onResize)

    renderer.unmount()
  })

  it("restores fresh mobile-first desktop entry before accepting resize callbacks", async () => {
    const common = shellProps({ checkpoint: committedCheckpoint("/c/me/dm_1", "detail"), sidebar: vi.fn(defaultSidebar) })
    mocks.sidebarPanelHandle.getSize
      .mockReturnValueOnce({ asPercentage: 25, inPixels: 316.75 })
      .mockReturnValueOnce({ asPercentage: 25, inPixels: 316.5 })
    mocks.sidebarPanelHandle.resize.mockImplementation(() => {
      const onResize = latestProps(mocks.panelProps, "sidebar").onResize as (
        size: { asPercentage: number; inPixels: number },
      ) => void
      onResize({ asPercentage: 24.5, inPixels: 300 })
    })

    const renderer = render(createElement(ShellFrameView, { ...common, breakpoint: "mobile" }, createElement("main-content")))
    expect(mocks.sidebarPanelHandle.resize).not.toHaveBeenCalled()

    await act(async () => {
      renderer.rerender(createElement(ShellFrameView, common, createElement("main-content")))
    })
    expect(mocks.sidebarPanelHandle.resize).toHaveBeenLastCalledWith(317)
    expect(renderer.container.querySelector<HTMLElement>(
      '[data-slot="community-user-bar-overlay"]',
    )?.style.getPropertyValue("--community-desktop-user-bar-width")).toBe("374.75px")

    renderer.rerender(createElement(ShellFrameView, { ...common, breakpoint: "mobile" }, createElement("main-content")))
    const mobileOnResize = latestProps(mocks.panelProps, "sidebar").onResize as (
      size: { asPercentage: number; inPixels: number },
    ) => void
    mobileOnResize({ asPercentage: 24.5, inPixels: 300 })
    await act(async () => {
      renderer.rerender(createElement(ShellFrameView, common, createElement("main-content")))
    })
    expect(mocks.sidebarPanelHandle.resize).toHaveBeenLastCalledWith(316.75)
    expect(renderer.container.querySelector<HTMLElement>(
      '[data-slot="community-user-bar-overlay"]',
    )?.style.getPropertyValue("--community-desktop-user-bar-width")).toBe("374.5px")
    expect(mocks.sidebarPanelHandle.resize).toHaveBeenCalledTimes(2)

    renderer.unmount()
  })

  it("restores a saved mobile-first percentage without writing storage", async () => {
    mocks.defaultLayout.current = { sidebar: 25, main: 75 }
    document.documentElement.setAttribute(COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE, "")
    let desktopGeometry = false
    let appliedLayout = { sidebar: 91.817, main: 8.183 }
    mocks.panelGroupHandle.getLayout.mockImplementation(() => appliedLayout)
    mocks.panelGroupHandle.setLayout.mockImplementation((layout) => {
      appliedLayout = Object.keys(layout)[0] === "main"
        ? layout as typeof appliedLayout
        : { sidebar: 70.54, main: 29.46 }
      return appliedLayout
    })
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const isGroup = this.hasAttribute("data-panel-group")
      const isSidebar = this.closest('[data-testid="sidebar"]') !== null
      const width = isGroup
        ? desktopGeometry ? 1_223 : 583
        : isSidebar
          ? desktopGeometry ? 305.5 : 583
          : 0
      return {
        bottom: 844,
        height: 844,
        left: 56,
        right: 56 + width,
        top: 0,
        width,
        x: 56,
        y: 0,
        toJSON: () => ({}),
      }
    })
    mocks.sidebarPanelHandle.getSize.mockReturnValue({ asPercentage: 25, inPixels: 305.5 })
    const storageWrite = vi.spyOn(Storage.prototype, "setItem")
    const common = shellProps()
    const renderer = render(createElement(ShellFrameView, { ...common, breakpoint: "mobile" }, createElement("main-content")))

    desktopGeometry = true
    await act(async () => {
      renderer.rerender(createElement(ShellFrameView, common, createElement("main-content")))
    })
    expect(mocks.panelGroupHandle.setLayout).toHaveBeenCalledWith({ main: 75, sidebar: 25 })
    expect(mocks.sidebarPanelHandle.resize).not.toHaveBeenCalled()
    expect(renderer.container.querySelector<HTMLElement>(
      '[data-slot="community-user-bar-overlay"]',
    )?.style.getPropertyValue("--community-desktop-user-bar-width")).toBe("363.5px")

    desktopGeometry = false
    renderer.rerender(createElement(ShellFrameView, { ...common, breakpoint: "mobile" }, createElement("main-content")))
    desktopGeometry = true
    await act(async () => {
      renderer.rerender(createElement(ShellFrameView, common, createElement("main-content")))
    })
    expect(mocks.panelGroupHandle.setLayout).toHaveBeenLastCalledWith({ main: 75, sidebar: 25 })
    expect(storageWrite).not.toHaveBeenCalled()

    renderer.unmount()
  })

  it("releases a pending desktop geometry constraint on mobile cancel and unmount", async () => {
    mocks.defaultLayout.current = { sidebar: 25, main: 75 }
    mocks.panelGroupHandle.getLayout.mockReturnValue({ sidebar: 91.817, main: 8.183 })
    mocks.panelGroupHandle.setLayout.mockReturnValue({ sidebar: 91.817, main: 8.183 })
    const common = shellProps()
    const renderer = render(createElement(ShellFrameView, { ...common, breakpoint: "mobile" }, createElement("main-content")))

    await act(async () => {
      renderer.rerender(createElement(ShellFrameView, common, createElement("main-content")))
    })
    expect(document.documentElement).toHaveAttribute(COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE)

    renderer.rerender(createElement(ShellFrameView, { ...common, breakpoint: "mobile" }, createElement("main-content")))
    expect(document.documentElement).not.toHaveAttribute(COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE)

    await act(async () => {
      renderer.rerender(createElement(ShellFrameView, common, createElement("main-content")))
    })
    expect(document.documentElement).toHaveAttribute(COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE)
    renderer.unmount()
    expect(document.documentElement).not.toHaveAttribute(COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE)
  })

  it("keeps committed content mounted while same-scope navigation is pending", async () => {
    const pendingCheckpoint = sameScopePendingCheckpoint("/c/me", "list", "/c/me/friends")
    const common = shellProps({ sidebar: vi.fn(defaultSidebar), checkpoint: pendingCheckpoint })
    const renderer = render(createElement(ShellFrameView, common, createElement("main-content")))
    expect(renderer.container.querySelectorAll("[data-channel-loading-frame]")).toHaveLength(0)
    expect(renderer.container.querySelectorAll("main-content")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("[data-server-rail]")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("[data-user-bar]")).toHaveLength(1)

    renderer.rerender(createElement(ShellFrameView, { ...common, breakpoint: "mobile" }, createElement("main-content")))
    expect(renderer.container.querySelectorAll("[data-channel-loading-frame]")).toHaveLength(0)
    expect(renderer.container.querySelectorAll("[data-server-rail]")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("sidebar-content")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("[data-user-bar]")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("main-content")).toHaveLength(1)
  })

  it("replaces the committed sidebar with one target-scoped cold server checkpoint", async () => {
    const sidebar = vi.fn(() => createElement("old-sidebar"))
    const common = {
      ...extensionProps,
      checkpoint: {
        mode: "cold-scope",
        surface: "list",
        targetHref: "/c/channels/s2",
        rail: { kind: "target", view: "server", activeServerId: "s2" },
        sidebar: { kind: "server-skeleton", serverId: "s2" },
        main: { kind: "target-skeleton", href: "/c/channels/s2" },
      } satisfies CommunityCheckpointPlan,
      sidebar,
      rail,
      profile,
      inbox,
    }
    const renderer = render(createElement(
      ShellFrameView,
      { ...common, breakpoint: "desktop" },
      createElement("old-main"),
    ))

    expect(sidebar).toHaveBeenCalled()
    expect(renderer.container.querySelectorAll("old-sidebar")).toHaveLength(1)
    expect(renderer.container.querySelector("old-sidebar")?.parentElement).toHaveAttribute("hidden")
    expect(renderer.container.querySelector("old-sidebar")?.parentElement).toHaveAttribute("inert")
    expect(latestProps(mocks.channelSkeletonProps).targetServerId).toBe("s2")
    expect(latestProps(mocks.pendingProps).href).toBe("/c/channels/s2")

    renderer.rerender(createElement(
      ShellFrameView,
      { ...common, breakpoint: "mobile" },
      createElement("old-main"),
    ))
    expect(latestProps(mocks.panelProps, "sidebar")["data-mobile-active"]).toBe(true)
    expect(renderer.container.querySelector('[data-testid="sidebar"]')
      ?.querySelectorAll("[data-channel-sidebar-skeleton]")).toHaveLength(1)
    expect(latestProps(mocks.panelProps, "main").hidden).toBeUndefined()
    expect(renderer.container.querySelector(
      '[data-slot="community-main-panel-content"]',
    )).toHaveAttribute("hidden")
    expect(sidebar).toHaveBeenCalled()
  })

  it("renders an inert me sidebar checkpoint for a cold server-to-home target", async () => {
    const sidebar = vi.fn(() => createElement("old-sidebar"))
    const checkpoint: CommunityCheckpointPlan = {
      mode: "cold-scope",
      surface: "list",
      targetHref: "/c/me",
      rail: { kind: "target", view: "dm" },
      sidebar: { kind: "me-skeleton" },
      main: { kind: "target-skeleton", href: "/c/me" },
    }
    const renderer = renderShell({ checkpoint, sidebar }, createElement("old-main"))

    expect(sidebar).toHaveBeenCalled()
    expect(renderer.container.querySelectorAll("old-sidebar")).toHaveLength(1)
    expect(renderer.container.querySelector("old-sidebar")?.parentElement).toHaveAttribute("hidden")
    expect(renderer.container.querySelector("old-sidebar")?.parentElement).toHaveAttribute("inert")
    expect(renderer.container.querySelectorAll("old-main")).toHaveLength(0)
    expect(renderer.container.querySelectorAll("[data-dm-sidebar-skeleton]")).toHaveLength(1)
    expect(latestProps(mocks.pendingProps).href).toBe("/c/me")
  })

  it("animates desktop server and channel panel switches across both warm switches and cold skeleton checkpoints", () => {
    const animate = stubElementAnimate()
    const common = shellProps({ rail: { railProps: { activeServerId: "s1", servers: [{ id: "s1" }, { id: "s2" }] } } as never })
    const renderAt = (breakpoint: "unknown" | "desktop", checkpoint: CommunityCheckpointPlan) =>
      createElement(ShellFrameView, { ...common, breakpoint, checkpoint }, createElement("main-content"))

    const view = render(renderAt("unknown", committedCheckpoint("/c/channels/s1/c1", "detail")))
    expect(animate).not.toHaveBeenCalled()

    view.rerender(renderAt("desktop", committedCheckpoint("/c/channels/s1/c1", "detail")))
    expect(animate).not.toHaveBeenCalled()

    view.rerender(renderAt("desktop", committedCheckpoint("/c/channels/s1/c2", "detail")))
    expect(animate).toHaveBeenCalledTimes(1)
    expect(animate.mock.calls[0]?.[0]).toEqual([
      { opacity: 0.4, transform: "translate3d(0, 10px, 0)" },
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
    ])

    view.rerender(renderAt("desktop", {
      mode: "cold-scope",
      surface: "detail",
      targetHref: "/c/channels/s2/c9",
      rail: { kind: "target", view: "server", activeServerId: "s2" },
      sidebar: { kind: "server-skeleton", serverId: "s2" },
      main: { kind: "target-skeleton", href: "/c/channels/s2/c9" },
    }))
    expect(animate).toHaveBeenCalledTimes(1)

    view.rerender(renderAt("desktop", committedCheckpoint("/c/channels/s2/c9", "detail")))
    expect(animate).toHaveBeenCalledTimes(3)
    expect(animate.mock.calls[1]?.[0]).toEqual([
      { opacity: 0.35, transform: "translate3d(0, 12px, 0)" },
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
    ])
    expect(animate.mock.calls[2]?.[0]).toEqual([
      { opacity: 0.4, transform: "translate3d(0, 10px, 0)" },
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
    ])

    view.rerender(renderAt("desktop", committedCheckpoint("/c/channels/s1/c1", "detail")))
    expect(animate).toHaveBeenCalledTimes(5)
    expect(animate.mock.calls[3]?.[0]).toEqual([
      { opacity: 0.35, transform: "translate3d(0, -12px, 0)" },
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
    ])
    view.unmount()
  })

  it("slides desktop main surface upward when moving up the Home nav order and downward when moving down", () => {
    const animate = stubElementAnimate()
    const renderAt = (href: string) =>
      createElement(ShellFrameView, shellProps({ checkpoint: committedCheckpoint(href, "detail") }), createElement("main-content"))

    const view = render(renderAt("/c/me/friends"))
    expect(animate).not.toHaveBeenCalled()

    // Downward in DmSidebar order: friends (0) -> schedule (3) => +10px
    view.rerender(renderAt("/c/me/schedule"))
    expect(animate).toHaveBeenCalledTimes(1)
    expect(animate.mock.calls[0]?.[0]).toEqual([
      { opacity: 0.4, transform: "translate3d(0, 10px, 0)" },
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
    ])

    // Upward in DmSidebar order: schedule (3) -> friends (0) => -10px
    view.rerender(renderAt("/c/me/friends"))
    expect(animate).toHaveBeenCalledTimes(2)
    expect(animate.mock.calls[1]?.[0]).toEqual([
      { opacity: 0.4, transform: "translate3d(0, -10px, 0)" },
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
    ])
    view.unmount()
  })

  it("suppresses desktop main-surface vertical continuity motion when opening or returning from a child thread", () => {
    const animate = stubElementAnimate()
    const queryClient = new QueryClient()
    const registry = createCommunityDbRegistry(queryClient, "u1")
    const makeChannel = (id: string, name: string, type: "text" | "thread", position: number, parentChannelId: string | null = null, parentMessageId: string | null = null) => ({
      id,
      serverId: "s1",
      categoryId: null,
      parentChannelId,
      parentMessageId,
      name,
      type,
      topic: "",
      position,
      creatorId: "u1",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastMessageAt: "2026-01-01T00:00:00.000Z",
      messageCount: 0,
      muted: false,
      tags: [],
      archived: false,
      postingPolicy: "everyone" as const,
      pending: false,
    })
    registry.collections.channels.utils.writeInsert([
      makeChannel("ch-1", "general", "text", 0),
      makeChannel("ch-2", "random", "text", 1),
      makeChannel("th-1", "Thread 1", "thread", 0, "ch-1", "m-1"),
    ])

    const common = {
      ...extensionProps,
      breakpoint: "desktop" as const,
      sidebar: () => createElement("sidebar-content"),
      rail: {
        ...rail,
        railProps: {
          ...rail.railProps,
          servers: [{ id: "s1", name: "Alpha", initial: "A", active: true, unread: false, mentions: 0 }],
        },
      },
      profile,
      inbox,
    }
    const wrap = (href: string) => createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(
        CommunityDbProvider,
        { registry },
        createElement(
          ShellFrameView,
          { ...common, checkpoint: committedCheckpoint(href, "detail") },
          createElement("main-content"),
        ),
      ),
    )

    const view = render(wrap("/c/channels/s1/ch-1"))
    expect(animate).not.toHaveBeenCalled()

    // Opening a child thread and returning to its parent keeps the same primary surface key.
    view.rerender(wrap("/c/channels/s1/th-1"))
    expect(animate).not.toHaveBeenCalled()

    view.rerender(wrap("/c/channels/s1/th-1?threadView=full"))
    expect(animate).not.toHaveBeenCalled()

    view.rerender(wrap("/c/channels/s1/ch-1"))
    expect(animate).not.toHaveBeenCalled()

    // Switching to a different primary channel still animates.
    view.rerender(wrap("/c/channels/s1/ch-2"))
    expect(animate).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it("preloads lazy theme packs referenced by joined servers while staying idle for default-only servers", () => {
    const preloadSpy = vi.spyOn(themeStyles, "preloadThemePack").mockImplementation(() => {})
    const common = {
      ...extensionProps,
      breakpoint: "desktop" as const,
      checkpoint: committedCheckpoint("/c/me/friends", "detail"),
      sidebar: () => createElement("sidebar-content"),
      profile,
      inbox,
    }

    const defaultRail = {
      ...rail,
      railProps: {
        ...rail.railProps,
        servers: [
          { id: "s1", name: "Alpha", initial: "A", active: false, unread: false, mentions: 0, theme: null },
          { id: "s2", name: "Beta", initial: "B", active: false, unread: false, mentions: 0, theme: "technostalgia" },
        ],
      },
    }
    const view = render(createElement(
      ShellFrameView,
      { ...common, rail: defaultRail },
      createElement("main-content"),
    ))
    expect(preloadSpy).not.toHaveBeenCalled()

    const themedRail = {
      ...rail,
      railProps: {
        ...rail.railProps,
        servers: [
          { id: "s1", name: "Alpha", initial: "A", active: false, unread: false, mentions: 0, theme: null },
          {
            id: "s2",
            name: "Festive Studio",
            initial: "S",
            active: false,
            unread: false,
            mentions: 0,
            theme: JSON.stringify({ v: 1, pack: "festive-lights", mode: "dark" }),
          },
        ],
      },
    }
    view.rerender(createElement(
      ShellFrameView,
      { ...common, rail: themedRail },
      createElement("main-content"),
    ))
    expect(preloadSpy).toHaveBeenCalledTimes(1)
    expect(preloadSpy).toHaveBeenCalledWith("festive-lights")

    preloadSpy.mockRestore()
    view.unmount()
  })

  it("maps Home to 0, known servers to index + 1, and unknown servers to -1", () => {
    const servers = [{ id: "s1" }, { id: "s2" }]
    expect(resolveSidebarRailOrderIndex({ kind: "me" }, servers)).toBe(0)
    expect(resolveSidebarRailOrderIndex({ kind: "server", serverId: "s1" }, servers)).toBe(1)
    expect(resolveSidebarRailOrderIndex({ kind: "server", serverId: "s2" }, servers)).toBe(2)
    expect(resolveSidebarRailOrderIndex({ kind: "server", serverId: "unknown-server" }, servers)).toBe(-1)
    expect(resolveSidebarRailOrderIndex({ kind: "server", serverId: "unknown-server" }, undefined)).toBe(-1)
  })

  it("memoizes inboxBar passed to UserBar across unrelated renders and updates when inbox dock props change", () => {
    const baseProps = {
      ...extensionProps,
      breakpoint: "desktop" as const,
      checkpoint: committedCheckpoint("/c/me", "list"),
      sidebar: () => createElement("sidebar-content"),
      rail,
      profile,
      inbox: { ...inbox, hasUnread: true, unreadCount: 2, unreadCountPartial: false, todoCount: 0 },
    }
    const view = render(createElement(ShellFrameView, baseProps, createElement("main-a")))
    const firstInboxBar = latestProps(mocks.userBarProps).inboxBar
    expect(firstInboxBar).toBeTruthy()

    view.rerender(createElement(ShellFrameView, baseProps, createElement("main-b")))
    const secondInboxBar = latestProps(mocks.userBarProps).inboxBar
    expect(Object.is(firstInboxBar, secondInboxBar)).toBe(true)

    view.rerender(createElement(
      ShellFrameView,
      { ...baseProps, inbox: { ...baseProps.inbox, unreadCount: 5 } },
      createElement("main-b"),
    ))
    const thirdInboxBar = latestProps(mocks.userBarProps).inboxBar
    expect(Object.is(secondInboxBar, thirdInboxBar)).toBe(false)
    view.unmount()
  })

  it("renders a pre-loaded DmRoute synchronously without a Suspense pending frame flash", () => {
    registerLoadedDmRoute(DmRoute)
    mocks.pendingProps.mockClear()
    const view = renderShell({
      routeCommitted: false,
      checkpoint: {
        ...committedCheckpoint("/c/me/dm-sync", "detail"),
        main: { kind: "dm-route" as const, dmId: "dm-sync", href: "/c/me/dm-sync" },
      },
    }, createElement("old-next-page"))
    try {
      expect(view.container.querySelector('[data-dm-target="dm-sync"]')).toHaveAttribute("data-committed", "false")
      expect(view.container.querySelector('[data-slot="community-main-motion"]')).not.toBeNull()
      expect(mocks.pendingProps).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      clearLoadedDmRoute()
    }
  })

  it("stacks sporadic OfflineMachineRailAlert, DaemonUpdateRailAlert, and GentleRemindersRailAlert above RailStatusDock in railFooter", () => {
    mocks.railProps.mockClear()
    const view = renderShell({
      daemonUpdate: {
        ...extensionProps.daemonUpdate,
        update: {
          phase: "available",
          targetMachineIds: ["m1"],
          pendingMachineIds: [],
          acceptedMachineIds: [],
          failedMachineIds: [],
        },
      },
      routeCommitted: true,
    })
    try {
      const railProps = latestProps(mocks.railProps)
      const footer = railProps.footer as { props: { children: Array<{ type: { name?: string } } | null> } }
      const names = footer.props.children.filter(Boolean).map((child) => child!.type.name)
      expect(names).toEqual([
        "OfflineMachineRailAlert",
        "DaemonUpdateRailAlert",
        "GentleRemindersRailAlert",
        "MainComputerSetupBanner",
        "RailStatusDock",
      ])
      expect(typeof railProps.renderLowerSection).toBe("function")
    } finally {
      view.unmount()
    }
  })

  it("suppresses the daemon update rail popover on mobile detail surfaces while keeping it open on list surfaces", () => {
    const activeUpdate = {
      ...extensionProps.daemonUpdate,
      update: {
        phase: "available" as const,
        targetMachineIds: ["m1"],
        pendingMachineIds: [],
        acceptedMachineIds: [],
        failedMachineIds: [],
      },
    }
    const updateActiveExtension = { ...extensionProps.userBarExtension, active: "update" as const }
    const renderForSurface = (
      surface: CommunitySurface,
      options: { daemonUpdate?: ShellFrameViewProps["daemonUpdate"] } = {},
    ) => {
      mocks.railProps.mockClear()
      const view = renderShell({
        daemonUpdate: options.daemonUpdate ?? activeUpdate,
        userBarExtension: updateActiveExtension,
        breakpoint: "mobile" as const,
        routeCommitted: true,
        checkpoint: committedCheckpoint(surface === "detail" ? "/c/channels/s1/c1" : "/c/me", surface),
      })
      const footer = latestProps(mocks.railProps).footer as { props: { children: Array<{ type: { name?: string }; props?: { open?: boolean } } | null> } }
      const alert = footer.props.children.find((child) => child?.type.name === "DaemonUpdateRailAlert")
      view.unmount()
      return alert?.props?.open
    }

    expect(renderForSurface("detail")).toBe(false)
    expect(renderForSurface("list")).toBe(true)
    expect(renderForSurface("list", { daemonUpdate: extensionProps.daemonUpdate })).toBeUndefined()
  })

  it("coordinates bidirectional mutual exclusion between DaemonUpdateRailAlert and sibling rail popovers", () => {
    const collapse = vi.fn()
    const activeUpdate = {
      ...extensionProps.daemonUpdate,
      collapse,
      update: {
        phase: "available" as const,
        targetMachineIds: ["m1"],
        pendingMachineIds: [],
        acceptedMachineIds: [],
        failedMachineIds: [],
      },
    }
    const baseProps = {
      ...extensionProps,
      daemonUpdate: activeUpdate,
      breakpoint: "desktop" as const,
      routeCommitted: true,
      checkpoint: committedCheckpoint("/c/me", "list"),
      sidebar: () => createElement("sidebar-content"),
      rail,
      profile,
      inbox,
    }
    type RailFooterChild = {
      type: { name?: string }
      props?: { closeSignal?: number; onPopoverOpen?: () => void }
    } | null
    const readFooterChild = (name: string) => {
      const footer = latestProps(mocks.railProps).footer as { props: { children: RailFooterChild[] } }
      return footer.props.children.find((child) => child?.type.name === name)
    }

    mocks.railProps.mockClear()
    const view = render(createElement(
      ShellFrameView,
      { ...baseProps, userBarExtension: { ...extensionProps.userBarExtension, active: "none" } },
      createElement("main-content"),
    ))
    try {
      expect(readFooterChild("RailStatusDock")?.props?.closeSignal).toBe(0)

      // Opening RailStatusDock, OfflineMachineRailAlert, or GentleRemindersRailAlert collapses daemon update
      readFooterChild("RailStatusDock")?.props?.onPopoverOpen?.()
      readFooterChild("OfflineMachineRailAlert")?.props?.onPopoverOpen?.()
      readFooterChild("GentleRemindersRailAlert")?.props?.onPopoverOpen?.()
      expect(collapse).toHaveBeenCalledTimes(3)

      // Transitioning daemonUpdateOpen false -> true increments railDockCloseSignal
      view.rerender(createElement(
        ShellFrameView,
        { ...baseProps, userBarExtension: { ...extensionProps.userBarExtension, active: "update" } },
        createElement("main-content"),
      ))
      expect(readFooterChild("RailStatusDock")?.props?.closeSignal).toBe(1)

      // Transitioning true -> false does not increment railDockCloseSignal
      view.rerender(createElement(
        ShellFrameView,
        { ...baseProps, userBarExtension: { ...extensionProps.userBarExtension, active: "none" } },
        createElement("main-content"),
      ))
      expect(readFooterChild("RailStatusDock")?.props?.closeSignal).toBe(1)

      // Subsequent false -> true increments railDockCloseSignal again
      view.rerender(createElement(
        ShellFrameView,
        { ...baseProps, userBarExtension: { ...extensionProps.userBarExtension, active: "update" } },
        createElement("main-content"),
      ))
      expect(readFooterChild("RailStatusDock")?.props?.closeSignal).toBe(2)
    } finally {
      view.unmount()
    }
  })

  it("unmounts and clears an open Home Side Panel immediately when switching accounts", async () => {
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList))
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
      x: 0, y: 0, width: 1000, height: 800, top: 0, right: 1000, bottom: 800, left: 0, toJSON: () => ({}),
    }))
    function OpenSecretTrigger() {
      const openPane = useOpenDesktopPane()
      return createElement("button", {
        type: "button",
        onClick: () => openPane?.({
          key: "page:account-a",
          title: "Account A Doc",
          icon: "doc",
          body: createElement("div", null, "Account A Private Content"),
        }),
      }, "Open secret doc")
    }
    const baseProps = {
      ...extensionProps,
      breakpoint: "desktop" as const,
      routeCommitted: true,
      rail,
      inbox,
      sidebar: () => createElement("sidebar-content"),
      checkpoint: committedCheckpoint("/c/channels/s1/c1", "detail"),
    }
    const view = render(createElement(
      ShellFrameView,
      { ...baseProps, profile: { ...profile, currentUser: { ...profile.currentUser, id: "user-a", name: "Alice" } } },
      createElement(OpenSecretTrigger),
    ))
    try {
      fireEvent.click(view.getByRole("button", { name: "Open secret doc" }))
      await waitFor(() => {
        expect(view.container.querySelector("[data-desktop-side-pane]")).not.toBeNull()
        expect(view.getByText("Account A Private Content")).toBeInTheDocument()
      })

      view.rerender(createElement(
        ShellFrameView,
        { ...baseProps, profile: { ...profile, currentUser: { ...profile.currentUser, id: "user-b", name: "Bob" } } },
        createElement(OpenSecretTrigger),
      ))

      expect(view.container.querySelector("[data-desktop-side-pane]")).toBeNull()
      expect(view.queryByText("Account A Private Content")).toBeNull()
    } finally {
      view.unmount()
      rectSpy.mockRestore()
      matchMediaSpy.mockRestore()
    }
  })

  it("isolates live home attention inside ShellServerRail when CommunityDbProvider is mounted", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "user-a")
    await registry.preload()
    const { writeCommunityCollectionRows } = await import("@/lib/community-db/write")
    await writeCommunityCollectionRows(
      registry,
      "attentionScopes",
      [{
        scopeId: "dm-live",
        channelId: "dm-live",
        serverId: null,
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 3,
        lastAttentionSeq: 3,
        attentionCount: 4,
      }],
      (row) => row.scopeId,
    )
    const baseProps = {
      ...extensionProps,
      breakpoint: "desktop" as const,
      routeCommitted: true,
      rail: {
        ...rail,
        railProps: {
          ...rail.railProps,
          servers: [],
          homeUnread: false,
          homeUnreadCount: 0,
        },
      },
      inbox,
      profile,
      sidebar: () => createElement("sidebar-content"),
      checkpoint: committedCheckpoint("/c/channels/s1/c1", "detail"),
    }
    const view = render(createElement(
      QueryClientProvider,
      { client },
      createElement(
        CommunityDbProvider,
        { registry },
        createElement(ShellFrameView, baseProps, createElement("main", null, "Channel")),
      ),
    ))
    try {
      await waitFor(() => {
        const latest = latestProps(mocks.railProps)
        expect(latest.homeUnread).toBe(true)
        expect(latest.homeUnreadCount).toBe(4)
      })
    } finally {
      view.unmount()
      await registry.cleanup()
      client.clear()
    }
  })

  it("recomputes mainSurfaceKey after communityDb hydrates a thread parentChannelId without stale memoization", async () => {
    const motionSpy = vi.spyOn(surfaceContinuityMotion, "useSurfaceContinuityMotion")
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "user-a")
    await registry.preload()
    const { writeCommunityCollectionRows } = await import("@/lib/community-db/write")
    const { canonicalChannelRow } = await import("@/lib/community-db/schema")
    const { channelResourceFixture } = await import("@/test/community-resource-fixtures")
    const checkpoint = committedCheckpoint("/c/channels/s1/th-child", "detail")
    const baseProps = {
      ...extensionProps,
      breakpoint: "desktop" as const,
      routeCommitted: true,
      rail,
      inbox,
      profile,
      sidebar: () => createElement("sidebar-content"),
      checkpoint,
    }
    const view = render(createElement(
      QueryClientProvider,
      { client },
      createElement(
        CommunityDbProvider,
        { registry },
        createElement(ShellFrameView, baseProps, createElement("main", null, "Thread")),
      ),
    ))
    try {
      const mainCallsBefore = motionSpy.mock.calls.filter(
        ([opts]) => opts.surfaceKey.startsWith("server-conversation:"),
      )
      expect(mainCallsBefore.at(-1)?.[0].surfaceKey).toBe("server-conversation:s1:th-child")

      await writeCommunityCollectionRows(
        registry,
        "channels",
        [
          canonicalChannelRow(channelResourceFixture({
            id: "th-child",
            type: "thread",
            serverId: "s1",
            parentChannelId: "ch-parent",
            name: "Child Thread",
          })),
        ],
        (row) => row.id,
      )
      motionSpy.mockClear()

      view.rerender(createElement(
        QueryClientProvider,
        { client },
        createElement(
          CommunityDbProvider,
          { registry },
          createElement(ShellFrameView, baseProps, createElement("main", null, "Thread")),
        ),
      ))

      const mainCallsAfter = motionSpy.mock.calls.filter(
        ([opts]) => opts.surfaceKey.startsWith("server-conversation:"),
      )
      expect(mainCallsAfter.at(-1)?.[0].surfaceKey).toBe("server-conversation:s1:ch-parent")
    } finally {
      motionSpy.mockRestore()
      view.unmount()
      await registry.cleanup()
      client.clear()
    }
  })

  it("suspends UserBar dismissal for forwardedPreview and bumps RailStatusDock closeSignal on modal open", async () => {
    mocks.railProps.mockClear()
    mocks.userBarProps.mockClear()
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation(createMatchMediaMock(false))
    const baseProps = {
      ...extensionProps,
      breakpoint: "desktop" as const,
      routeCommitted: true,
      rail,
      inbox,
      profile: {
        ...profile,
        forwardedPreview: {
          card: {
            kind: "forwarded_message" as const,
            sourceKind: "channel" as const,
            sourceLabel: "#general",
            items: [{ authorName: "Alice", content: "Hello", createdAt: "2026-12-09T12:00:00.000Z" }],
          },
        },
      },
      sidebar: () => createElement("sidebar-content"),
      checkpoint: committedCheckpoint("/c/channels/s1/c1", "detail"),
    }
    const view = render(createElement(ShellFrameView, baseProps, createElement("main", null, "Channel")))
    const readRailDockCloseSignal = () => {
      const footer = latestProps(mocks.railProps).footer as { props?: { children?: unknown[] } } | undefined
      const items = (footer?.props?.children ?? []) as Array<{
        type?: { name?: string; displayName?: string }
        props?: { closeSignal?: number }
      } | null>
      const dock = items.find((item) => (item?.type?.displayName ?? item?.type?.name) === "RailStatusDock")
      return dock?.props?.closeSignal
    }
    try {
      const latestUserBar = latestProps(mocks.userBarProps) as { extension?: { dismissSuspended?: boolean } }
      expect(latestUserBar.extension?.dismissSuspended).toBe(true)
      expect(readRailDockCloseSignal()).toBe(0)

      const modal = render(createElement(
        Dialog,
        { open: true },
        createElement(DialogContent, null, createElement(DialogTitle, null, "Spotlight dialog")),
      ))
      await waitFor(() => expect(readRailDockCloseSignal()).toBe(1))

      // Closing the modal must not bump closeSignal again so CTA open_panel("tasks") stays open.
      modal.unmount()
      await act(async () => {})
      expect(readRailDockCloseSignal()).toBe(1)
    } finally {
      view.unmount()
      matchMediaSpy.mockRestore()
    }
  })
})
