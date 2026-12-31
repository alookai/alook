import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, createMatchMediaMock, fireEvent, render } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import type { CommunityFolder, NavigationServer } from "@/lib/community/models/navigation"
import type { RailInstruction } from "@/lib/community/navigation/server-rail-model"
import type { ServerRailEntry } from "@alook/shared"

const dndCallbacks: {
  onDragStart?: (source: { kind: "server" | "folder"; id: string }) => void
  onPreview?: (instruction: RailInstruction | null) => void
} = {}

vi.mock("./use-server-rail-dnd", () => ({
  RailDndBinding: () => null,
  RailEndDropTarget: () => null,
  RailFolderGapDropTarget: () => null,
  useServerRailDrag: () => ({ entity: null, offset: null, returning: null }),
  useServerRailDnd: (options: {
    onDragStart?: (source: { kind: "server" | "folder"; id: string }) => void
    onPreview?: (instruction: RailInstruction | null) => void
  }) => {
    dndCallbacks.onDragStart = options.onDragStart
    dndCallbacks.onPreview = options.onPreview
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
  vi.stubGlobal(
    "matchMedia",
    createMatchMediaMock((query) => reducedMotion && query.includes("prefers-reduced-motion")),
  )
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
  it("drives folder expand and collapse with GPU transforms while holding container height across collapse", () => {
    vi.useFakeTimers()
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })

    const animateCalls: Array<{
      slot: string | null
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null
      options: KeyframeAnimationOptions | number | undefined
      cancelled: boolean
    }> = []
    const originalAnimate = HTMLElement.prototype.animate
    HTMLElement.prototype.animate = function mockAnimate(
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
      options?: KeyframeAnimationOptions | number,
    ) {
      const record = {
        slot: this.getAttribute("data-slot"),
        keyframes,
        options,
        cancelled: false,
      }
      animateCalls.push(record)
      return {
        cancel: () => {
          record.cancelled = true
        },
      } as unknown as Animation
    }

    try {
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
      const addSlot = container.querySelector<HTMLElement>('[data-slot="community-server-rail-add"]')!
      const folderBtn = getByTestId(tid.serverRailFolder("folder-projects"))
      const grid = container.querySelector<HTMLElement>('[data-slot="community-rail-folder-grid"]')!
      const belowServerRow = container.querySelector<HTMLElement>('[data-rail-focus-entity="server:srv-4"]')!

      const collapsedHeight = Number.parseFloat(items.style.height)
      const collapsedTransform = belowServerRow.style.transform

      const effectiveItemsHeight = () => Math.max(
        Number.parseFloat(items.style.height) || 0,
        Number.parseFloat(items.style.minHeight) || 0,
      )

      vi.spyOn(addSlot, "getBoundingClientRect").mockImplementation(() => {
        const isExpandedNow = effectiveItemsHeight() > collapsedHeight
        const top = isExpandedNow ? 424 : 320
        return {
          top,
          bottom: top + 40,
          left: 0,
          right: 56,
          width: 56,
          height: 40,
          x: 0,
          y: top,
          toJSON: () => ({}),
        } as DOMRect
      })

      expect(collapsedTransform).toMatch(/^translate3d\(0,\s*\d+px,\s*0\)$/)
      expect(grid).toHaveAttribute("data-open", "false")
      expect(grid).toHaveAttribute("inert")
      expect(grid).toHaveAttribute("aria-hidden", "true")
      expect(grid).not.toHaveClass("grid-rows-[0fr]")
      expect(grid).not.toHaveClass("grid-rows-[1fr]")
      expect(grid).not.toHaveAttribute("data-mega")
      expect(items).not.toHaveAttribute("data-folder-motion")
      expect(addSlot).not.toHaveAttribute("data-folder-motion")

      fireEvent.click(folderBtn)

      const expandedHeight = Number.parseFloat(items.style.height)
      const expandedTransform = belowServerRow.style.transform
      const drawerContent = container.querySelector<HTMLElement>('[data-slot="community-rail-folder-drawer-content"]')!

      expect(expandedHeight).toBeGreaterThan(collapsedHeight)
      expect(items.style.minHeight).toBe("")
      expect(expandedTransform).not.toBe(collapsedTransform)
      expect(expandedTransform).toMatch(/^translate3d\(0,\s*\d+px,\s*0\)$/)
      expect(items).toHaveAttribute("data-folder-motion", "true")
      expect(addSlot).toHaveAttribute("data-folder-motion", "true")
      expect(grid).toHaveAttribute("data-open", "true")
      expect(grid).not.toHaveAttribute("inert")
      expect(grid).not.toHaveAttribute("aria-hidden")
      expect(drawerContent).toHaveAttribute("data-open", "true")
      expect(drawerContent).toHaveClass("py-2")
      const folderSurface = container.querySelector<HTMLElement>('[data-slot="community-rail-folder-surface"]')!
      expect(folderSurface).toHaveClass("pt-1")
      expect(folderSurface).not.toHaveClass("py-1")

      const expandAddAnim = animateCalls.find((call) => call.slot === "community-server-rail-add")
      const expandBackdropAnim = animateCalls.find((call) => call.slot === "community-rail-folder-backdrop")
      const expandHeaderAnim = animateCalls.find((call) => call.slot === "community-rail-folder-header")
      expect(expandAddAnim?.keyframes).toEqual([
        { transform: "translate3d(0, -104px, 0)" },
        { transform: "translate3d(0, 0px, 0)" },
      ])
      expect(expandBackdropAnim).toBeDefined()
      expect(expandHeaderAnim).toBeDefined()
      for (const call of animateCalls) {
        const frames = Array.isArray(call.keyframes) ? call.keyframes : []
        for (const frame of frames) {
          expect(Object.keys(frame)).toEqual(["transform"])
        }
      }

      act(() => {
        vi.advanceTimersByTime(300)
      })
      expect(items).not.toHaveAttribute("data-folder-motion")
      expect(addSlot).not.toHaveAttribute("data-folder-motion")

      animateCalls.length = 0
      fireEvent.click(folderBtn)

      // Container minHeight holds box height at expandedHeight during collapse so ScrollArea/viewport never reflow mid-motion
      expect(effectiveItemsHeight()).toBe(expandedHeight)
      expect(Number.parseFloat(items.style.minHeight)).toBe(expandedHeight)
      expect(belowServerRow.style.transform).toBe(collapsedTransform)
      expect(items).toHaveAttribute("data-folder-motion", "true")
      expect(addSlot).toHaveAttribute("data-folder-motion", "true")
      expect(grid).toHaveAttribute("data-open", "false")
      expect(grid).toHaveAttribute("inert")
      expect(grid).toHaveAttribute("aria-hidden", "true")
      expect(drawerContent).toHaveAttribute("data-open", "false")

      const collapseAddAnim = animateCalls.find((call) => call.slot === "community-server-rail-add")
      expect(collapseAddAnim?.keyframes).toEqual([
        { transform: "translate3d(0, 0px, 0)" },
        { transform: `translate3d(0, ${collapsedHeight - expandedHeight}px, 0)` },
      ])
      expect(collapseAddAnim?.options).toMatchObject({ fill: "forwards" })

      act(() => {
        vi.advanceTimersByTime(300)
      })
      expect(items).not.toHaveAttribute("data-folder-motion")
      expect(addSlot).not.toHaveAttribute("data-folder-motion")
      expect(Number.parseFloat(items.style.height)).toBe(collapsedHeight)
      expect(items.style.minHeight).toBe("")
      expect(collapseAddAnim?.cancelled).toBe(true)
    } finally {
      HTMLElement.prototype.animate = originalAnimate
    }
  })

  it("disables displacement motion and settles height immediately when prefers-reduced-motion is enabled", () => {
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
    const folderBtn = getByTestId(tid.serverRailFolder("folder-projects"))
    const collapsedHeight = Number.parseFloat(items.style.height)

    fireEvent.click(folderBtn)
    expect(items).not.toHaveAttribute("data-folder-motion")
    expect(Number.parseFloat(items.style.height)).toBeGreaterThan(collapsedHeight)

    fireEvent.click(folderBtn)
    expect(items).not.toHaveAttribute("data-folder-motion")
    expect(Number.parseFloat(items.style.height)).toBe(collapsedHeight)
    expect(items.style.minHeight).toBe("")
  })

  it("cancels displacement motion and settles held height immediately when a rail drag starts", () => {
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
    const collapsedHeight = Number.parseFloat(items.style.height)

    fireEvent.click(folderBtn)
    act(() => {
      vi.advanceTimersByTime(300)
    })

    fireEvent.click(folderBtn)
    expect(items).toHaveAttribute("data-folder-motion", "true")
    expect(Number.parseFloat(items.style.minHeight)).toBeGreaterThan(collapsedHeight)

    act(() => {
      dndCallbacks.onDragStart?.({ kind: "server", id: "srv-4" })
    })
    expect(items).not.toHaveAttribute("data-folder-motion")
    expect(Number.parseFloat(items.style.height)).toBe(collapsedHeight)
  })

  it("uses analytical add-slot displacement without getBoundingClientRect when viewport height is known", () => {
    vi.useFakeTimers()
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })

    const animateCalls: Array<{
      slot: string | null
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null
    }> = []
    const originalAnimate = HTMLElement.prototype.animate
    HTMLElement.prototype.animate = function mockAnimate(
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
    ) {
      animateCalls.push({ slot: this.getAttribute("data-slot"), keyframes })
      return { cancel: () => {} } as unknown as Animation
    }

    try {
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

      const viewportRoot = container.querySelector<HTMLElement>('[data-slot="community-server-rail-viewport"]')!
      const items = container.querySelector<HTMLElement>('[data-slot="community-server-rail-items"]')!
      const addSlot = container.querySelector<HTMLElement>('[data-slot="community-server-rail-add"]')!
      const folderBtn = getByTestId(tid.serverRailFolder("folder-projects"))

      Object.defineProperty(viewportRoot, "clientHeight", { configurable: true, value: 800 })
      Object.defineProperty(addSlot, "offsetHeight", { configurable: true, value: 96 })
      const rectSpy = vi.spyOn(addSlot, "getBoundingClientRect")
      const collapsedHeight = Number.parseFloat(items.style.height)

      fireEvent.click(folderBtn)
      const expandedHeight = Number.parseFloat(items.style.height)

      expect(rectSpy).not.toHaveBeenCalled()
      const expandAddAnim = animateCalls.find((call) => call.slot === "community-server-rail-add")
      expect(expandAddAnim?.keyframes).toEqual([
        { transform: `translate3d(0, ${collapsedHeight - expandedHeight}px, 0)` },
        { transform: "translate3d(0, 0px, 0)" },
      ])

      // Mid-flight rapid collapse while animation is active falls back to live getBoundingClientRect.
      rectSpy.mockReturnValue({
        top: 380,
        bottom: 476,
        left: 0,
        right: 56,
        width: 56,
        height: 96,
        x: 0,
        y: 380,
        toJSON: () => ({}),
      } as DOMRect)
      animateCalls.length = 0
      fireEvent.click(folderBtn)
      expect(rectSpy).toHaveBeenCalled()
      expect(animateCalls.some((call) => call.slot === "community-server-rail-add")).toBe(true)
    } finally {
      HTMLElement.prototype.animate = originalAnimate
    }
  })

  it("applies inset boundary classes on collapsed and expanded folder backdrops and keeps combine ring outward", () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })

    const { container, getByTestId, rerender } = render(
      createElement(ServerRail, {
        servers: SERVERS,
        folders: FOLDERS,
        topOrder: TOP_ORDER,
        activeServerId: "srv-1",
        view: "server",
        onHome: vi.fn(),
      }),
    )

    const backdrop = () =>
      container.querySelector<HTMLElement>('[data-slot="community-rail-folder-backdrop"]')!

    expect(backdrop()).toHaveClass(
      "bg-foreground/8",
      "ring-1",
      "ring-inset",
      "ring-foreground/10",
      "rounded-[18px]",
    )
    expect(backdrop()).not.toHaveClass("bg-accent/50")
    expect(backdrop()).not.toHaveClass("dark:bg-accent")

    rerender(
      createElement(ServerRail, {
        servers: SERVERS,
        folders: FOLDERS,
        topOrder: TOP_ORDER,
        activeServerId: "srv-2",
        view: "server",
        onHome: vi.fn(),
      }),
    )
    expect(backdrop()).toHaveClass("rounded-xl", "ring-1", "ring-inset", "ring-foreground/10")

    fireEvent.click(getByTestId(tid.serverRailFolder("folder-projects")))
    expect(backdrop()).toHaveClass(
      "inset-x-1",
      "inset-y-0",
      "rounded-[12px]",
      "bg-foreground/8",
      "ring-1",
      "ring-inset",
      "ring-foreground/10",
    )

    act(() => {
      dndCallbacks.onPreview?.({
        operation: "combine",
        source: { kind: "server", id: "srv-4" },
        target: { kind: "folder", id: "folder-projects" },
      })
    })
    expect(backdrop()).toHaveClass("ring-2", "ring-primary")
    expect(backdrop()).not.toHaveClass("ring-inset")
    expect(backdrop()).not.toHaveClass("ring-foreground/10")
  })
})
