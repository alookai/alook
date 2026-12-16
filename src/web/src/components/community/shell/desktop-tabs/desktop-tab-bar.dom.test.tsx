import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { createStaticDesktopChromeAdapter } from "@/lib/desktop-chrome/tauri-chrome-adapter"
import { THEME_PORTAL_HOST_ATTR } from "@/lib/theme/pack-contract"
import { createThemeScope, ThemeScopeProvider } from "@/lib/theme/theme-scope"
import { TooltipProvider } from "@/components/ui/tooltip"
import { DesktopTabBar } from "./desktop-tab-bar"
import type { DesktopTabViewItem } from "./desktop-tab-item"

const SAMPLE_TABS: readonly DesktopTabViewItem[] = [
  {
    id: "t1",
    routeKey: "/c/channels/s1/c1",
    kind: "channel",
    title: "general",
    subtitle: "Alook",
    pinned: true,
    active: false,
    badge: { unread: true, mentionCount: 0 },
  },
  {
    id: "t2",
    routeKey: "/c/me/threads/wt1",
    kind: "work",
    title: "Desktop Chrome Polish",
    pinned: false,
    active: true,
    badge: { unread: false, mentionCount: 0, workStatus: "running" },
  },
  {
    id: "t3",
    routeKey: "/c/me/threads/wt2",
    kind: "work",
    title: "Needs approval",
    pinned: false,
    active: false,
    badge: { unread: true, mentionCount: 0, workStatus: "waiting_input" },
  },
  {
    id: "t4",
    routeKey: "/c/me/dm1",
    kind: "dm",
    title: "Alex",
    pinned: false,
    active: false,
    dmKind: "dm",
    avatarName: "Alex",
    avatarSeed: "user-alex-1",
    badge: { unread: true, mentionCount: 3 },
  },
  {
    id: "t5",
    routeKey: "/c/me/group1",
    kind: "dm",
    title: "Design Crew",
    pinned: false,
    active: false,
    dmKind: "group_dm",
    badge: { unread: false, mentionCount: 0 },
  },
]

