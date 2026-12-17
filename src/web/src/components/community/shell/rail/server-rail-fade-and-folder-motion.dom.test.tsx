import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import type { CommunityFolder, NavigationServer } from "@/lib/community/models/navigation"
import type { ServerRailEntry } from "@alook/shared"

const dndCallbacks: { onDragStart?: (source: { kind: "server" | "folder"; id: string }) => void } = {}

vi.mock("./use-server-rail-dnd", () => ({
  RailDndBinding: () => null,
  RailEndDropTarget: () => null,
  RailFolderGapDropTarget: () => null,
  useServerRailDrag: () => ({ entity: null, offset: null, returning: null }),
  useServerRailDnd: (options: { onDragStart?: (source: { kind: "server" | "folder"; id: string }) => void }) => {
    dndCallbacks.onDragStart = options.onDragStart
    return {
      latest: { current: { canStart: () => false } },
      suppressClick: () => false,
      returning: null,
      cancel: () => {},
    }
  },
}))

vi.mock("@/hooks/community/mutations", () => ({
  useServerRailCommit: () => ({
    isCommandPending: () => false,
    mutate: vi.fn(),
  }),
}))

import { ServerRail } from "./server-rail"

const SERVERS: NavigationServer[] = [
  { id: "srv-1", name: "Alook Studio", initial: "A", icon: null, active: true, unread: false, mentions: 0 },
  { id: "srv-2", name: "Alpha", initial: "P", icon: null, active: false, unread: false, mentions: 0 },
  { id: "srv-3", name: "Beta", initial: "B", icon: null, active: false, unread: false, mentions: 0 },
  { id: "srv-4", name: "Delta", initial: "D", icon: null, active: false, unread: false, mentions: 0 },
  { id: "srv-5", name: "Nova", initial: "N", icon: null, active: false, unread: false, mentions: 0 },
]

const FOLDERS: CommunityFolder[] = [
  {
    id: "folder-projects",
    name: "Projects",
    servers: [SERVERS[1]!, SERVERS[2]!],
  },
]

const TOP_ORDER: ServerRailEntry[] = [
  { kind: "server", id: "srv-1" },
  { kind: "folder", id: "folder-projects" },
  { kind: "server", id: "srv-4" },
  { kind: "server", id: "srv-5" },
]

function stubMatchMedia(reducedMotion: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: reducedMotion && query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
}

function setScrollGeometry(
  el: HTMLElement,
  { scrollHeight, clientHeight, scrollTop }: { scrollHeight: number; clientHeight: number; scrollTop: number },
) {
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: scrollHeight })
  Object.defineProperty(el, "clientHeight", { configurable: true, value: clientHeight })
  Object.defineProperty(el, "scrollWidth", { configurable: true, value: 56 })
  Object.defineProperty(el, "clientWidth", { configurable: true, value: 56 })
  el.scrollTop = scrollTop
}

