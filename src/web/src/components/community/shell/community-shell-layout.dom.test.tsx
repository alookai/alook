import { createElement, useLayoutEffect, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { Breakpoint } from "@/hooks/use-mobile"
import { createThemeScope } from "@/lib/theme/theme-scope"
import { CommunityShellLayout } from "./community-shell-layout"
import { COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE } from "./shell-frame-geometry"

const layoutMocks = vi.hoisted(() => ({
  clampedGroupWidth: 640,
  clampedSidebarWidth: 280,
  defaultLayout: undefined as { sidebar: number; main: number } | undefined,
  onResizeCapture: null as ((size: { inPixels: number; asPercentage: number }) => void) | null,
  groupRenderCount: 0,
}))

vi.mock("react-resizable-panels", () => ({
  useDefaultLayout: () => ({
    defaultLayout: layoutMocks.defaultLayout,
    onLayoutChanged: vi.fn(),
  }),
}))

vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children, groupRef }: Record<string, unknown>) => {
    layoutMocks.groupRenderCount += 1
    useLayoutEffect(() => {
      const ref = groupRef as { current: unknown } | undefined
      if (!ref) return
      let layout = { sidebar: 43.75, main: 56.25 }
      ref.current = {
        getLayout: () => layout,
        setLayout: (next: Record<string, number>) => {
          const track = Math.max(1, layoutMocks.clampedGroupWidth - 1)
          const maxPct = (layoutMocks.clampedSidebarWidth / track) * 100
          const clamped = Math.min(next.sidebar ?? maxPct, maxPct)
          layout = { sidebar: clamped, main: 100 - clamped }
          return layout
        },
      }
      return () => { ref.current = null }
    }, [groupRef])
    return createElement(
      "div",
      {
        "data-slot": "resizable-panel-group",
        ref: (el: HTMLDivElement | null) => {
          if (el) {
            el.getBoundingClientRect = () => ({
              width: layoutMocks.clampedGroupWidth,
              height: 800,
              top: 0,
              left: 0,
              right: layoutMocks.clampedGroupWidth,
              bottom: 800,
              x: 0,
              y: 0,
              toJSON: () => ({}),
            })
          }
        },
      },
      children as ReactNode,
    )
  },
  ResizablePanel: ({ children, id, panelRef, elementRef, onResize }: Record<string, unknown>) => {
    useLayoutEffect(() => {
      if (id !== "sidebar") return
      layoutMocks.onResizeCapture = (onResize as ((size: { inPixels: number; asPercentage: number }) => void) | undefined) ?? null
      const ref = panelRef as { current: unknown } | undefined
      if (!ref) return
      ref.current = {
        getSize: () => ({
          inPixels: layoutMocks.clampedSidebarWidth,
          asPercentage: (layoutMocks.clampedSidebarWidth / Math.max(1, layoutMocks.clampedGroupWidth - 1)) * 100,
        }),
        resize: vi.fn(),
      }
      return () => {
        ref.current = null
        layoutMocks.onResizeCapture = null
      }
    }, [id, panelRef, onResize])
    return createElement(
      "div",
      {
        "data-slot": "resizable-panel",
        "data-testid": String(id ?? ""),
        ref: (el: HTMLDivElement | null) => {
          const eRef = elementRef as { current: HTMLDivElement | null } | undefined
          if (eRef) eRef.current = el
          if (el && id === "sidebar") {
            el.getBoundingClientRect = () => ({
              width: layoutMocks.clampedSidebarWidth,
              height: 800,
              top: 0,
              left: 0,
              right: layoutMocks.clampedSidebarWidth,
              bottom: 800,
              x: 0,
              y: 0,
              toJSON: () => ({}),
            })
          }
        },
      },
      children as ReactNode,
    )
  },
  ResizableHandle: ({ elementRef }: Record<string, unknown>) =>
    createElement("div", {
      "data-slot": "resizable-handle",
      ref: (el: HTMLDivElement | null) => {
        const eRef = elementRef as { current: HTMLDivElement | null } | undefined
        if (eRef) eRef.current = el
      },
    }),
}))

beforeEach(() => {
  layoutMocks.clampedGroupWidth = 1200
  layoutMocks.clampedSidebarWidth = 360
  layoutMocks.defaultLayout = { sidebar: 30, main: 70 }
  layoutMocks.groupRenderCount = 0
  layoutMocks.onResizeCapture = null
})

