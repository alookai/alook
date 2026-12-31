import "../preview/styles.css"
import "../../web/src/components/brand/technostalgia-community.css"

import { type ReactNode } from "react"
import { flushSync } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { userEvent } from "vitest/browser"

vi.mock("@/hooks/community/mutations", () => ({
  useServerRailCommit: () => ({
    mutate: vi.fn(),
    isPending: false,
    isCommandPending: () => false,
  }),
}))

vi.mock("@/hooks/community/mutations/forward", () => ({
  useForwardMessages: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
}))

import festiveLights from "@/components/brand/festive-lights.module.css"
import technostalgia from "@/components/brand/technostalgia-community"
import { GroupDmAvatar } from "@/components/community/group-dm-avatar"
import { ForwardMessageDialog } from "@/components/community/messages/forward-message-dialog"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { ForwardServerOption, ForwardTarget } from "@/hooks/community/use-forward-picker"
import type { RenderMsg } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { compilePersonalPresetInlineStyle } from "@/lib/theme/personal-appearance-compiler"

let activeRoot: Root | null = null
let activeHost: HTMLDivElement | null = null

const FORWARD_SAMPLE_MESSAGES: RenderMsg[] = [
  {
    id: "fwd-msg-1",
    type: "chat",
    authorId: "user-alice",
    authorName: "Alice",
    authorAvatar: "A",
    content: "Checking destination rail spacing symmetry.",
    createdAt: "2026-12-10T12:00:00.000Z",
    grouped: false,
  },
]

const FORWARD_SAMPLE_SERVERS: ForwardServerOption[] = [
  { id: "srv-alpha", name: "Alpha", initial: "A", icon: null, writableCount: 1 },
  { id: "srv-beta", name: "Beta", initial: "B", icon: null, writableCount: 1 },
]

const FORWARD_SAMPLE_DMS: ForwardTarget[] = [
  {
    id: "dm-claire",
    kind: "dm",
    label: "Claire",
    subtitle: "@claire#1042",
    href: "/c/me/dm-claire",
    pinnedAt: null,
    canWrite: true,
    userId: "user-claire",
    avatar: "C",
    activityAt: "2026-12-10T12:00:00.000Z",
    visitedRank: 0,
  },
]

const FORWARD_SAMPLE_CHANNELS: Record<string, ForwardTarget[]> = {
  "srv-alpha": [
    {
      id: "ch-general",
      kind: "channel",
      label: "general",
      subtitle: "Alpha",
      href: "/c/channels/srv-alpha/ch-general",
      serverId: "srv-alpha",
      serverName: "Alpha",
      serverInitial: "A",
      categoryId: "cat-public",
      categoryName: "Public",
      categoryPosition: 0,
      position: 0,
      canWrite: true,
      activityAt: "2026-12-10T12:00:00.000Z",
      visitedRank: 1,
    },
  ],
  "srv-beta": [],
}

function settleFrames(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve())
    })
  })
}

async function waitForFolderMotionSettled(host: HTMLElement): Promise<void> {
  await settleFrames()
  await vi.waitFor(
    () => {
      const items = host.querySelector<HTMLElement>('[data-slot="community-server-rail-items"]')
      expect(items?.getAttribute("data-folder-motion")).not.toBe("true")
      const running = host
        .getAnimations({ subtree: true })
        .filter((animation) => animation.playState === "running")
      expect(running).toHaveLength(0)
    },
    { timeout: 1500, interval: 16 },
  )
  await settleFrames()
}

