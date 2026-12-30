import { createElement, useId, useLayoutEffect, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { TooltipProvider } from "@/components/ui/tooltip"
import technostalgiaBaseCssRaw from "@/components/brand/technostalgia.css?raw"
import technostalgiaCommunityCssRaw from "@/components/brand/technostalgia-community.css?raw"
import festiveLightsCssRaw from "@/components/brand/festive-lights.module.css?raw"
import type { Breakpoint } from "@/hooks/use-mobile"
import { THEME_PORTAL_HOST_ATTR } from "@/lib/theme/pack-contract"
import { THEME_PACK_ATTR } from "@/lib/theme/registry"
import { ThemePackProvider } from "@/lib/theme/theme-context"
import { createThemeScope } from "@/lib/theme/theme-scope"
import { DEFAULT_THEME_PACK_BODY_CLASS, getLoadedThemePackBodyClass } from "@/lib/theme/theme-styles"
import { CommunityPreviewNavigation } from "./community-preview-navigation"
import { CommunityShellLayout } from "./community-shell-layout"
import shellLayoutCssRaw from "./community-shell-layout.module.css?raw"
import shellLayoutStyles from "./community-shell-layout.module.css"
import { COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE } from "./shell-frame-geometry"

const layoutMocks = vi.hoisted(() => ({
  clampedGroupWidth: 640,
  clampedSidebarWidth: 280,
  defaultLayout: undefined as { sidebar: number; main: number } | undefined,
  onResizeCapture: null as ((size: { inPixels: number; asPercentage: number }) => void) | null,
  groupRenderCount: 0,
  pathname: "/c/channels/s-default/c1",
  theme: "light" as string | undefined,
  resolvedTheme: "light" as string | undefined,
  systemTheme: "light" as string | undefined,
}))

vi.mock("next/navigation", () => ({
  usePathname: () => layoutMocks.pathname,
}))

vi.mock("next-themes", () => ({
  useTheme: () => ({
    theme: layoutMocks.theme,
    resolvedTheme: layoutMocks.resolvedTheme,
    systemTheme: layoutMocks.systemTheme,
  }),
}))

vi.mock("react-resizable-panels", () => ({
  useDefaultLayout: () => ({
    defaultLayout: layoutMocks.defaultLayout,
    onLayoutChanged: vi.fn(),
  }),
}))

vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children, groupRef, id, "data-testid": testId }: Record<string, unknown>) => {
    const generatedId = useId()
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
        id: id ?? generatedId,
        "data-testid": testId ?? id,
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
  layoutMocks.pathname = "/c/channels/s-default/c1"
  layoutMocks.theme = "light"
  layoutMocks.resolvedTheme = "light"
  layoutMocks.systemTheme = "light"
  document.body.className = ""
  document.documentElement.removeAttribute(THEME_PACK_ATTR)
  document.documentElement.removeAttribute("data-community-shell-active")
  document.documentElement.removeAttribute("data-tn-mode")
  document.documentElement.classList.remove("dark", "light")
})

afterEach(() => {
  document.documentElement.removeAttribute(COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE)
  document.documentElement.removeAttribute(THEME_PACK_ATTR)
  document.documentElement.removeAttribute("data-community-shell-active")
  document.documentElement.removeAttribute("data-tn-mode")
  document.documentElement.classList.remove("dark", "light")
  document.body.className = ""
  document.querySelectorAll(`[${THEME_PORTAL_HOST_ATTR}]`).forEach((node) => node.remove())
  vi.restoreAllMocks()
})