afterEach(() => {
  document.documentElement.removeAttribute(COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE)
  vi.restoreAllMocks()
})

describe("CommunityShellLayout desktop sidebar restore", () => {
  it("terminates mobile-to-desktop restore within five animation frames and releases prepaint lock when clamped", async () => {
    const rafQueue: Array<FrameRequestCallback> = []
    let rafScheduleCount = 0
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => {
      rafScheduleCount += 1
      rafQueue.push(cb)
      return rafScheduleCount
    })
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})

    const makeProps = (breakpoint: Breakpoint) => ({
      breakpoint,
      surface: "detail" as const,
      rail: createElement("div", null, "rail"),
      sidebar: createElement("div", null, "sidebar"),
      main: createElement("div", null, "main"),
      userBar: createElement("div", null, "userbar"),
    })

    const view = render(createElement(CommunityShellLayout, makeProps("desktop")))
    await act(async () => {
      layoutMocks.onResizeCapture?.({ inPixels: 360, asPercentage: 30 })
    })

    await act(async () => {
      view.rerender(createElement(CommunityShellLayout, makeProps("mobile")))
    })

    layoutMocks.clampedGroupWidth = 640
    layoutMocks.clampedSidebarWidth = 280
    rafQueue.length = 0
    rafScheduleCount = 0

    await act(async () => {
      view.rerender(createElement(CommunityShellLayout, makeProps("desktop")))
      await Promise.resolve()
    })

    let executedFrames = 0
    for (let i = 0; i < 25; i += 1) {
      const next = rafQueue.shift()
      if (!next) break
      executedFrames += 1
      await act(async () => {
        next(i * 16)
      })
    }

    expect(executedFrames).toBeLessThanOrEqual(5)
    expect(rafQueue.length).toBe(0)
    expect(document.documentElement.hasAttribute(COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE)).toBe(false)

    view.unmount()
  })

  it("locks desktop sidebar pixel width at rest and unlocks only while dragging the resize handle", async () => {
    const view = render(createElement(CommunityShellLayout, {
      breakpoint: "desktop",
      surface: "detail",
      rail: createElement("div", null, "rail"),
      sidebar: createElement("div", null, "sidebar"),
      main: createElement("div", null, "main"),
      userBar: createElement("div", null, "userbar"),
    }))

    const shellBody = view.container.querySelector<HTMLElement>('[data-slot="community-shell-body"]')!
    const handle = view.container.querySelector<HTMLElement>('[data-slot="resizable-handle"]')!
    const userBar = view.container.querySelector<HTMLElement>('[data-slot="community-user-bar-overlay"]')!

    expect(shellBody.getAttribute("data-community-sidebar-locked")).toBe("true")
    expect(shellBody.hasAttribute("data-community-sidebar-resizing")).toBe(false)
    expect(shellBody.style.getPropertyValue("--community-desktop-sidebar-width")).toBe("359.7px")

    await act(async () => {
      fireEvent.pointerDown(handle)
    })
    expect(shellBody.getAttribute("data-community-sidebar-resizing")).toBe("true")

    layoutMocks.clampedSidebarWidth = 260
    await act(async () => {
      layoutMocks.onResizeCapture?.({ inPixels: 260, asPercentage: 22 })
    })
    // Mid-drag avoids churning the inherited shellBody CSS variable while keeping UserBar 1:1
    expect(shellBody.style.getPropertyValue("--community-desktop-sidebar-width")).toBe("359.7px")
    expect(userBar.style.getPropertyValue("--community-desktop-user-bar-width")).toBe("318px")

    await act(async () => {
      window.dispatchEvent(new Event("pointerup"))
    })
    expect(shellBody.hasAttribute("data-community-sidebar-resizing")).toBe(false)
    expect(shellBody.getAttribute("data-community-sidebar-locked")).toBe("true")
    expect(shellBody.style.getPropertyValue("--community-desktop-sidebar-width")).toBe("260px")
    expect(userBar.style.getPropertyValue("--community-desktop-user-bar-width")).toBe("318px")

    // Subsequent re-renders keep the committed dragged UserBar width instead of reverting to page-load layout
    await act(async () => {
      view.rerender(createElement(CommunityShellLayout, {
        breakpoint: "desktop",
        surface: "detail",
        rail: createElement("div", null, "rail"),
        sidebar: createElement("div", null, "sidebar-next"),
        main: createElement("div", null, "main-next"),
        userBar: createElement("div", null, "userbar-unread"),
      }))
    })
    expect(userBar.style.getPropertyValue("--community-desktop-user-bar-width")).toBe("318px")

    // Off-center pointerdown within the react-resizable-panels hit margin (±4px) also unlocks resize
    handle.getBoundingClientRect = () => ({
      left: 260,
      right: 261,
      top: 0,
      bottom: 800,
      width: 1,
      height: 800,
      x: 260,
      y: 0,
      toJSON: () => ({}),
    })
    await act(async () => {
      fireEvent.pointerDown(shellBody, { clientX: 264, clientY: 300, pointerType: "mouse" })
    })
    expect(shellBody.getAttribute("data-community-sidebar-resizing")).toBe("true")
    await act(async () => {
      window.dispatchEvent(new Event("pointerup"))
    })
    expect(shellBody.hasAttribute("data-community-sidebar-resizing")).toBe(false)

    // Portaled overlays (e.g. Inbox cards) outside shellBody that overlap the handle X must not unlock resize
    const externalOverlay = document.createElement("div")
    document.body.appendChild(externalOverlay)
    try {
      await act(async () => {
        fireEvent.pointerDown(externalOverlay, { clientX: 261, clientY: 300, pointerType: "mouse" })
      })
      expect(shellBody.hasAttribute("data-community-sidebar-resizing")).toBe(false)
    } finally {
      externalOverlay.remove()
    }

    view.unmount()
  })

  it("does not trigger extra render passes when desktop motionKey changes", () => {
    const baseProps = {
      breakpoint: "desktop" as Breakpoint,
      surface: "detail" as const,
      rail: createElement("div", null, "rail"),
      sidebar: createElement("div", null, "sidebar"),
      main: createElement("div", null, "main"),
      userBar: createElement("div", null, "userbar"),
    }

    const view = render(createElement(CommunityShellLayout, { ...baseProps, motionKey: "/c/channels/s1/c1" }))
    const initialCount = layoutMocks.groupRenderCount

    view.rerender(createElement(CommunityShellLayout, { ...baseProps, motionKey: "/c/channels/s1/c2" }))
    expect(layoutMocks.groupRenderCount).toBe(initialCount + 1)

    view.rerender(createElement(CommunityShellLayout, { ...baseProps, motionKey: "/c/channels/s1/c3" }))
    expect(layoutMocks.groupRenderCount).toBe(initialCount + 2)

    view.unmount()
  })

  it("keeps sidebar backdrop strictly non-interactive behind channel content and mounts footer controls below the list", async () => {
    const serverThemeScope = createThemeScope({
      scopeId: "server:s-shipmas",
      packId: "shipmas",
      mode: "dark",
    })

    const view = render(
      createElement(
        TooltipProvider,
        null,
        createElement(CommunityShellLayout, {
          breakpoint: "desktop",
          surface: "detail",
          rail: createElement("div", null, "rail"),
          sidebar: createElement("aside", { "data-alook": "channel-sidebar" }, "channel list"),
          main: createElement("div", null, "main"),
          userBar: createElement("div", null, "userbar"),
          serverThemeScope,
        }),
      ),
    )

    await waitFor(() => {
      expect(view.container.querySelector('[data-slot="community-sidebar-backdrop"]')).not.toBeNull()
      expect(view.container.querySelector('[data-slot="community-sidebar-decoration-footer"]')).not.toBeNull()
    })

    const backdrop = view.container.querySelector<HTMLElement>('[data-slot="community-sidebar-backdrop"]')!
    const panelContent = view.container.querySelector<HTMLElement>('[data-slot="community-sidebar-panel-content"]')!
    const footer = view.container.querySelector<HTMLElement>('[data-slot="community-sidebar-decoration-footer"]')!

    expect(backdrop.className).toContain("pointer-events-none")
    expect(backdrop.className).toContain("z-0")
    expect(backdrop.querySelectorAll('.pointer-events-auto, button, [role="button"]')).toHaveLength(0)

    expect(panelContent.className).toContain("relative")
    expect(panelContent.className).toContain("z-1")

    expect(footer.className).toContain("shrink-0")
    expect(footer.previousElementSibling).toBe(panelContent)
    expect(footer.querySelector('button[aria-label="Winter snow"]')).not.toBeNull()
    expect(footer.querySelector('button[aria-label="Fairy lights"]')).not.toBeNull()

    view.unmount()
  })
})