beforeEach(() => {
  sessionStorage.clear()
  stubMatchMedia(false)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("ServerRail scroll fade layer", () => {
  it("uses the non-scrolling fade layer driven by ScrollArea overflow edges without shadcn scroll-fade-y", async () => {
    vi.stubGlobal("ResizeObserver", undefined)
    const { container, getByTestId } = render(
      createElement(ServerRail, {
        servers: SERVERS,
        folders: [],
        activeServerId: "srv-1",
        view: "server",
        onHome: vi.fn(),
      }),
    )

    const root = container.querySelector<HTMLElement>('[data-slot="community-server-rail-viewport"]')!
    const fadeLayer = root.querySelector<HTMLElement>(':scope > [data-slot="community-server-rail-fade-layer"]')!
    const viewport = getByTestId(tid.serverRailScroll)
    const content = viewport.querySelector<HTMLElement>('[data-slot="scroll-area-content"]')!

    expect(fadeLayer).not.toBeNull()
    expect(fadeLayer.contains(viewport)).toBe(true)
    expect(content).not.toBeNull()
    expect(viewport).not.toHaveClass("scroll-fade-y")
    expect(viewport).not.toHaveClass("scroll-fade-4")

    setScrollGeometry(viewport, { scrollHeight: 720, clientHeight: 360, scrollTop: 0 })
    fireEvent.scroll(viewport)
    expect(root).not.toHaveAttribute("data-overflow-y-start")
    expect(root).toHaveAttribute("data-overflow-y-end")

    setScrollGeometry(viewport, { scrollHeight: 720, clientHeight: 360, scrollTop: 120 })
    fireEvent.scroll(viewport)
    expect(root).toHaveAttribute("data-overflow-y-start")
    expect(root).toHaveAttribute("data-overflow-y-end")

    setScrollGeometry(viewport, { scrollHeight: 720, clientHeight: 360, scrollTop: 360 })
    fireEvent.scroll(viewport)
    expect(root).toHaveAttribute("data-overflow-y-start")
    expect(root).not.toHaveAttribute("data-overflow-y-end")

    setScrollGeometry(viewport, { scrollHeight: 240, clientHeight: 360, scrollTop: 0 })
    fireEvent.scroll(viewport)
    expect(root).not.toHaveAttribute("data-overflow-y-start")
    expect(root).not.toHaveAttribute("data-overflow-y-end")
  })
})

describe("ServerRail folder expand and collapse displacement motion", () => {
  it("synchronizes folder drawer, sibling server transforms, and rail height on expand and collapse", () => {
    vi.useFakeTimers()
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })

    const { container, getByTestId } = render(
      createElement(ServerRail, {
        servers: SERVERS,
        folders: FOLDERS,
        topOrder: TOP_ORDER,
        activeServerId: "srv-1",
        view: "server",
        onHome: vi.fn(),
      }),
    )

    const items = container.querySelector<HTMLElement>('[data-slot="community-server-rail-items"]')!
    const folderBtn = getByTestId(tid.serverRailFolder("folder-projects"))
    const grid = container.querySelector<HTMLElement>('[data-slot="community-rail-folder-grid"]')!
    const belowServerRow = container.querySelector<HTMLElement>('[data-rail-focus-entity="server:srv-4"]')!

    const collapsedHeight = Number.parseFloat(items.style.height)
    const collapsedTransform = belowServerRow.style.transform

    expect(grid).toHaveAttribute("data-open", "false")
    expect(grid).toHaveAttribute("inert")
    expect(grid).toHaveAttribute("aria-hidden", "true")
    expect(grid).toHaveClass("grid-rows-[0fr]", "opacity-0")
    expect(grid).not.toHaveAttribute("data-mega")
    expect(items).not.toHaveAttribute("data-folder-motion")

    fireEvent.click(folderBtn)

    const expandedHeight = Number.parseFloat(items.style.height)
    const expandedTransform = belowServerRow.style.transform

    expect(expandedHeight).toBeGreaterThan(collapsedHeight)
    expect(expandedTransform).not.toBe(collapsedTransform)
    expect(items).toHaveAttribute("data-folder-motion", "true")
    expect(grid).toHaveAttribute("data-open", "true")
    expect(grid).not.toHaveAttribute("inert")
    expect(grid).not.toHaveAttribute("aria-hidden")
    expect(grid).toHaveClass("grid-rows-[1fr]", "opacity-100")

    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(items).not.toHaveAttribute("data-folder-motion")

    fireEvent.click(folderBtn)

    expect(Number.parseFloat(items.style.height)).toBe(collapsedHeight)
    expect(belowServerRow.style.transform).toBe(collapsedTransform)
    expect(items).toHaveAttribute("data-folder-motion", "true")
    expect(grid).toHaveAttribute("data-open", "false")
    expect(grid).toHaveAttribute("inert")
    expect(grid).toHaveAttribute("aria-hidden", "true")
    expect(grid).toHaveClass("grid-rows-[0fr]", "opacity-0")

    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(items).not.toHaveAttribute("data-folder-motion")
  })

  it("disables displacement motion when prefers-reduced-motion is enabled", () => {
    stubMatchMedia(true)
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })

    const { container, getByTestId } = render(
      createElement(ServerRail, {
        servers: SERVERS,
        folders: FOLDERS,
        topOrder: TOP_ORDER,
        activeServerId: "srv-1",
        view: "server",
        onHome: vi.fn(),
      }),
    )

    const items = container.querySelector<HTMLElement>('[data-slot="community-server-rail-items"]')!
    fireEvent.click(getByTestId(tid.serverRailFolder("folder-projects")))

    expect(items).not.toHaveAttribute("data-folder-motion")
  })

  it("cancels displacement motion immediately when a rail drag starts", () => {
    vi.useFakeTimers()
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })

    const { container, getByTestId } = render(
      createElement(ServerRail, {
        servers: SERVERS,
        folders: FOLDERS,
        topOrder: TOP_ORDER,
        activeServerId: "srv-1",
        view: "server",
        onHome: vi.fn(),
      }),
    )

    const items = container.querySelector<HTMLElement>('[data-slot="community-server-rail-items"]')!
    fireEvent.click(getByTestId(tid.serverRailFolder("folder-projects")))
    expect(items).toHaveAttribute("data-folder-motion", "true")

    act(() => {
      dndCallbacks.onDragStart?.({ kind: "server", id: "srv-4" })
    })
    expect(items).not.toHaveAttribute("data-folder-motion")
  })
})