function mountRailSurface({
  shellClassName,
  railClassName,
  surfaceClassName,
  dark,
  height = 480,
  children,
}: {
  shellClassName?: string
  railClassName?: string
  surfaceClassName?: string
  dark: boolean
  height?: number
  children: ReactNode
}): HTMLDivElement {
  document.documentElement.classList.toggle("dark", dark)
  document.documentElement.classList.toggle("light", !dark)
  document.documentElement.setAttribute("data-color-mode", dark ? "dark" : "light")
  document.body.className = ""
  document.body.style.margin = "0"

  const host = document.createElement("div")
  host.style.width = "320px"
  host.style.height = `${height}px`
  host.style.display = "flex"
  host.style.overflow = "hidden"
  if (shellClassName) host.className = shellClassName
  host.setAttribute("data-alook", "app-shell")
  host.setAttribute("data-slot", "community-shell-root")
  host.setAttribute("data-theme-mode", dark ? "dark" : "light")
  host.setAttribute("data-tn-mode", dark ? "dark" : "light")
  document.body.appendChild(host)

  const root = createRoot(host)
  flushSync(() => {
    root.render(
      <TooltipProvider>
        <div
          data-community-rail=""
          data-theme-mode={dark ? "dark" : "light"}
          data-tn-mode={dark ? "dark" : "light"}
          className={`flex min-h-0 ${railClassName ?? ""}`}
        >
          {children}
        </div>
        <div
          data-alook="app-surface"
          data-slot="community-app-surface"
          className={`min-w-0 flex-1 ${surfaceClassName ?? ""}`}
        />
      </TooltipProvider>,
    )
  })
  activeHost = host
  activeRoot = root
  return host
}

function measureRailGeometry(host: HTMLElement) {
  const nav = host.querySelector<HTMLElement>('[data-alook="server-rail"]')!
  const home = nav.querySelector<HTMLElement>(`[data-testid="${tid.homeButton}"]`)!
  const divider = nav.querySelector<HTMLElement>('[data-slot="community-server-rail-spacer"]')!
  const scrollViewport = nav.querySelector<HTMLElement>(`[data-testid="${tid.serverRailScroll}"]`)!
  const serverBoxes = Array.from(
    nav.querySelectorAll<HTMLElement>('[data-slot="community-server-rail-items"] [data-rail-active-tab-box]'),
  )
  const firstServerLink = nav.querySelector<HTMLElement>(
    '[data-slot="community-server-rail-items"] [data-testid^="community-server-icon-"]',
  )!
  const endDrop = nav.querySelector<HTMLElement>(`[data-testid="${tid.serverRailEnd}"]`)!
  const addButton = nav.querySelector<HTMLElement>(`[data-testid="${tid.serverAdd}"]`)!
  const activeTab = nav.querySelector<HTMLElement>('[data-slot="community-server-rail-active-tab"]')!

  const homeRect = home.getBoundingClientRect()
  const dividerRect = divider.getBoundingClientRect()
  const viewportRect = scrollViewport.getBoundingClientRect()
  const firstRect = serverBoxes[0]!.getBoundingClientRect()
  const secondRect = serverBoxes[1]!.getBoundingClientRect()
  const lastRect = serverBoxes.at(-1)!.getBoundingClientRect()
  const firstLinkRect = firstServerLink.getBoundingClientRect()
  const endRect = endDrop.getBoundingClientRect()
  const addRect = addButton.getBoundingClientRect()
  const tabRect = activeTab.getBoundingClientRect()

  return {
    homeToDivider: Math.round((dividerRect.top - homeRect.bottom) * 100) / 100,
    dividerToFirstServer: Math.round((firstRect.top - dividerRect.bottom) * 100) / 100,
    firstToSecondServer: Math.round((secondRect.top - firstRect.bottom) * 100) / 100,
    lastServerToEndDrop: Math.round((endRect.top - lastRect.bottom) * 100) / 100,
    lastServerToViewportBottom: Math.round((viewportRect.bottom - lastRect.bottom) * 100) / 100,
    viewportBottomToAddButton: Math.round((addRect.top - viewportRect.bottom) * 100) / 100,
    lastServerToAddButton: Math.round((addRect.top - lastRect.bottom) * 100) / 100,
    firstServerFocusRingClearance: Math.round((firstLinkRect.top - 2 - viewportRect.top) * 100) / 100,
    activeTabClearanceAboveDivider: Math.round((dividerRect.top - tabRect.bottom) * 100) / 100,
    activeTabClearanceBelowDivider: Math.round((tabRect.top - dividerRect.bottom) * 100) / 100,
    activeTabFlushTop: activeTab.getAttribute("data-flush-top"),
    activeTabOpacity: getComputedStyle(activeTab).opacity,
  }
}

