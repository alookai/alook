import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { EntityIcon } from "@/components/community/entity-icon"
import { DesktopTabBar } from "@/components/community/shell/desktop-tabs/desktop-tab-bar"
import type { DesktopTabViewItem } from "@/components/community/shell/desktop-tabs/desktop-tab-item"
import { createStaticDesktopChromeAdapter } from "@/lib/desktop-chrome/tauri-chrome-adapter"
import type { DesktopChromeSnapshot } from "@/lib/desktop-chrome/types"

const MULTI_TABS: readonly DesktopTabViewItem[] = [
  {
    id: "tab-pinned-general",
    routeKey: "/c/channels/alook/general",
    kind: "channel",
    title: "general",
    subtitle: "Alook",
    pinned: true,
    active: false,
    badge: { unread: true, mentionCount: 0 },
  },
  {
    id: "tab-active-chrome",
    routeKey: "/c/channels/alook/desktop-chrome",
    kind: "post",
    title: "Desktop Chrome & Tabs",
    subtitle: "Alook · engineering",
    pinned: false,
    active: true,
    badge: { unread: false, mentionCount: 0 },
  },
  {
    id: "tab-work-running",
    routeKey: "/c/me/threads/wt-running",
    kind: "work",
    title: "Tab Kernel Build",
    workRuntime: "claude",
    pinned: false,
    active: false,
    badge: { unread: false, mentionCount: 0, workStatus: "running" },
  },
  {
    id: "tab-work-input",
    routeKey: "/c/me/threads/wt-input",
    kind: "work",
    title: "Review Window Snap",
    pinned: false,
    active: false,
    badge: { unread: true, mentionCount: 0, workStatus: "waiting_input" },
  },
  {
    id: "tab-dm-mention",
    routeKey: "/c/me/dm-alex",
    kind: "dm",
    title: "Alex",
    dmKind: "dm",
    avatarName: "Alex",
    avatarSeed: "user-alex-preview",
    pinned: false,
    active: false,
    badge: { unread: true, mentionCount: 3 },
  },
  {
    id: "tab-forum",
    routeKey: "/c/channels/alook/engineering",
    kind: "forum",
    title: "engineering",
    subtitle: "Alook",
    pinned: false,
    active: false,
    badge: { unread: true, mentionCount: 0 },
  },
]

const SINGLE_TAB: readonly DesktopTabViewItem[] = [
  {
    id: "tab-only",
    routeKey: "/c/channels/alook/general",
    kind: "channel",
    title: "general",
    subtitle: "Alook",
    pinned: false,
    active: true,
    badge: { unread: false, mentionCount: 0 },
  },
]