describe("CommunityShellLayout desktop sidebar restore", () => {
  it("keeps concurrent preview group IDs distinct from each other and the production shell", () => {
    const shell = createElement(CommunityShellLayout, {
      breakpoint: "desktop", surface: "detail", rail: null, sidebar: null, main: "chat", userBar: null,
    })
    const view = render(createElement("div", null,
      shell,
      createElement(CommunityPreviewNavigation.Provider, { value: true },
        shell, createElement("div", { hidden: true }, shell)),
    ))
    const groups = view.container.querySelectorAll('[data-slot="resizable-panel-group"][data-testid="community-shell"]')
    expect(groups).toHaveLength(3)
    expect(groups[0]?.id).toBe("community-shell")
    expect(new Set(Array.from(groups, group => group.id)).size).toBe(3)
  })

  it("keeps the main destination and overlays usable without navigation until Home returns", () => {
    const layout = (focused: boolean) => createElement(CommunityShellLayout, {
      focused,
      breakpoint: "desktop",
      surface: "detail",
      rail: "server navigation",
      sidebar: "channel list",
      main: "chat",
      userBar: "user menu",
      overlays: createElement("button", null, "picker"),
    })
    const view = render(layout(false))
    const picker = view.getByRole("button", { name: "picker" })
    const initial = view.getByText("chat")
    view.rerender(layout(true))
    expect(view.getByText("chat")).toBe(initial)
    expect(view.getByText("chat").closest("#community-main-content")).not.toBeNull()
    expect(view.queryByText("server navigation")).toBeNull()
    expect(view.queryByText("channel list")).toBeNull()
    expect(view.queryByText("user menu")).toBeNull()
    const appSurface = view.container.querySelector<HTMLElement>('[data-slot="community-app-surface"]')!
    expect(appSurface.className).toContain("rounded-tl-none")
    expect(appSurface.className).toContain("border-l-0")
    expect(view.container.querySelector('[data-slot="resizable-panel-group"]')).not.toBeNull()
    expect(view.getByRole("button", { name: "picker" })).toBe(picker)
    view.rerender(layout(false))
    expect(view.getByText("chat")).toBe(initial)
    expect(view.getByText("server navigation")).toBeInTheDocument()
    expect(view.getByText("channel list")).toBeInTheDocument()
    expect(view.getByText("user menu")).toBeInTheDocument()
    expect(view.getByRole("button", { name: "picker" })).toBe(picker)
  })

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
      scopeId: "server:s-festive-lights",
      packId: "festive-lights",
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

  it("keeps CommunityShellLayout permanently scoped across default and themed server switches without mutating document.body or recreating the shell portal host", async () => {
    const festiveLightsScope = createThemeScope({
      scopeId: "server:s-festive-lights",
      packId: "festive-lights",
      mode: "dark",
    })

    const baseProps = {
      breakpoint: "desktop" as Breakpoint,
      surface: "detail" as const,
      rail: createElement("nav", null, createElement("div", { className: "flex flex-col gap-2" }, "rail")),
      sidebar: createElement("aside", { "data-alook": "channel-sidebar" }, "sidebar"),
      main: createElement("div", null, "main"),
      userBar: createElement("div", null, "userbar"),
    }

    const view = render(
      createElement(
        ThemePackProvider,
        null,
        createElement(
          TooltipProvider,
          null,
          createElement(CommunityShellLayout, { ...baseProps, serverThemeScope: null }),
        ),
      ),
    )

    expect(document.body.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(false)

    const shellRoot = view.container.querySelector<HTMLElement>('[data-slot="community-shell-root"]')!
    const framePaint = view.container.querySelector<HTMLElement>('[data-slot="community-frame-paint"]')!
    const rail = view.container.querySelector<HTMLElement>("[data-community-rail]")!
    const appSurface = view.container.querySelector<HTMLElement>('[data-slot="community-app-surface"]')!
    const userBarOverlay = view.container.querySelector<HTMLElement>('[data-slot="community-user-bar-overlay"]')!
    const initialShellPortalHost = document.body.querySelector<HTMLDivElement>(
      `[${THEME_PORTAL_HOST_ATTR}="shell"]`,
    )

    expect(initialShellPortalHost).not.toBeNull()
    expect(initialShellPortalHost?.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(true)
    expect(shellRoot.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(false)
    expect(framePaint.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(true)
    expect(rail.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(true)
    expect(userBarOverlay.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(true)
    expect(appSurface.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(true)

    const bodyClassMutations: string[] = []
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.attributeName === "class") {
          bodyClassMutations.push(document.body.className)
        }
      }
    })
    observer.observe(document.body, { attributes: true, attributeFilter: ["class"] })

    try {
      appSurface.style.setProperty("--sidebar", "#0b0907")
      appSurface.style.setProperty("--shell-edge-color", "rgba(246, 231, 200, 0.16)")

      await act(async () => {
        view.rerender(
          createElement(
            ThemePackProvider,
            null,
            createElement(
              TooltipProvider,
              null,
              createElement(CommunityShellLayout, { ...baseProps, serverThemeScope: festiveLightsScope }),
            ),
          ),
        )
      })

      await waitFor(() => {
        const festiveLightsClass = getLoadedThemePackBodyClass("festive-lights")
        expect(festiveLightsClass.length).toBeGreaterThan(0)
        expect(appSurface.classList.contains(festiveLightsClass)).toBe(true)
      })

      const festiveLightsClass = getLoadedThemePackBodyClass("festive-lights")
      expect(bodyClassMutations).toEqual([])
      expect(document.body.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(false)
      expect(document.body.classList.contains(festiveLightsClass)).toBe(false)
      expect(document.body.querySelector(`[${THEME_PORTAL_HOST_ATTR}="shell"]`)).toBe(initialShellPortalHost)
      expect(document.body.querySelector(`[${THEME_PORTAL_HOST_ATTR}="server:s-festive-lights"]`)).not.toBeNull()

      expect(rail.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(true)
      expect(rail.classList.contains(festiveLightsClass)).toBe(false)
      expect(userBarOverlay.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(true)
      expect(userBarOverlay.classList.contains(festiveLightsClass)).toBe(false)
      expect(appSurface.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(false)
      expect(appSurface.classList.contains(festiveLightsClass)).toBe(true)
      // Cross-polarity guard: Light shell never copies dark Festive Lights --sidebar into the UserBar underlay.
      expect(shellRoot.style.getPropertyValue("--shell-active-sidebar-bg")).toBe("")
      expect(shellRoot.style.getPropertyValue("--shell-active-sidebar-edge")).toBe("")

      // Same-polarity (Dark shell + Dark Festive Lights) syncs the active sidebar seam cleanly.
      const darkShellScope = createThemeScope({
        scopeId: "shell",
        packId: "technostalgia",
        mode: "dark",
      })
      await act(async () => {
        view.rerender(
          createElement(
            ThemePackProvider,
            null,
            createElement(
              TooltipProvider,
              null,
              createElement(CommunityShellLayout, {
                ...baseProps,
                shellThemeScope: darkShellScope,
                serverThemeScope: festiveLightsScope,
              }),
            ),
          ),
        )
      })
      expect(shellRoot.style.getPropertyValue("--shell-active-sidebar-bg")).toBe("#0b0907")
      expect(shellRoot.style.getPropertyValue("--shell-active-sidebar-edge")).toBe("rgba(246, 231, 200, 0.16)")

      await act(async () => {
        view.rerender(
          createElement(
            ThemePackProvider,
            null,
            createElement(
              TooltipProvider,
              null,
              createElement(CommunityShellLayout, { ...baseProps, serverThemeScope: null }),
            ),
          ),
        )
      })

      expect(bodyClassMutations).toEqual([])
      expect(document.body.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(false)
      expect(document.body.querySelector(`[${THEME_PORTAL_HOST_ATTR}="shell"]`)).toBe(initialShellPortalHost)
      expect(document.body.querySelector(`[${THEME_PORTAL_HOST_ATTR}="server:s-festive-lights"]`)).toBeNull()
      expect(appSurface.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(true)
      expect(appSurface.classList.contains(festiveLightsClass)).toBe(false)
      expect(shellRoot.style.getPropertyValue("--shell-active-sidebar-bg")).toBe("")
      expect(shellRoot.style.getPropertyValue("--shell-active-sidebar-edge")).toBe("")
    } finally {
      observer.disconnect()
    }

    // Leaving /c unmounts CommunityShellLayout and restores the root body theme class.
    await act(async () => {
      view.rerender(createElement(ThemePackProvider, null, createElement("div", null, "outside")))
    })
    expect(document.body.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(true)
    expect(document.body.querySelector(`[${THEME_PORTAL_HOST_ATTR}="shell"]`)).toBeNull()

    view.unmount()
  })

  it("keeps unified rail spacing (8px) and Technostalgia surface rules consistent across default and Festive Lights servers with zero cross-scope leakage", async () => {
    const festiveLightsScope = createThemeScope({
      scopeId: "server:s-festive-lights",
      packId: "festive-lights",
      mode: "dark",
    })
    document.documentElement.setAttribute("data-community-shell-active", "true")
    document.body.style.setProperty("--app-edge-fade-color", "rgb(12, 34, 56)")

    const renderShell = (serverThemeScope: ReturnType<typeof createThemeScope> | null) =>
      createElement(
        ThemePackProvider,
        null,
        createElement(
          TooltipProvider,
          null,
          createElement(CommunityShellLayout, {
            breakpoint: "desktop",
            surface: "detail",
            rail: createElement(
              "nav",
              { "data-testid": "rail-nav" },
              createElement(
                "div",
                { "data-testid": "rail-list", className: "flex flex-col gap-2", style: { gap: "8px" } },
                "servers",
              ),
            ),
            sidebar: createElement("aside", { "data-alook": "channel-sidebar" }, createElement("header", { "data-testid": "sidebar-header" }, "S")),
            main: createElement(
              "section",
              null,
              createElement(
                "header",
                { "data-testid": "main-header", style: { borderBottomColor: "rgb(1, 2, 3)" } },
                "General",
              ),
            ),
            userBar: createElement("div", null, "userbar"),
            serverThemeScope,
          }),
        ),
      )

    const view = render(renderShell(festiveLightsScope))

    await waitFor(() => {
      expect(getLoadedThemePackBodyClass("festive-lights").length).toBeGreaterThan(0)
    })

    const tnClass = DEFAULT_THEME_PACK_BODY_CLASS
    const festiveLightsClass = getLoadedThemePackBodyClass("festive-lights")

    const compileModuleCss = (raw: string, themeClass: string) =>
      raw
        .replace(/:global\(([^)]+)\)/g, "$1")
        .replace(/\.theme\b/g, `.${themeClass}`)

    const styleEl = document.createElement("style")
    styleEl.textContent = [
      technostalgiaBaseCssRaw,
      technostalgiaCommunityCssRaw,
      compileModuleCss(festiveLightsCssRaw, festiveLightsClass),
    ].join("\n")
    document.head.appendChild(styleEl)

    try {
      const railNav = view.getByTestId("rail-nav")
      const railList = view.getByTestId("rail-list")
      const appSurface = view.container.querySelector<HTMLElement>('[data-slot="community-app-surface"]')!
      const userBarOverlay = view.container.querySelector<HTMLElement>('[data-slot="community-user-bar-overlay"]')!
      const mainHeader = view.getByTestId("main-header")

      // Festive Lights server active: rail keeps unified 8px gap and Technostalgia nav isolation, while AppSurface stays isolated from Technostalgia rules.
      expect(getComputedStyle(railList).gap).toBe("8px")
      expect(getComputedStyle(railNav).position).toBe("relative")
      expect(getComputedStyle(railNav).isolation).toBe("isolate")
      expect(getComputedStyle(userBarOverlay).backgroundColor).toBe("rgba(0, 0, 0, 0)")
      expect(appSurface.matches(`.${tnClass}[data-slot="community-app-surface"]`)).toBe(false)
      expect(appSurface.matches(`.${festiveLightsClass}[data-slot="community-app-surface"]`)).toBe(true)
      expect(railList.closest(`.${festiveLightsClass}`)).toBeNull()
      expect(mainHeader.closest(`.${tnClass}`)).toBeNull()
      expect(getComputedStyle(mainHeader).borderBottomColor).toBe("rgb(1, 2, 3)")

      // Switch to default Technostalgia server: rail stays identical (8px gap) and AppSurface matches Technostalgia surface & header rules.
      await act(async () => {
        view.rerender(renderShell(null))
      })

      expect(getComputedStyle(railList).gap).toBe("8px")
      expect(getComputedStyle(railNav).position).toBe("relative")
      expect(getComputedStyle(railNav).isolation).toBe("isolate")
      expect(getComputedStyle(userBarOverlay).backgroundColor).toBe("rgba(0, 0, 0, 0)")
      expect(appSurface.matches(`.${tnClass}[data-slot="community-app-surface"]`)).toBe(true)
      expect(appSurface.matches(`.${festiveLightsClass}[data-slot="community-app-surface"]`)).toBe(false)
      expect(getComputedStyle(appSurface).borderWidth).toBe("0px")
      expect(getComputedStyle(mainHeader).borderBottomColor).toBe("rgba(0, 0, 0, 0)")
    } finally {
      document.body.style.removeProperty("--app-edge-fade-color")
      styleEl.remove()
      view.unmount()
    }
  })

  it("drives responsive rail and UserBar underlay clearance from CSS while breakpoint is unknown and syncs after hydration", () => {
    const renderFor = (breakpoint: Breakpoint, userBarClearancePx?: number) => (
      <CommunityShellLayout
        breakpoint={breakpoint}
        surface="list"
        rail={<div data-testid="rail-slot" />}
        sidebar={<div data-testid="sidebar-slot" />}
        main={<div data-testid="main-slot" />}
        userBarClearancePx={userBarClearancePx}
        userBar={<div data-testid="user-bar-slot" />}
      />
    )

    const view = render(renderFor("unknown"))
    const railHost = view.container.querySelector<HTMLElement>("[data-community-rail]")!
    const underlay = view.container.querySelector<HTMLElement>('[data-slot="community-user-bar-underlay"]')!

    expect(railHost).toHaveClass(shellLayoutStyles.railHost)
    expect(railHost.style.getPropertyValue("--community-rail-bottom-inset")).toBe("")
    expect(underlay.style.height).toBe("")
    expect(shellLayoutCssRaw).toMatch(/\.railHost\s*\{[^}]*--community-rail-bottom-inset:\s*68px;/)
    expect(shellLayoutCssRaw).toMatch(/@media\s*\(min-width:\s*640px\)\s*\{[\s\S]*?\.railHost\s*\{[^}]*--community-rail-bottom-inset:\s*60px;/)

    view.rerender(renderFor("desktop", 60))
    expect(railHost.style.getPropertyValue("--community-rail-bottom-inset")).toBe("")
    expect(underlay.style.height).toBe("60px")

    view.rerender(renderFor("mobile", 68))
    expect(railHost.style.getPropertyValue("--community-rail-bottom-inset")).toBe("")
    expect(underlay.style.height).toBe("68px")

    view.rerender(renderFor("desktop", 44))
    expect(railHost.style.getPropertyValue("--community-rail-bottom-inset")).toBe("44px")
    expect(underlay.style.height).toBe("44px")
  })
})