afterEach(() => {
  if (activeRoot) {
    flushSync(() => {
      activeRoot?.unmount()
    })
    activeRoot = null
  }
  activeHost?.remove()
  activeHost = null
  document.body.className = ""
  document.documentElement.classList.remove("dark", "light")
  document.documentElement.removeAttribute("data-color-mode")
})

describe("ServerRail unified vertical spacing symmetry across themes", () => {
  const cases = [
    { label: "Default Light", dark: false },
    { label: "Default Dark", dark: true },
    { label: "Technostalgia Light", shellClassName: technostalgia.theme, dark: false },
    { label: "Technostalgia Dark", shellClassName: technostalgia.theme, dark: true },
    { label: "Festive Lights isolated (Light outer mode)", shellClassName: festiveLights.theme, dark: false },
    { label: "Festive Lights isolated (Dark outer mode)", shellClassName: festiveLights.theme, dark: true },
    {
      label: "Festive Lights server inside Technostalgia shell (Dark)",
      railClassName: technostalgia.theme,
      surfaceClassName: festiveLights.theme,
      dark: true,
    },
  ]

  for (const themeCase of cases) {
    for (const view of ["dm", "server"] as const) {
      it(`keeps unified 8px gap and 12px/12px divider symmetry in ${themeCase.label} (${view === "dm" ? "Home active" : "Server active"})`, async () => {
        const activeServerId = view === "server" ? DEMO_SERVERS[0]!.id : ""
        const host = mountRailSurface({
          shellClassName: themeCase.shellClassName,
          railClassName: themeCase.railClassName,
          surfaceClassName: themeCase.surfaceClassName,
          dark: themeCase.dark,
          children: (
            <ServerRail
              servers={DEMO_SERVERS.map((server) => ({
                ...server,
                active: view === "server" && server.id === activeServerId,
              }))}
              folders={[]}
              activeServerId={activeServerId}
              view={view}
              bottomInset={0}
              onHome={vi.fn()}
              onServer={vi.fn()}
              onServerNavigate={vi.fn()}
            />
          ),
        })

        await settleFrames()
        window.dispatchEvent(new Event("resize"))
        await settleFrames()

        const metrics = measureRailGeometry(host)
        expect(metrics.homeToDivider).toBe(12)
        expect(metrics.dividerToFirstServer).toBe(12)
        expect(metrics.homeToDivider - metrics.dividerToFirstServer).toBe(0)
        expect(metrics.firstToSecondServer).toBe(8)
        expect(metrics.lastServerToEndDrop).toBe(0)
        expect(metrics.lastServerToViewportBottom).toBe(8)
        expect(metrics.viewportBottomToAddButton).toBe(4)
        expect(metrics.lastServerToAddButton).toBe(12)
        expect(metrics.firstServerFocusRingClearance).toBe(4)
        expect(metrics.activeTabOpacity).toBe("1")
        if (view === "dm") {
          expect(metrics.activeTabFlushTop).toBe("true")
          expect(metrics.activeTabClearanceAboveDivider).toBe(8)
        } else {
          expect(metrics.activeTabFlushTop).toBeNull()
          expect(metrics.activeTabClearanceBelowDivider).toBe(8)
        }
      })
    }
  }

  for (const dark of [false, true]) {
    it(`gives ServerRail Home and Server buttons matching 3D keycap bevels in Technostalgia ${dark ? "Dark" : "Light"}`, async () => {
      const activeServerId = DEMO_SERVERS[0]!.id
      const host = mountRailSurface({
        shellClassName: technostalgia.theme,
        dark,
        children: (
          <ServerRail
            servers={DEMO_SERVERS.map((server) => ({ ...server, active: server.id === activeServerId }))}
            folders={[]}
            activeServerId={activeServerId}
            view="server"
            bottomInset={0}
            onHome={vi.fn()}
            onServer={vi.fn()}
            onServerNavigate={vi.fn()}
          />
        ),
      })

      await settleFrames()
      const nav = host.querySelector<HTMLElement>('[data-alook="server-rail"]')!
      const home = nav.querySelector<HTMLElement>(`[data-testid="${tid.homeButton}"]`)!
      const homeCap = home.querySelector<HTMLElement>(":scope > div")!
      const activeServerCap = nav.querySelector<HTMLElement>(`[data-testid="${tid.serverIcon(activeServerId)}"] > div`)!
      const restingServerCap = nav.querySelector<HTMLElement>(`[data-testid="${tid.serverIcon(DEMO_SERVERS[1]!.id)}"] > div`)!

      const homeStyle = getComputedStyle(homeCap)
      const restingServerStyle = getComputedStyle(restingServerCap)
      const activeServerStyle = getComputedStyle(activeServerCap)
      const homeAfter = getComputedStyle(homeCap, "::after")
      const restingAfter = getComputedStyle(restingServerCap, "::after")
      const activeAfter = getComputedStyle(activeServerCap, "::after")

      expect(homeStyle.borderRadius).toBe("12px")
      expect(homeStyle.boxShadow).toBe(restingServerStyle.boxShadow)
      expect(homeStyle.boxShadow).not.toBe("none")
      expect(homeStyle.boxShadow).not.toBe(activeServerStyle.boxShadow)
      expect(homeAfter.boxShadow).toBe(restingAfter.boxShadow)
      expect(homeAfter.boxShadow).toContain("inset")
      expect(homeAfter.backgroundImage).toContain("linear-gradient")
      expect(activeAfter.boxShadow).toContain("inset")
      expect(activeAfter.boxShadow).not.toBe(restingAfter.boxShadow)

      await userEvent.tab()
      expect(document.activeElement).toBe(home)
      expect(home.matches(":focus-visible")).toBe(true)
      const homeFocusStyle = getComputedStyle(home)
      expect(homeFocusStyle.outlineStyle).toBe("solid")
      expect(homeFocusStyle.outlineWidth).toBe("2px")
      expect(homeFocusStyle.outlineOffset).toBe("2px")
      expect(homeFocusStyle.boxShadow).toBe("none")
    })
  }

  it("preserves vertical scroll-fade behavior and top clearance under overflow in Technostalgia", async () => {
    const host = mountRailSurface({
      shellClassName: technostalgia.theme,
      dark: false,
      height: 220,
      children: (
        <ServerRail
          servers={DEMO_SERVERS.map((server, index) => ({ ...server, active: index === 0 }))}
          folders={[]}
          activeServerId={DEMO_SERVERS[0]!.id}
          view="server"
          bottomInset={0}
          onHome={vi.fn()}
          onServer={vi.fn()}
          onServerNavigate={vi.fn()}
        />
      ),
    })

    await settleFrames()
    const root = host.querySelector<HTMLElement>('[data-slot="community-server-rail-viewport"]')!
    const fadeLayer = host.querySelector<HTMLElement>('[data-slot="community-server-rail-fade-layer"]')!
    const viewport = host.querySelector<HTMLElement>(`[data-testid="${tid.serverRailScroll}"]`)!
    expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight)
    viewport.scrollTop = 0
    viewport.dispatchEvent(new Event("scroll"))
    await settleFrames()
    expect(root.hasAttribute("data-overflow-y-start")).toBe(false)
    expect(root.hasAttribute("data-overflow-y-end")).toBe(true)
    expect(getComputedStyle(fadeLayer).getPropertyValue("--rail-fade-start").trim()).not.toBe("transparent")
    expect(getComputedStyle(fadeLayer).getPropertyValue("--rail-fade-end").trim()).toBe("transparent")

    viewport.scrollTop = 28
    viewport.dispatchEvent(new Event("scroll"))
    await settleFrames()
    expect(root.hasAttribute("data-overflow-y-start")).toBe(true)
    expect(getComputedStyle(fadeLayer).getPropertyValue("--rail-fade-start").trim()).toBe("transparent")
    expect(getComputedStyle(fadeLayer).maskImage).toContain("linear-gradient")
  })

  it("keeps open folder drawer padding and end-drop alignment at 8px in Technostalgia", async () => {
    const folderId = "folder-projects"
    const host = mountRailSurface({
      shellClassName: technostalgia.theme,
      dark: false,
      children: (
        <ServerRail
          servers={DEMO_SERVERS}
          folders={[{ id: folderId, name: "Projects", servers: DEMO_SERVERS.slice(0, 2) }]}
          activeServerId={DEMO_SERVERS[0]!.id}
          view="server"
          bottomInset={0}
          onHome={vi.fn()}
          onServer={vi.fn()}
          onServerNavigate={vi.fn()}
        />
      ),
    })

    await settleFrames()
    const folderToggle = host.querySelector<HTMLButtonElement>(`[data-testid="${tid.serverRailFolder(folderId)}"]`)!
    folderToggle.click()
    await waitForFolderMotionSettled(host)

    const drawer = host.querySelector<HTMLElement>("[data-rail-folder-drawer]")!
    const folderSurface = host.querySelector<HTMLElement>('[data-slot="community-rail-folder-surface"]')!
    const childBoxes = Array.from(drawer.querySelectorAll<HTMLElement>("[data-rail-active-tab-box]"))
    const folderEndDrop = drawer.querySelector<HTMLElement>(`[data-testid="${tid.serverRailFolderEnd(folderId)}"]`)!
    expect(childBoxes).toHaveLength(2)

    const drawerRect = drawer.getBoundingClientRect()
    const surfaceRect = folderSurface.getBoundingClientRect()
    const child0 = childBoxes[0]!.getBoundingClientRect()
    const child1 = childBoxes[1]!.getBoundingClientRect()
    const endRect = folderEndDrop.getBoundingClientRect()

    expect(Math.round(child0.top - drawerRect.top)).toBe(8)
    expect(Math.round(child1.top - child0.bottom)).toBe(8)
    expect(Math.round(endRect.top - child1.bottom)).toBe(0)
    expect(Math.round(drawerRect.bottom - child1.bottom)).toBe(8)
    expect(drawer.scrollHeight).toBeLessThanOrEqual(drawer.clientHeight)
    expect(Math.round(surfaceRect.height)).toBe(148)
  })

  it("animates folder expand and collapse strictly via GPU transform and opacity without height, padding, inset, or grid-template-rows transitions", async () => {
    sessionStorage.clear()
    const folderId = "folder-gpu-motion"
    const host = mountRailSurface({
      shellClassName: technostalgia.theme,
      dark: true,
      height: 640,
      children: (
        <ServerRail
          servers={DEMO_SERVERS}
          folders={[{ id: folderId, name: "Projects", servers: DEMO_SERVERS.slice(0, 2) }]}
          activeServerId={DEMO_SERVERS[0]!.id}
          view="server"
          bottomInset={0}
          onHome={vi.fn()}
          onServer={vi.fn()}
          onServerNavigate={vi.fn()}
        />
      ),
    })

    await settleFrames()
    const items = host.querySelector<HTMLElement>('[data-slot="community-server-rail-items"]')!
    const addSlot = host.querySelector<HTMLElement>('[data-slot="community-server-rail-add"]')!
    const folderSurface = host.querySelector<HTMLElement>('[data-slot="community-rail-folder-surface"]')!
    const folderBackdrop = host.querySelector<HTMLElement>('[data-slot="community-rail-folder-backdrop"]')!
    const folderGrid = host.querySelector<HTMLElement>('[data-slot="community-rail-folder-grid"]')!
    const folderToggle = host.querySelector<HTMLButtonElement>(`[data-testid="${tid.serverRailFolder(folderId)}"]`)!
    const siblingRow = host.querySelector<HTMLElement>(`[data-rail-focus-entity="server:${DEMO_SERVERS[2]!.id}"]`)!

    const collapsedHeight = items.getBoundingClientRect().height
    folderToggle.click()
    await new Promise((resolve) => requestAnimationFrame(resolve))

    const drawerContent = host.querySelector<HTMLElement>('[data-slot="community-rail-folder-drawer-content"]')!
    const forbiddenProps = ["height", "padding", "padding-top", "padding-bottom", "inset", "top", "bottom", "left", "right", "grid-template-rows"]
    const transitionProps = (el: HTMLElement) =>
      getComputedStyle(el).transitionProperty.split(",").map((prop) => prop.trim())

    for (const el of [items, folderSurface, folderBackdrop, folderGrid, addSlot, siblingRow, drawerContent]) {
      const props = transitionProps(el)
      for (const forbidden of forbiddenProps) {
        expect(props).not.toContain(forbidden)
      }
    }
    expect(transitionProps(siblingRow)).toEqual(["transform"])
    expect(transitionProps(drawerContent).sort()).toEqual(["opacity", "transform"])
    expect(getComputedStyle(addSlot).willChange).toContain("transform")

    await waitForFolderMotionSettled(host)
    const expandedHeight = items.getBoundingClientRect().height
    expect(expandedHeight).toBeGreaterThan(collapsedHeight)

    folderToggle.click()
    await new Promise((resolve) => setTimeout(resolve, 60))
    // During collapse motion, container height remains held at expandedHeight while addSlot translates upward on GPU
    expect(Math.round(items.getBoundingClientRect().height)).toBe(Math.round(expandedHeight))
    expect(getComputedStyle(addSlot).transform).not.toBe("none")

    await waitForFolderMotionSettled(host)
    expect(Math.round(items.getBoundingClientRect().height)).toBe(Math.round(collapsedHeight))
    expect(getComputedStyle(addSlot).transform).toBe("none")
  })

  it("virtualizes a 250-server rail under 650 DOM nodes and 35 SVGs while preserving exact 8px spacing across scroll", async () => {
    const servers250 = Array.from({ length: 250 }, (_, index) => ({
      id: `srv-${index}`,
      name: `Server ${index + 1}`,
      initial: String.fromCharCode(65 + (index % 26)),
      icon: null,
      active: index === 0,
      unread: index % 7 === 0,
      mentions: index % 15 === 0 ? 3 : 0,
    }))
    const host = mountRailSurface({
      shellClassName: technostalgia.theme,
      dark: true,
      height: 760,
      children: (
        <ServerRail
          servers={servers250}
          folders={[]}
          activeServerId="srv-0"
          view="server"
          bottomInset={0}
          onHome={vi.fn()}
          onServer={vi.fn()}
          onServerNavigate={vi.fn()}
        />
      ),
    })

    await settleFrames()
    const nav = host.querySelector<HTMLElement>('[data-alook="server-rail"]')!
    const viewport = nav.querySelector<HTMLElement>(`[data-testid="${tid.serverRailScroll}"]`)!
    const totalDomNodes = nav.querySelectorAll("*").length
    const totalSvgs = nav.querySelectorAll("svg").length

    expect(totalDomNodes).toBeLessThan(650)
    expect(totalSvgs).toBeLessThan(35)
    expect(viewport.scrollHeight).toBeGreaterThanOrEqual(250 * 48 - 8)

    const topBoxes = Array.from(
      nav.querySelectorAll<HTMLElement>('[data-slot="community-server-rail-items"] [data-rail-active-tab-box]'),
    )
    expect(topBoxes.length).toBeGreaterThanOrEqual(10)
    expect(topBoxes.length).toBeLessThanOrEqual(30)
    expect(Math.round(topBoxes[1]!.getBoundingClientRect().top - topBoxes[0]!.getBoundingClientRect().bottom)).toBe(8)

    // Scroll to mid-list (~server 120) and verify bounded DOM & exact 8px spacing
    viewport.scrollTop = 120 * 48
    viewport.dispatchEvent(new Event("scroll"))
    await settleFrames()

    expect(nav.querySelectorAll("*").length).toBeLessThan(700)
    expect(nav.querySelectorAll("svg").length).toBeLessThan(35)
    const midBoxes = Array.from(
      nav.querySelectorAll<HTMLElement>('[data-slot="community-server-rail-items"] [data-rail-active-tab-box]'),
    )
      .map((el) => el.getBoundingClientRect())
      .filter((rect) => rect.top >= viewport.getBoundingClientRect().top && rect.bottom <= viewport.getBoundingClientRect().bottom)
      .sort((a, b) => a.top - b.top)
    expect(midBoxes.length).toBeGreaterThanOrEqual(6)
    expect(Math.round(midBoxes[1]!.top - midBoxes[0]!.bottom)).toBe(8)
  })

  it("virtualizes an expanded 60-server mega-folder with exact backdrop alignment and bounded DOM", async () => {
    const megaServers = Array.from({ length: 65 }, (_, index) => ({
      id: `mega-${index}`,
      name: `Mega ${index + 1}`,
      initial: String.fromCharCode(65 + (index % 26)),
      icon: null,
      active: index === 0,
      unread: false,
      mentions: 0,
    }))
    const folderId = "folder-mega"
    const megaTopOrder = [
      { kind: "server" as const, id: "mega-0" },
      { kind: "folder" as const, id: folderId },
      { kind: "server" as const, id: "mega-1" },
      ...megaServers.slice(62).map((server) => ({ kind: "server" as const, id: server.id })),
    ]
    const host = mountRailSurface({
      shellClassName: technostalgia.theme,
      dark: false,
      height: 600,
      children: (
        <ServerRail
          servers={megaServers}
          folders={[{ id: folderId, name: "Mega Projects", servers: megaServers.slice(2, 62) }]}
          topOrder={megaTopOrder}
          activeServerId="mega-0"
          view="server"
          bottomInset={0}
          onHome={vi.fn()}
          onServer={vi.fn()}
          onServerNavigate={vi.fn()}
        />
      ),
    })

    await settleFrames()
    const nav = host.querySelector<HTMLElement>('[data-alook="server-rail"]')!
    // Collapsed mega-folder mounts 0 children
    expect(nav.querySelectorAll('[data-rail-folder-drawer] [data-rail-active-tab-box]')).toHaveLength(0)

    const folderToggle = nav.querySelector<HTMLButtonElement>(`[data-testid="${tid.serverRailFolder(folderId)}"]`)!
    folderToggle.click()
    await settleFrames()

    const drawer = nav.querySelector<HTMLElement>("[data-rail-folder-drawer]")!
    const megaWrap = drawer.firstElementChild as HTMLElement
    const childBoxes = Array.from(drawer.querySelectorAll<HTMLElement>("[data-rail-active-tab-box]"))
      .map((el) => el.getBoundingClientRect())
      .sort((a, b) => a.top - b.top)
    expect(childBoxes.length).toBeGreaterThanOrEqual(8)
    expect(childBoxes.length).toBeLessThanOrEqual(30)
    expect(Math.round(childBoxes[0]!.top - drawer.getBoundingClientRect().top)).toBe(8)
    expect(Math.round(childBoxes[1]!.top - childBoxes[0]!.bottom)).toBe(8)
    expect(getComputedStyle(megaWrap).paddingBottom).toBe("8px")
    expect(drawer.scrollHeight).toBeLessThanOrEqual(drawer.clientHeight)
    expect(nav.querySelectorAll("*").length).toBeLessThan(700)
  })

  for (const themeCase of [
    { label: "Default", bodyClassName: "" },
    { label: "Technostalgia", bodyClassName: technostalgia.theme },
  ]) {
    it(`keeps ForwardMessageDialog companion server rail divider-free with clean 8px spacing in ${themeCase.label}`, async () => {
      document.documentElement.classList.remove("dark")
      document.documentElement.classList.add("light")
      document.body.className = themeCase.bodyClassName
      document.body.style.margin = "0"

      const host = document.createElement("div")
      document.body.appendChild(host)
      const root = createRoot(host)
      flushSync(() => {
        root.render(
          <TooltipProvider>
            <ForwardMessageDialog
              open
              onOpenChange={vi.fn()}
              sourceChannelId="ch-source"
              messages={FORWARD_SAMPLE_MESSAGES}
              previewData={{
                quickPickTargets: [],
                servers: FORWARD_SAMPLE_SERVERS,
                dmTargets: FORWARD_SAMPLE_DMS,
                channelsByServer: FORWARD_SAMPLE_CHANNELS,
              }}
            />
          </TooltipProvider>,
        )
      })
      activeHost = host
      activeRoot = root

      await settleFrames()
      await new Promise((resolve) => setTimeout(resolve, 100))
      await settleFrames()

      const nav = document.querySelector<HTMLElement>('[data-slot="forward-server-rail"]')!
      const home = nav.querySelector<HTMLElement>('[data-testid="forward-rail-dms"]')!
      const divider = nav.querySelector<HTMLElement>('[data-slot="separator"]')
      const firstServerBox = nav.querySelector<HTMLElement>(
        '[data-slot="community-server-rail-viewport"] [data-rail-active-tab-box]',
      )!

      expect(divider).toBeNull()

      const homeRect = home.getBoundingClientRect()
      const firstRect = firstServerBox.getBoundingClientRect()
      const homeToFirstServer = Math.round((firstRect.top - homeRect.bottom) * 100) / 100

      expect(homeToFirstServer).toBe(8)
    })
  }

  for (const themeCase of [
    { label: "Default Light", dark: false, preset: null as "matcha" | null },
    { label: "Default Dark", dark: true, preset: null as "matcha" | null },
    { label: "Matcha Light", dark: false, preset: "matcha" as const },
  ]) {
    it(`preserves inset boundary contrast and 0px folder geometry in ${themeCase.label}`, async () => {
      sessionStorage.clear()
      const folderId = "folder-contrast"
      const host = mountRailSurface({
        shellClassName: technostalgia.theme,
        dark: themeCase.dark,
        children: (
          <ServerRail
            servers={DEMO_SERVERS}
            folders={[{ id: folderId, name: "Projects", servers: DEMO_SERVERS.slice(0, 2) }]}
            activeServerId={DEMO_SERVERS[0]!.id}
            view="server"
            bottomInset={0}
            onHome={vi.fn()}
            onServer={vi.fn()}
            onServerNavigate={vi.fn()}
          />
        ),
      })
      if (themeCase.preset) {
        const vars = compilePersonalPresetInlineStyle(
          themeCase.preset,
          themeCase.dark ? "dark" : "light",
          "technostalgia",
        )
        if (vars) {
          for (const [k, v] of Object.entries(vars)) {
            host.style.setProperty(k, v)
          }
        }
      }

      await settleFrames()
      const backdrop = host.querySelector<HTMLElement>('[data-slot="community-rail-folder-backdrop"]')!
      const collapsedRect = backdrop.getBoundingClientRect()
      const collapsedStyle = getComputedStyle(backdrop)
      expect(Math.round(collapsedRect.width)).toBe(40)
      expect(Math.round(collapsedRect.height)).toBe(40)
      expect(collapsedStyle.boxShadow).toContain("inset")
      expect(collapsedStyle.boxShadow).toContain("1px")
      expect(collapsedStyle.backgroundColor).not.toBe("rgba(0, 0, 0, 0)")

      const folderToggle = host.querySelector<HTMLButtonElement>(
        `[data-testid="${tid.serverRailFolder(folderId)}"]`,
      )!
      folderToggle.click()
      await waitForFolderMotionSettled(host)

      const expandedRect = backdrop.getBoundingClientRect()
      const expandedStyle = getComputedStyle(backdrop)
      expect(Math.round(expandedRect.width)).toBe(48)
      expect(Math.round(expandedRect.height)).toBe(148)
      expect(expandedStyle.boxShadow).toContain("inset")
      expect(expandedStyle.boxShadow).toContain("1px")

      // Verify both empty and multi-tile GroupDmAvatar branches render inset boundary rings
      const avatarMount = document.createElement("div")
      avatarMount.style.backgroundColor = "var(--sidebar)"
      host.appendChild(avatarMount)
      const avatarRoot = createRoot(avatarMount)
      flushSync(() => {
        avatarRoot.render(
          <div>
            <GroupDmAvatar members={[]} size={32} />
            <GroupDmAvatar
              members={[
                { id: "u1", name: "Alice", avatar: "A", avatarVersion: 0, kind: "human" },
                { id: "u2", name: "Bob", avatar: "B", avatarVersion: 0, kind: "human" },
              ]}
              size={32}
            />
          </div>,
        )
      })
      await settleFrames()
      const avatars = Array.from(avatarMount.querySelectorAll<HTMLElement>('[data-slot="group-dm-avatar"]'))
      expect(avatars).toHaveLength(2)
      for (const avatar of avatars) {
        const style = getComputedStyle(avatar)
        const rect = avatar.getBoundingClientRect()
        expect(Math.round(rect.width)).toBe(32)
        expect(Math.round(rect.height)).toBe(32)
        expect(style.boxShadow).toContain("inset")
        expect(style.boxShadow).toContain("1px")
        expect(style.backgroundColor).not.toBe("rgba(0, 0, 0, 0)")
      }
      avatarRoot.unmount()
    })
  }
})