describe("DesktopTabBar", () => {
  it("hides the close button when only 1 tab is open and never places drag-region on interactive controls", () => {
    const adapter = createStaticDesktopChromeAdapter({
      chromeMode: "integrated-left-controls",
      insets: { left: 80, right: 0, height: 38 },
      isFullscreen: false,
      isMaximized: false,
      isWindowFocused: true,
      supportsSnapHover: false,
      maximizeButtonState: "idle",
    })
    const onNewTab = vi.fn()
    const view = render(
      <DesktopTabBar
        chrome={adapter.getSnapshot()}
        tabs={[SAMPLE_TABS[1]!]}
        canReopenClosed={false}
        canOpenNewTab={true}
        windowActions={adapter.windowActions}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onNewTab={onNewTab}
        onTogglePin={vi.fn()}
        onCloseOtherTabs={vi.fn()}
        onCloseTabsToRight={vi.fn()}
        onReopenClosedTab={vi.fn()}
        inlinePreview
      />,
    )

    expect(view.queryByTestId("desktop-tab-close-t2")).toBeNull()
    expect(view.getByTestId("desktop-tab-bar")).toHaveAttribute("data-chrome-mode", "integrated-left-controls")
    expect(view.getByTestId("desktop-tab-bar")).toHaveAttribute("data-has-left-inset", "true")
    expect(view.container.querySelector('[data-slot="desktop-tab-bar-drag-region"]')).toHaveAttribute("data-tauri-drag-region", "")
    expect(view.getByTestId("desktop-tab-new")).not.toHaveAttribute("data-tauri-drag-region")
    expect(view.container.querySelector('[data-slot="desktop-tab-trigger"]')).not.toHaveAttribute("data-tauri-drag-region")

    fireEvent.click(view.getByTestId("desktop-tab-new"))
    expect(onNewTab).toHaveBeenCalledTimes(1)
  })

  it("renders Windows integrated controls, badges, and supports select + close + middle-click close", () => {
    const adapter = createStaticDesktopChromeAdapter({
      chromeMode: "integrated-right-controls",
      insets: { left: 0, right: 138, height: 38 },
      isFullscreen: false,
      isMaximized: true,
      isWindowFocused: true,
      supportsSnapHover: true,
      maximizeButtonState: "idle",
    })
    const onSelectTab = vi.fn()
    const onCloseTab = vi.fn()

    const view = render(
      <DesktopTabBar
        chrome={adapter.getSnapshot()}
        tabs={SAMPLE_TABS}
        canReopenClosed={true}
        canOpenNewTab={true}
        windowActions={adapter.windowActions}
        onSelectTab={onSelectTab}
        onCloseTab={onCloseTab}
        onNewTab={vi.fn()}
        onTogglePin={vi.fn()}
        onCloseOtherTabs={vi.fn()}
        onCloseTabsToRight={vi.fn()}
        onReopenClosedTab={vi.fn()}
        inlinePreview
      />,
    )

    expect(view.getByTestId("desktop-window-minimize")).toBeInTheDocument()
    expect(view.getByTestId("desktop-window-maximize")).toBeInTheDocument()
    expect(view.getByTestId("desktop-window-close")).toBeInTheDocument()
    expect(view.queryByTestId("desktop-tab-close-t1")).toBeNull() // pinned tab has no inline X
    expect(view.getByTestId("desktop-tab-pin-t1")).toBeInTheDocument() // pinned tab shows compact Pin indicator
    expect(view.getByText("general")).toBeInTheDocument() // pinned tab keeps short title visible
    expect(view.getByTestId("desktop-tab-close-t2")).toBeInTheDocument()
    expect(view.getByText("Running")).toBeInTheDocument()
    expect(view.getByText("Needs input")).toBeInTheDocument()
    expect(view.getByText("3")).toBeInTheDocument()

    // 1:1 DM renders the canonical 16x16 mini avatar; group DM renders Users icon instead.
    const dmTab = view.getByTestId("desktop-tab-t4")
    const dmAvatar = dmTab.querySelector('[data-slot="desktop-tab-dm-avatar"]')
    expect(dmAvatar).not.toBeNull()
    expect(dmAvatar?.querySelector('[data-slot="avatar"]')).toHaveStyle({ width: "16px", height: "16px" })

    const groupDmTab = view.getByTestId("desktop-tab-t5")
    expect(groupDmTab.querySelector('[data-slot="desktop-tab-dm-avatar"]')).toBeNull()

    fireEvent.click(view.getByRole("button", { name: /Alex/ }))
    expect(onSelectTab).toHaveBeenCalledWith("t4")

    fireEvent.click(view.getByTestId("desktop-tab-close-t4"))
    expect(onCloseTab).toHaveBeenCalledWith("t4")

    fireEvent(
      view.getByRole("button", { name: /Needs approval/ }),
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
    )
    expect(onCloseTab).toHaveBeenCalledWith("t3")
  })

  it("renders Linux native-frame-strip without drag-region or custom window buttons", () => {
    const adapter = createStaticDesktopChromeAdapter({
      chromeMode: "native-frame-strip",
      insets: { left: 0, right: 0, height: 34 },
      isFullscreen: false,
      isMaximized: false,
      isWindowFocused: true,
      supportsSnapHover: false,
      maximizeButtonState: "idle",
    })
    const view = render(
      <DesktopTabBar
        chrome={adapter.getSnapshot()}
        tabs={SAMPLE_TABS}
        canReopenClosed={false}
        canOpenNewTab={true}
        windowActions={adapter.windowActions}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onNewTab={vi.fn()}
        onTogglePin={vi.fn()}
        onCloseOtherTabs={vi.fn()}
        onCloseTabsToRight={vi.fn()}
        onReopenClosedTab={vi.fn()}
        inlinePreview
      />,
    )

    expect(view.queryByTestId("desktop-window-close")).toBeNull()
    expect(view.getByTestId("desktop-tab-bar")).toHaveAttribute("data-has-left-inset", "false")
    expect(view.container.querySelector("[data-tauri-drag-region]")).toBeNull()
  })

  it("falls back to initials inside the 16x16 mini avatar when a 1:1 DM has no photo URL or seed", () => {
    const adapter = createStaticDesktopChromeAdapter({
      chromeMode: "integrated-left-controls",
      insets: { left: 80, right: 0, height: 38 },
      isFullscreen: false,
      isMaximized: false,
      isWindowFocused: true,
      supportsSnapHover: false,
      maximizeButtonState: "idle",
    })
    const view = render(
      <DesktopTabBar
        chrome={adapter.getSnapshot()}
        tabs={[
          {
            id: "dm-initials",
            routeKey: "/c/me/dm-plain",
            kind: "dm",
            title: "Jordan",
            pinned: false,
            active: true,
            dmKind: "dm",
            avatarUrl: null,
            avatarName: "Jordan",
            badge: { unread: false, mentionCount: 0 },
          },
        ]}
        canReopenClosed={false}
        canOpenNewTab={true}
        windowActions={adapter.windowActions}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onNewTab={vi.fn()}
        onTogglePin={vi.fn()}
        onCloseOtherTabs={vi.fn()}
        onCloseTabsToRight={vi.fn()}
        onReopenClosedTab={vi.fn()}
        inlinePreview
      />,
    )

    const avatarSlot = view.getByTestId("desktop-tab-dm-initials").querySelector('[data-slot="desktop-tab-dm-avatar"]')
    expect(avatarSlot).not.toBeNull()
    expect(avatarSlot?.querySelector('[data-avatar-kind="fallback"]')).not.toBeNull()
    expect(avatarSlot?.textContent).toBe("J")
  })

  it("portals tab ContextMenu and IconButton Tooltip inside the active shell ThemeScopeProvider host", () => {
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: query.includes("hover: hover"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }) as unknown as MediaQueryList)

    const shellScope = createThemeScope({
      scopeId: "shell",
      packId: "technostalgia",
      mode: "dark",
    })
    const adapter = createStaticDesktopChromeAdapter({
      chromeMode: "integrated-left-controls",
      insets: { left: 78, right: 0, height: 38 },
      isFullscreen: false,
      isMaximized: false,
      isWindowFocused: true,
      supportsSnapHover: false,
      maximizeButtonState: "idle",
    })

    const view = render(
      <TooltipProvider>
        <ThemeScopeProvider scope={shellScope} mountPortalHost>
          <DesktopTabBar
            chrome={adapter.getSnapshot()}
            tabs={SAMPLE_TABS}
            canReopenClosed={true}
            canOpenNewTab={true}
            windowActions={adapter.windowActions}
            onSelectTab={vi.fn()}
            onCloseTab={vi.fn()}
            onNewTab={vi.fn()}
            onTogglePin={vi.fn()}
            onCloseOtherTabs={vi.fn()}
            onCloseTabsToRight={vi.fn()}
            onReopenClosedTab={vi.fn()}
            inlinePreview
          />
        </ThemeScopeProvider>
      </TooltipProvider>,
    )

    try {
      const shellPortalHost = document.body.querySelector<HTMLDivElement>(
        `[${THEME_PORTAL_HOST_ATTR}="shell"]`,
      )
      expect(shellPortalHost).not.toBeNull()
      expect(shellPortalHost).toHaveClass("alook-tn")
      expect(shellPortalHost).toHaveAttribute("data-tn-mode", "dark")

      fireEvent.contextMenu(view.getByTestId("desktop-tab-t2"))
      const pinItem = screen.getByText("Pin tab")
      expect(shellPortalHost?.contains(pinItem)).toBe(true)

      fireEvent.keyDown(pinItem, { key: "Escape" })
      fireEvent.focus(view.getByTestId("desktop-tab-new"))
      const tooltip = screen.getByText("New tab")
      expect(shellPortalHost?.contains(tooltip)).toBe(true)
    } finally {
      view.unmount()
      matchMediaSpy.mockRestore()
    }
  })
})
