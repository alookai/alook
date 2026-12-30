import { createRef } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, createMatchMediaMock, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { createStaticDesktopChromeAdapter } from "@/lib/desktop-chrome/tauri-chrome-adapter"
import { THEME_PORTAL_HOST_ATTR } from "@/lib/theme/pack-contract"
import { createThemeScope, ThemeScopeProvider } from "@/lib/theme/theme-scope"
import { TooltipProvider } from "@/components/ui/tooltip"
import { cancelAnalyticsTimer, peekAnalyticsTimerToken } from "@/lib/analytics-foundation"
import { DesktopTabsHost } from "./desktop-tabs-host"
import { DesktopTabBar } from "./desktop-tab-bar"
import type { DesktopTabViewItem } from "./desktop-tab-item"

const host = vi.hoisted(() => ({
  chrome: vi.fn(), tabs: vi.fn(),
  channels: new Map<string, Record<string, unknown>>(),
  dms: [] as Array<Record<string, unknown>>,
}))
vi.mock("@/hooks/use-desktop-window-chrome", () => ({ useDesktopWindowChrome: host.chrome }))
vi.mock("@/hooks/community/use-desktop-tabs", () => ({ useDesktopTabs: host.tabs }))
vi.mock("@/lib/community-db/projections", () => ({
  useChannelsByIds: (ids: readonly string[], enabled = true) => {
    if (!enabled || ids.length === 0) return new Map()
    return new Map(ids.flatMap((id) => {
      const row = host.channels.get(id)
      return row ? [[id, row]] : []
    }))
  },
  useServersByIds: () => new Map(),
  useDmProjection: () => host.dms,
  useAttentionScopesByIds: () => new Map(),
}))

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
    routeKey: "/c/channels/s1/p1",
    kind: "post",
    title: "Desktop Chrome Polish",
    pinned: false,
    active: true,
    badge: { unread: false, mentionCount: 0 },
  },
  {
    id: "t3",
    routeKey: "/c/channels/s1/th1",
    kind: "thread",
    title: "Needs approval",
    pinned: false,
    active: false,
    badge: { unread: true, mentionCount: 0 },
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

function createTabBarAdapter(chromeMode: "native-frame-strip" | "integrated-left-controls" | "integrated-right-controls", overrides: Partial<Parameters<typeof createStaticDesktopChromeAdapter>[0]> = {}) {
  return createStaticDesktopChromeAdapter({
    chromeMode,
    insets: chromeMode === "integrated-left-controls" ? { left: 80, right: 0, height: 38 }
      : chromeMode === "integrated-right-controls" ? { left: 0, right: 138, height: 38 }
      : { left: 0, right: 0, height: 36 },
    isFullscreen: false, isMaximized: false, isWindowFocused: true, supportsSnapHover: false, maximizeButtonState: "idle",
    ...overrides,
  })
}

function tabBarDefaults(chromeMode: "native-frame-strip" | "integrated-left-controls" | "integrated-right-controls", overrides: Partial<Parameters<typeof createStaticDesktopChromeAdapter>[0]> = {}) {
  const adapter = createTabBarAdapter(chromeMode, overrides)
  return {
    adapter,
    props: {
      chrome: adapter.getSnapshot(),
      windowActions: adapter.windowActions,
      canReopenClosed: false,
      canOpenNewTab: true,
      onSelectHome: vi.fn(),
      onSelectTab: vi.fn(),
      onCloseTab: vi.fn(),
      onNewTab: vi.fn(),
      onTogglePin: vi.fn(),
      onCloseOtherTabs: vi.fn(),
      onCloseTabsToRight: vi.fn(),
      onReopenClosedTab: vi.fn(),
    },
  }
}

describe("DesktopTabBar", () => {
  it.each([
    { routeKey: "/c/me/friends", ephemeral: false, pinned: false, label: "Pin tab" },
    { routeKey: "/c/me/friends", ephemeral: false, pinned: true, label: "Unpin tab" },
    { routeKey: "/c/me/bots", ephemeral: true, pinned: false, label: "Pin tab" },
  ])("renders local pin menu for $routeKey ephemeral=$ephemeral pinned=$pinned", ({ routeKey, ephemeral, pinned, label }) => {
    const adapter = createTabBarAdapter("native-frame-strip")
    host.chrome.mockReturnValue({ chrome: adapter.getSnapshot(), adapter })
    const togglePin = vi.fn()
    host.tabs.mockReturnValue({
      state: { activeTabId: "restored", closedStack: [], tabs: [{ id: "restored", kind: "home", routeKey, pinned, ephemeral }] },
      canOpenNewTab: true, togglePin,
    })
    const scope = createThemeScope({ scopeId: "shell", packId: "technostalgia", mode: "dark" })
    render(<TooltipProvider><ThemeScopeProvider scope={scope} mountPortalHost>
      <DesktopTabsHost accountId="viewer" frameHref={routeKey} frameTabId="restored" onNavigate={vi.fn()} onBridgeChange={vi.fn()} />
    </ThemeScopeProvider></TooltipProvider>)
    fireEvent.contextMenu(screen.getByTestId("desktop-tab-restored"))
    expect(screen.queryByText("Pin sync unavailable")).toBeNull()
    fireEvent.click(screen.getByText(label))
    expect(togglePin).toHaveBeenCalledTimes(ephemeral ? 0 : 1)
  })

  it("displays Bot name + topic on Desktop tab for DM sidechats and keeps group DM thread titles separate", () => {
    const adapter = createTabBarAdapter("native-frame-strip")
    host.chrome.mockReturnValue({ chrome: adapter.getSnapshot(), adapter })
    const th = (id: string, parentChannelId: string, name: string): Record<string, unknown> => (
      { id, type: "thread", serverId: null, parentChannelId, name }
    )
    host.channels = new Map<string, Record<string, unknown>>([
      ["dm-bot", { id: "dm-bot", type: "dm", serverId: null, name: null }],
      ["dm-cold", { id: "dm-cold", type: "dm", serverId: null, name: null }],
      ["th-dm", th("th-dm", "dm-bot", "OAuth fix")],
      ["th-cold", th("th-cold", "dm-cold", "Cold topic")],
      ["th-gdm", th("th-gdm", "gdm-1", "Group topic")],
    ])
    host.dms = [{ id: "dm-bot", userId: "bot-alli", kind: "dm", name: "Alli", avatar: "A", avatarVersion: 1 }]
    const tabs = [["t-dm", "th-dm"], ["t-cold", "th-cold"], ["t-gdm", "th-gdm"]].map(([id, c]) => (
      { id, kind: "dm", routeKey: `/c/me/${c}`, pinned: false, ephemeral: false }
    ))
    host.tabs.mockReturnValue({ state: { activeTabId: "t-dm", closedStack: [], tabs }, canOpenNewTab: true, togglePin: vi.fn() })
    const scope = createThemeScope({ scopeId: "shell", packId: "technostalgia", mode: "dark" })
    render(<TooltipProvider><ThemeScopeProvider scope={scope} mountPortalHost>
      <DesktopTabsHost accountId="viewer" frameHref="/c/me/th-dm" frameTabId="t-dm" onNavigate={vi.fn()} onBridgeChange={vi.fn()} />
    </ThemeScopeProvider></TooltipProvider>)
    expect(screen.getByTestId("desktop-tab-t-dm")).toHaveTextContent("Alli · OAuth fix")
    expect(screen.getByTestId("desktop-tab-t-cold")).toHaveTextContent("Cold topic")
    expect(screen.getByTestId("desktop-tab-t-cold").textContent).not.toContain("Cold topic · Cold topic")
    expect(screen.getByTestId("desktop-tab-t-gdm")).toHaveTextContent("Group topic")
    host.channels = new Map(); host.dms = []
  })

  it.each([
    { platform: "macos", modifier: "⌘", mode: "light" },
    { platform: "windows", modifier: "Ctrl+", mode: "dark" },
  ] as const)("shows only position and distinct last shortcut on $platform in $mode", async ({ platform, modifier, mode }) => {
    const scope = createThemeScope({ scopeId: "shell", packId: "technostalgia", mode })
    const { props } = tabBarDefaults("native-frame-strip")
    const target = { ...SAMPLE_TABS[0]!, pinned: false, badge: { unread: false, mentionCount: 0 } }
    const others = Array.from({ length: 8 }, (_, index) => ({
      ...target, id: "other-" + index, title: "Other " + index,
    }))
    const bar = (tabs: DesktopTabViewItem[]) => (
      <TooltipProvider delay={0}>
        <ThemeScopeProvider scope={scope} mountPortalHost>
          <DesktopTabBar {...props} tabs={tabs} platform={platform} inlinePreview />
        </ThemeScopeProvider>
      </TooltipProvider>
    )
    const view = render(bar([target]))
    const expectHint = async (...positions: number[]) => {
      const trigger = screen.getByRole("button", { name: /general.*Alook/ })
      act(() => trigger.focus())
      const keys = positions.map(position => modifier + position)
      await waitFor(() => {
        const tooltip = document.querySelector('[data-slot="tooltip-content"]')
        expect(tooltip?.textContent).toBe(keys.join(" / "))
        expect(Array.from(tooltip!.querySelectorAll("kbd"), key => key.textContent)).toEqual(keys)
      })
      expect(trigger).toHaveAccessibleName(/general.*Alook/)
      expect(screen.getByRole("button", { name: "Home" })).toBeInTheDocument()
    }

    await expectHint(1, 9)
    view.rerender(bar([...others.slice(0, 2), target]))
    await expectHint(3, 9)
    view.rerender(bar([{ ...target, pinned: true }, ...others.slice(0, 2)]))
    await expectHint(1)
    view.rerender(bar([...others.slice(0, 2), target, ...others.slice(2)]))
    await expectHint(3)
    view.rerender(bar([...others, target]))
    await expectHint(9)

    const triggers = Array.from(view.container.querySelectorAll<HTMLButtonElement>('[data-slot="desktop-tab-trigger"]'))
    expect(triggers).toHaveLength(9)
    const hints = () => document.querySelectorAll('[data-slot="tooltip-content"]')
    act(() => {
      for (const trigger of triggers) {
        trigger.focus({ preventScroll: true })
        trigger.blur()
      }
      triggers[0]!.focus()
    })
    await waitFor(() => {
      expect(hints()).toHaveLength(1)
      expect(hints()[0]).toHaveTextContent(modifier + "1")
      expect(hints()[0]).toHaveAttribute("data-open")
      expect(hints()[0]?.parentElement).toHaveStyle({ position: "fixed" })
    })
    act(() => triggers[0]!.blur())
    await waitFor(() => expect(hints()).toHaveLength(0))
  })

  it("keeps Home and the picker outside content tabs, including at capacity and after the final close", () => {
    const { props: base } = tabBarDefaults("native-frame-strip")
    const props = { ...base, newTabRef: createRef<HTMLButtonElement>() }
    const pinned = Array.from({ length: 9 }, (_, index) => ({
      ...SAMPLE_TABS[0]!, id: `fixed-${index}`, active: index === 0,
    }))
    const view = render(<DesktopTabBar {...props} tabs={pinned} />)
    const home = view.getByRole("button", { name: "Home" })
    const mascot = home.querySelector("svg[data-alook-mark]")
    expect(mascot).not.toBeNull()
    expect(home).not.toHaveAttribute("aria-current")
    expect(home).not.toHaveAttribute("data-tauri-drag-region")
    fireEvent.click(home)
    expect(props.onSelectHome).toHaveBeenCalledTimes(1)
    expect(props.onSelectTab).not.toHaveBeenCalled()
    const trigger = view.getByRole("button", { name: "New tab" })
    expect(props.newTabRef.current).toBe(trigger)
    expect(trigger).toBeEnabled()
    fireEvent.click(trigger)
    expect(props.onNewTab).toHaveBeenCalledTimes(1)
    view.rerender(<DesktopTabBar {...props} tabs={[SAMPLE_TABS[1]!]} />)
    fireEvent.click(view.getByRole("button", { name: "Close tab" }))
    expect(props.onCloseTab).toHaveBeenCalledWith("t2")
    view.rerender(<DesktopTabBar {...props} tabs={[]} />)
    expect(home).toHaveAttribute("aria-current", "page")
    expect(view.getByRole("button", { name: "Home" }).querySelector("svg[data-alook-mark]")).toBe(mascot)
    expect(view.queryByRole("button", { name: "Close tab" })).toBeNull()
    expect(props.newTabRef.current).toBe(trigger)
  })

  it("hides the close button when only 1 tab is open and never places drag-region on interactive controls", () => {
    const { props } = tabBarDefaults("integrated-left-controls")
    const view = render(<DesktopTabBar {...props} onSelectHome={undefined} tabs={[SAMPLE_TABS[1]!]} inlinePreview />)

    expect(view.queryByTestId("desktop-tab-close-t2")).toBeNull()
    expect(view.getByTestId("desktop-tab-bar")).toHaveAttribute("data-chrome-mode", "integrated-left-controls")
    expect(view.getByTestId("desktop-tab-bar")).toHaveAttribute("data-has-left-inset", "true")
    expect(view.container.querySelector('[data-slot="desktop-tab-bar-drag-region"]')).toHaveAttribute("data-tauri-drag-region", "")
    expect(view.getByTestId("desktop-tab-new")).not.toHaveAttribute("data-tauri-drag-region")
    expect(view.container.querySelector('[data-slot="desktop-tab-trigger"]')).not.toHaveAttribute("data-tauri-drag-region")

    fireEvent.click(view.getByTestId("desktop-tab-new"))
    expect(props.onNewTab).toHaveBeenCalledTimes(1)
  })

  it("renders Windows integrated controls, badges, and supports select + close + middle-click close", () => {
    const { props } = tabBarDefaults("integrated-right-controls", { isMaximized: true, supportsSnapHover: true })
    const view = render(<DesktopTabBar {...props} onSelectHome={undefined} tabs={SAMPLE_TABS} canReopenClosed inlinePreview />)

    expect(view.getByTestId("desktop-window-minimize")).toBeInTheDocument()
    expect(view.getByTestId("desktop-window-maximize")).toBeInTheDocument()
    expect(view.getByTestId("desktop-window-close")).toBeInTheDocument()
    expect(view.queryByTestId("desktop-tab-close-t1")).toBeNull() // pinned tab has no inline X
    expect(view.getByTestId("desktop-tab-pin-t1")).toBeInTheDocument() // pinned tab shows compact Pin indicator
    expect(view.getByText("general")).toBeInTheDocument() // pinned tab keeps short title visible
    expect(view.getByTestId("desktop-tab-close-t2")).toBeInTheDocument()
    expect(view.getByText("3")).toBeInTheDocument()

    // 1:1 DM renders the canonical 16x16 mini avatar; group DM renders Users icon instead.
    const dmTab = view.getByTestId("desktop-tab-t4")
    const dmAvatar = dmTab.querySelector('[data-slot="desktop-tab-dm-avatar"]')
    expect(dmAvatar).not.toBeNull()
    expect(dmAvatar?.querySelector('[data-slot="avatar"]')).toHaveStyle({ width: "16px", height: "16px" })

    const groupDmTab = view.getByTestId("desktop-tab-t5")
    expect(groupDmTab.querySelector('[data-slot="desktop-tab-dm-avatar"]')).toBeNull()

    fireEvent.click(view.getByRole("button", { name: /Alex/ }))
    expect(props.onSelectTab).toHaveBeenCalledWith("t4")

    fireEvent.click(view.getByTestId("desktop-tab-close-t4"))
    expect(props.onCloseTab).toHaveBeenCalledWith("t4")

    fireEvent(
      view.getByRole("button", { name: /Needs approval/ }),
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
    )
    expect(props.onCloseTab).toHaveBeenCalledWith("t3")
  })

  it("renders Linux native-frame-strip without drag-region or custom window buttons", () => {
    const { props } = tabBarDefaults("native-frame-strip", { insets: { left: 0, right: 0, height: 34 } })
    const view = render(<DesktopTabBar {...props} onSelectHome={undefined} tabs={SAMPLE_TABS} inlinePreview />)

    expect(view.queryByTestId("desktop-window-close")).toBeNull()
    expect(view.getByTestId("desktop-tab-bar")).toHaveAttribute("data-has-left-inset", "false")
    expect(view.container.querySelector("[data-tauri-drag-region]")).toBeNull()
  })

  it("falls back to initials inside the 16x16 mini avatar when a 1:1 DM has no photo URL or seed", () => {
    const { props } = tabBarDefaults("integrated-left-controls")
    const view = render(
      <DesktopTabBar
        {...props}
        onSelectHome={undefined}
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
        inlinePreview
      />,
    )

    const avatarSlot = view.getByTestId("desktop-tab-dm-initials").querySelector('[data-slot="desktop-tab-dm-avatar"]')
    expect(avatarSlot).not.toBeNull()
    expect(avatarSlot?.querySelector('[data-avatar-kind="fallback"]')).not.toBeNull()
    expect(avatarSlot?.textContent).toBe("J")
  })

  it("portals tab ContextMenu and IconButton Tooltip inside the active shell ThemeScopeProvider host", () => {
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation(
      createMatchMediaMock((query) => query.includes("hover: hover")),
    )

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

  it("renders a labeled Home tab without a redundant tooltip", () => {
    const scope = createThemeScope({ scopeId: "shell", packId: "technostalgia", mode: "light" })
    const { props } = tabBarDefaults("integrated-left-controls")
    const view = render(
      <TooltipProvider delay={0}>
        <ThemeScopeProvider scope={scope} mountPortalHost>
          <DesktopTabBar {...props} tabs={SAMPLE_TABS} inlinePreview />
        </ThemeScopeProvider>
      </TooltipProvider>,
    )
    const home = view.getByTestId("desktop-tab-home")
    expect(home).toHaveTextContent("Home")
    act(() => home.focus())
    fireEvent.click(home)
    expect(props.onSelectHome).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull()
  })

  it("renders the top-right PanelRight side-panel toggle only when tabs exist, reflects open/collapsed state, and omits drag-region", () => {
    const { props } = tabBarDefaults("integrated-left-controls")
    const toggle = vi.fn()
    const view = render(<DesktopTabBar {...props} tabs={SAMPLE_TABS} sidePaneToggle={null} inlinePreview />)
    expect(view.queryByTestId("desktop-pane-toggle")).toBeNull()

    view.rerender(<DesktopTabBar {...props} tabs={SAMPLE_TABS} sidePaneToggle={{ open: true, count: 0, toggle }} inlinePreview />)
    expect(view.queryByTestId("desktop-pane-toggle")).toBeNull()

    view.rerender(<DesktopTabBar {...props} tabs={SAMPLE_TABS} sidePaneToggle={{ open: true, count: 2, toggle }} inlinePreview />)
    const openBtn = view.getByTestId("desktop-pane-toggle")
    expect(openBtn).toHaveAttribute("aria-pressed", "true")
    expect(openBtn).toHaveAccessibleName("Collapse side panel")
    expect(openBtn).not.toHaveAttribute("data-tauri-drag-region")
    expect(openBtn.querySelector('[data-slot="desktop-pane-toggle-indicator"]')).toBeNull()
    fireEvent.click(openBtn)
    expect(toggle).toHaveBeenCalledTimes(1)

    view.rerender(<DesktopTabBar {...props} tabs={SAMPLE_TABS} sidePaneToggle={{ open: false, count: 2, toggle }} inlinePreview />)
    const collapsedBtn = view.getByTestId("desktop-pane-toggle")
    expect(collapsedBtn).toHaveAttribute("aria-pressed", "false")
    expect(collapsedBtn).toHaveAccessibleName("Expand side panel (2)")
    expect(collapsedBtn.querySelector('[data-slot="desktop-pane-toggle-indicator"]')).not.toBeNull()
    fireEvent.click(collapsedBtn)
    expect(toggle).toHaveBeenCalledTimes(2)
  })

  it("starts a pointerdown channel.switch timer on inactive desktop tab press only", () => {
    cancelAnalyticsTimer("nav")
    const { props } = tabBarDefaults("native-frame-strip")
    const view = render(<DesktopTabBar {...props} tabs={SAMPLE_TABS} inlinePreview />)
    const activeTab = view.getByTestId("desktop-tab-t2")
    const activeTrigger = activeTab.querySelector('[data-slot="desktop-tab-trigger"]')!
    fireEvent.pointerDown(activeTrigger, { button: 0, pointerType: "mouse" })
    expect(peekAnalyticsTimerToken("nav")).toBe(0)

    const inactiveTab = view.getByTestId("desktop-tab-t1")
    const inactiveTrigger = inactiveTab.querySelector('[data-slot="desktop-tab-trigger"]')!
    fireEvent.pointerDown(inactiveTrigger, { button: 0, pointerType: "mouse" })
    expect(peekAnalyticsTimerToken("nav")).toBeGreaterThan(0)
    cancelAnalyticsTimer("nav")
  })
})
