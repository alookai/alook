"use client"

import { community_shell_quick_switcher_new_tab } from "#paraglide/messages/community_shell_quick_switcher_new_tab"
import {
  community_shell_tabs_collapse_side_panel,
} from "#paraglide/messages/community_shell_tabs_collapse_side_panel"
import { community_shell_tabs_expand_side_panel } from "#paraglide/messages/community_shell_tabs_expand_side_panel"
import { community_shell_tabs_open_aria } from "#paraglide/messages/community_shell_tabs_open_aria"
import { useTabStrip } from "@/contexts/community/desktop-tabs"
import type { DesktopPaneToggleState } from "@/contexts/community/desktop-pane-context"
import { getNativeDesktopPlatform } from "@/lib/desktop-chrome/tauri-chrome-adapter"
import type { Ref } from "react"
import { PanelRight } from "lucide-react"
import { Plus } from "@/components/icons/lucide"
import { DesktopWindowControls } from "@/components/desktop-chrome/desktop-window-controls"
import { IconButton } from "@/components/ui/icon-button"
import type {
  DesktopChromeSnapshot,
  DesktopWindowActions,
} from "@/lib/desktop-chrome/types"
import { cn } from "@/lib/utils"
import styles from "./desktop-tab-bar.module.css"
import { DesktopHomeTab, DesktopTabItem, type DesktopTabViewItem } from "./desktop-tab-item"

export type DesktopTabBarProps = {
  chrome: DesktopChromeSnapshot
  tabs: readonly DesktopTabViewItem[]
  canReopenClosed: boolean
  canOpenNewTab: boolean
  windowActions: DesktopWindowActions
  onSelectHome?: () => void
  newTabRef?: Ref<HTMLButtonElement>
  onSelectTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
  onNewTab: () => void
  onTogglePin: (tabId: string) => void
  onCloseOtherTabs: (tabId: string) => void
  onCloseTabsToRight: (tabId: string) => void
  onReopenClosedTab: () => void
  sidePaneToggle?: DesktopPaneToggleState | null
  /** Render inline (non-fixed) for Storybook & isolated visual previews. */
  inlinePreview?: boolean
  platform?: "macos" | "windows" | "linux" | "unknown"
  className?: string
}

export function DesktopTabBar({
  chrome,
  tabs,
  canReopenClosed,
  canOpenNewTab,
  windowActions,
  onSelectHome,
  newTabRef,
  onSelectTab,
  onCloseTab,
  onNewTab,
  onTogglePin,
  onCloseOtherTabs,
  onCloseTabsToRight,
  onReopenClosedTab,
  sidePaneToggle,
  inlinePreview = false,
  platform = getNativeDesktopPlatform(),
  className,
}: DesktopTabBarProps) {
  const activeTabId = tabs.find(tab => tab.active)?.id ?? null
  const strip = useTabStrip(activeTabId)
  if (chrome.chromeMode === "none") return null

  const integratedDrag = chrome.chromeMode !== "native-frame-strip"
  const canCloseAnyTab = Boolean(onSelectHome) || tabs.length > 1
  const modifier = platform === "macos" ? "⌘" : "Ctrl+"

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

      <nav aria-label={community_shell_tabs_open_aria()} className="flex h-full min-w-0 items-center gap-1">
        {onSelectHome && (
          <DesktopHomeTab
            active={!tabs.some((tab) => tab.active)}
            hasLeftInset={chrome.insets.left > 0}
            windowUnfocused={!chrome.isWindowFocused}
            onSelect={onSelectHome}
          />
        )}
        <div ref={strip} className={cn(styles.tabList, "scrollbar-none", onSelectHome && "ps-0!")}>
          {tabs.map((tab, index) => {
            const hasOtherClosableTabs = tabs.some((item) => item.id !== tab.id && !item.pinned)
            const hasClosableTabsToRight = tabs.some((item, idx) => idx > index && !item.pinned)
            return (
              <DesktopTabItem
                key={tab.id}
                tab={tab}
                shortcut={`${modifier}${index + 1}`}
                lastShortcut={index === tabs.length - 1 && index !== 8 ? `${modifier}9` : undefined}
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
        </div>

        <IconButton
          ref={newTabRef}
          type="button"
          variant="ghost"
          tooltip={community_shell_quick_switcher_new_tab()}
          tooltipSide="bottom"
          disabled={!canOpenNewTab}
          data-testid="desktop-tab-new"
          onClick={onNewTab}
          className="size-6 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          <Plus className="size-3.5" aria-hidden="true" />
        </IconButton>
      </nav>

      <div
        data-slot="desktop-tab-bar-drag-region"
        data-tauri-drag-region={integratedDrag ? "" : undefined}
        aria-hidden="true"
        className="h-full min-w-6 flex-1"
      />

      {sidePaneToggle && sidePaneToggle.count > 0 && (
        <div className={cn("flex h-full shrink-0 items-center", chrome.chromeMode === "integrated-right-controls" ? "me-1" : "me-2")}>
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tooltip={
              sidePaneToggle.open
                ? community_shell_tabs_collapse_side_panel()
                : community_shell_tabs_expand_side_panel({ count: String(sidePaneToggle.count) })
            }
            tooltipSide="bottom"
            aria-pressed={sidePaneToggle.open}
            data-slot="desktop-pane-toggle"
            data-testid="desktop-pane-toggle"
            onClick={sidePaneToggle.toggle}
            className={cn(
              "relative size-7 rounded-md transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              sidePaneToggle.open
                ? "bg-accent/80 text-foreground hover:bg-accent"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            <PanelRight className="size-4" aria-hidden="true" />
            {!sidePaneToggle.open && (
              <span
                aria-hidden="true"
                data-slot="desktop-pane-toggle-indicator"
                className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-primary"
              />
            )}
          </IconButton>
        </div>
      )}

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