function DesktopChromeSpecimen({
  chrome,
  initialTabs,
  showSimulatedMacLights = false,
  showSimulatedLinuxTitlebar = false,
}: {
  chrome: DesktopChromeSnapshot
  initialTabs: readonly DesktopTabViewItem[]
  showSimulatedMacLights?: boolean
  showSimulatedLinuxTitlebar?: boolean
}) {
  const [tabs, setTabs] = useState<readonly DesktopTabViewItem[]>(initialTabs)
  const activeTab = tabs.find((tab) => tab.active) ?? tabs[0]
  const activeSidebarKey = activeTab?.routeKey === "/c/channels/alook/general" ? "general" : "engineering"
  const adapter = createStaticDesktopChromeAdapter(chrome, {
    minimize: fn(async () => {}),
    toggleMaximize: fn(async () => {}),
    close: fn(async () => {}),
    reportMaximizeButtonRect: fn(),
  })

  const handleSelect = (tabId: string) => {
    setTabs((current) => current.map((tab) => ({ ...tab, active: tab.id === tabId })))
  }

  const handleClose = (tabId: string) => {
    setTabs((current) => {
      if (current.length <= 1) return current
      const next = current.filter((tab) => tab.id !== tabId)
      if (!next.some((tab) => tab.active) && next[0]) {
        next[0] = { ...next[0], active: true }
      }
      return next
    })
  }

  const handleTogglePin = (tabId: string) => {
    setTabs((current) => {
      const toggled = current.map((tab) => (tab.id === tabId ? { ...tab, pinned: !tab.pinned } : tab))
      return [...toggled.filter((t) => t.pinned), ...toggled.filter((t) => !t.pinned)]
    })
  }

  return (
    <div
      data-testid="desktop-tab-bar-specimen"
      className="mx-auto w-full max-w-5xl overflow-hidden rounded-xl border border-border bg-(--app-frame) shadow-(--e2)"
    >
      {showSimulatedLinuxTitlebar && (
        <div
          aria-hidden="true"
          className="flex h-8 items-center justify-between border-b border-border/70 bg-sidebar px-3 text-xs font-medium text-muted-foreground"
        >
          <span>Alook — Native Window Titlebar (GNOME / KDE)</span>
          <span className="flex items-center gap-2">
            <span className="size-2.5 rounded-full bg-muted-foreground/30" />
            <span className="size-2.5 rounded-full bg-muted-foreground/30" />
            <span className="size-2.5 rounded-full bg-muted-foreground/30" />
          </span>
        </div>
      )}

      <div className="relative alook-rounded-t-inherit">
        {showSimulatedMacLights && !chrome.isFullscreen && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-0 left-4 z-10 flex h-full items-center gap-2"
          >
            <span className="size-3 rounded-full border border-border/40 bg-destructive/75" />
            <span className="size-3 rounded-full border border-border/40 bg-warning/75" />
            <span className="size-3 rounded-full border border-border/40 bg-status-online/75" />
          </div>
        )}

        <DesktopTabBar
          chrome={chrome}
          tabs={tabs}
          canReopenClosed={true}
          canOpenNewTab={tabs.length < 9}
          windowActions={adapter.windowActions}
          onSelectTab={handleSelect}
          onCloseTab={handleClose}
          onNewTab={fn()}
          onTogglePin={handleTogglePin}
          onCloseOtherTabs={fn()}
          onCloseTabsToRight={fn()}
          onReopenClosedTab={fn()}
          inlinePreview
        />
      </div>

      <div className="flex h-52 bg-(--app-frame) pt-1">
        <div className="flex w-14 shrink-0 flex-col items-center gap-2.5 pt-2">
          <div className="size-9 rounded-xl bg-primary/15 border border-border/50" />
          <div className="size-9 rounded-xl bg-background border border-border/60" />
          <div className="size-9 rounded-xl bg-muted/80" />
        </div>
        <div className="flex min-w-0 flex-1 overflow-hidden rounded-tl-xl border-t border-l border-border/70 bg-background">
          <div className="w-52 shrink-0 border-r border-border/60 bg-sidebar p-3">
            <div className="text-xs font-semibold text-foreground">Alook</div>
            <div className="mt-3 space-y-1.5 text-xs text-muted-foreground">
              <div
                className={
                  activeSidebarKey === "general"
                    ? "flex items-center gap-1.5 rounded-md bg-accent px-2 py-1 font-medium text-foreground"
                    : "flex items-center gap-1.5 rounded-md px-2 py-1"
                }
              >
                <EntityIcon kind="text" className="size-3.5 shrink-0 opacity-70" />
                <span>general</span>
              </div>
              <div
                className={
                  activeSidebarKey === "engineering"
                    ? "flex items-center gap-1.5 rounded-md bg-accent px-2 py-1 font-medium text-foreground"
                    : "flex items-center gap-1.5 rounded-md px-2 py-1"
                }
              >
                <EntityIcon kind="forum" className="size-3.5 shrink-0 opacity-70" />
                <span>engineering</span>
              </div>
              <div className="flex items-center gap-1.5 rounded-md px-2 py-1">
                <EntityIcon kind="text" className="size-3.5 shrink-0 opacity-70" />
                <span>roadmap</span>
              </div>
            </div>
          </div>
          <div className="flex min-w-0 flex-1 flex-col bg-background p-4">
            <div className="border-b border-border/60 pb-2 text-sm font-semibold text-foreground">
              {activeTab?.title ?? "Desktop Chrome & Tabs"}
            </div>
            <div className="mt-3 space-y-2 text-xs text-muted-foreground">
              <p>Single WebView virtual tab stack with per-tab silent anchorSeq restoration and zero duplicate WebSockets.</p>
              <p>Warm · Sharp · Purposeful across macOS, Windows, and Linux.</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

const meta: Meta<typeof DesktopTabBar> = {
  title: "Web/Business/Desktop Tab Bar",
  component: DesktopTabBar,
  parameters: {
    layout: "padded",
  },
}

export default meta
type Story = StoryObj<typeof DesktopTabBar>

export const MacOsIntegratedChrome: Story = {
  render: () => (
    <DesktopChromeSpecimen
      chrome={{
        chromeMode: "integrated-left-controls",
        insets: { left: 78, right: 0, height: 38 },
        isFullscreen: false,
        isMaximized: false,
        isWindowFocused: true,
        supportsSnapHover: false,
        maximizeButtonState: "idle",
      }}
      initialTabs={MULTI_TABS}
      showSimulatedMacLights
    />
  ),
}

export const WindowsIntegratedChrome: Story = {
  render: () => (
    <DesktopChromeSpecimen
      chrome={{
        chromeMode: "integrated-right-controls",
        insets: { left: 0, right: 138, height: 38 },
        isFullscreen: false,
        isMaximized: false,
        isWindowFocused: true,
        supportsSnapHover: true,
        maximizeButtonState: "hover",
      }}
      initialTabs={MULTI_TABS}
    />
  ),
}

export const LinuxNativeFrameStrip: Story = {
  render: () => (
    <DesktopChromeSpecimen
      chrome={{
        chromeMode: "native-frame-strip",
        insets: { left: 0, right: 0, height: 34 },
        isFullscreen: false,
        isMaximized: false,
        isWindowFocused: true,
        supportsSnapHover: false,
        maximizeButtonState: "idle",
      }}
      initialTabs={MULTI_TABS}
      showSimulatedLinuxTitlebar
    />
  ),
}

export const SingleTabVisible: Story = {
  render: () => (
    <DesktopChromeSpecimen
      chrome={{
        chromeMode: "integrated-left-controls",
        insets: { left: 78, right: 0, height: 38 },
        isFullscreen: false,
        isMaximized: false,
        isWindowFocused: true,
        supportsSnapHover: false,
        maximizeButtonState: "idle",
      }}
      initialTabs={SINGLE_TAB}
      showSimulatedMacLights
    />
  ),
}

export const MacOsFullscreenNoTrafficLights: Story = {
  render: () => (
    <DesktopChromeSpecimen
      chrome={{
        chromeMode: "integrated-left-controls",
        insets: { left: 0, right: 0, height: 36 },
        isFullscreen: true,
        isMaximized: false,
        isWindowFocused: true,
        supportsSnapHover: false,
        maximizeButtonState: "idle",
      }}
      initialTabs={MULTI_TABS}
    />
  ),
}
