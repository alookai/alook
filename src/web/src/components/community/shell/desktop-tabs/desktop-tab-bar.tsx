"use client"

import { Plus } from "@/components/icons/lucide"
import { DesktopWindowControls } from "@/components/desktop-chrome/desktop-window-controls"
import { IconButton } from "@/components/ui/icon-button"
import type {
  DesktopChromeSnapshot,
  DesktopWindowActions,
} from "@/lib/desktop-chrome/types"
import { cn } from "@/lib/utils"
import styles from "./desktop-tab-bar.module.css"
import { DesktopTabItem, type DesktopTabViewItem } from "./desktop-tab-item"

export type DesktopTabBarProps = {
  chrome: DesktopChromeSnapshot
  tabs: readonly DesktopTabViewItem[]
  canReopenClosed: boolean
  canOpenNewTab: boolean
  windowActions: DesktopWindowActions
  onSelectTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
  onNewTab: () => void
  onTogglePin: (tabId: string) => void
  onCloseOtherTabs: (tabId: string) => void
  onCloseTabsToRight: (tabId: string) => void
  onReopenClosedTab: () => void
  /** Render inline (non-fixed) for Storybook & isolated visual previews. */
  inlinePreview?: boolean
  className?: string
}

export function DesktopTabBar({
  chrome,
  tabs,
  canReopenClosed,
  canOpenNewTab,
  windowActions,
  onSelectTab,
  onCloseTab,
  onNewTab,
  onTogglePin,
  onCloseOtherTabs,
  onCloseTabsToRight,
  onReopenClosedTab,
  inlinePreview = false,
  className,
}: DesktopTabBarProps) {
  if (chrome.chromeMode === "none") return null

  const integratedDrag = chrome.chromeMode !== "native-frame-strip"
  const canCloseAnyTab = tabs.length > 1

  return (
    <header
      data-slot="desktop-tab-bar"
      data-testid="desktop-tab-bar"
      data-chrome-mode={chrome.chromeMode}
      data-has-left-inset={chrome.insets.left > 0 ? "true" : "false"}
      data-window-focused={chrome.isWindowFocused ? "true" : "false"}
      data-fullscreen={chrome.isFullscreen ? "true" : "false"}
      className={cn(
        styles.bar,
        inlinePreview ? "relative w-full alook-rounded-t-inherit" : "fixed inset-x-0 top-0 z-40",
        className,
      )}
      style={{
        height: inlinePreview ? `${chrome.insets.height}px` : "var(--app-shell-top)",
      }}
    >
      {chrome.insets.left > 0 && (
        <div
          data-slot="desktop-tab-bar-left-inset"
          data-tauri-drag-region={integratedDrag ? "" : undefined}
          aria-hidden="true"
          className="h-full shrink-0"
          style={{ width: `${chrome.insets.left}px` }}
        />
      )}

      <div className="flex h-full min-w-0 items-center gap-1">
        <nav
          aria-label="Open tabs"
          className={cn(styles.tabList, "scrollbar-none")}
        >
          {tabs.map((tab, index) => {
            const hasOtherClosableTabs = tabs.some((item) => item.id !== tab.id && !item.pinned)
            const hasClosableTabsToRight = tabs.some((item, idx) => idx > index && !item.pinned)
            return (
              <DesktopTabItem
                key={tab.id}
                tab={tab}
                canClose={canCloseAnyTab}
                hasOtherClosableTabs={hasOtherClosableTabs}
                hasClosableTabsToRight={hasClosableTabsToRight}
                canReopenClosed={canReopenClosed}
                onSelect={onSelectTab}
                onClose={onCloseTab}
                onTogglePin={onTogglePin}
                onCloseOthers={onCloseOtherTabs}
                onCloseToRight={onCloseTabsToRight}
                onReopenClosed={onReopenClosedTab}
              />
            )
          })}
        </nav>

        <IconButton
          type="button"
          variant="ghost"
          tooltip="New tab"
          tooltipSide="bottom"
          disabled={!canOpenNewTab}
          data-testid="desktop-tab-new"
          onClick={onNewTab}
          className="size-6 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          <Plus className="size-3.5" aria-hidden="true" />
        </IconButton>
      </div>

      <div
        data-slot="desktop-tab-bar-drag-region"
        data-tauri-drag-region={integratedDrag ? "" : undefined}
        aria-hidden="true"
        className="h-full min-w-6 flex-1"
      />

      {chrome.chromeMode === "integrated-right-controls" && (
        <DesktopWindowControls
          isMaximized={chrome.isMaximized}
          supportsSnapHover={chrome.supportsSnapHover}
          maximizeButtonState={chrome.maximizeButtonState}
          windowActions={windowActions}
          className="alook-rounded-tr-inherit"
        />
      )}
    </header>
  )
}
