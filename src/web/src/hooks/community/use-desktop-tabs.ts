"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useSelector } from "@tanstack/react-store"
import { toast } from "sonner"
import type { DesktopTabNavigationBridge } from "@/contexts/community/desktop-tabs"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import {
  createDesktopTabsStore,
  DESKTOP_TABS_MAX_COUNT,
  type DesktopTab,
  type DesktopTabsState,
} from "@/lib/community/navigation/desktop-tabs-store"
import { normalizeTabRouteKey, type TabRouteHints } from "@/lib/community/navigation/tab-route-key"
import { CONVERSATION_TAIL_SPACE_PX } from "@/lib/community/navigation/conversation-layout"
import { getNativeDesktopPlatform } from "@/lib/desktop-chrome/tauri-chrome-adapter"
import type { DesktopWindowChromeAdapter } from "@/lib/desktop-chrome/types"
import { openQuickSwitcherForNewTab } from "./use-quick-switcher-shortcut"
import { useDesktopTabShortcuts } from "./use-desktop-tab-shortcuts"

function captureActiveConversationAnchorSeq(
  registry: ReturnType<typeof useOptionalCommunityDbRegistry>,
): number | null {
  if (typeof document === "undefined" || !registry) return null
  const mainRoot = document.getElementById("community-main-content") ?? document
  const viewports = mainRoot.querySelectorAll<HTMLElement>(
    '[data-alook="message-stream"] [data-slot="scroll-area-viewport"]',
  )
  if (viewports.length === 0) return null
  const viewport = viewports[viewports.length - 1]!
  if (viewport.scrollHeight <= viewport.clientHeight + 1) return null

  const capsuleHeight = Number(viewport.dataset.composerOcclusion ?? "0")
  const safeCapsule = Number.isFinite(capsuleHeight) && capsuleHeight > 0 ? capsuleHeight : 0
  const distanceFromBottom =
    viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop - safeCapsule
  if (distanceFromBottom <= CONVERSATION_TAIL_SPACE_PX) {
    return null
  }

  const viewportRect = viewport.getBoundingClientRect()
  const messageRows = viewport.querySelectorAll<HTMLElement>("[data-msg-id]")
  for (const row of messageRows) {
    const rect = row.getBoundingClientRect()
    if (rect.bottom > viewportRect.top + 4) {
      const msgId = row.dataset.msgId
      if (!msgId) continue
      const message = registry.collections.messages.get(msgId)
      if (typeof message?.seq === "number" && message.seq > 0) {
        return message.seq
      }
    }
  }
  return null
}

function resolveHintsForRoute(
  pathname: string,
  registry: ReturnType<typeof useOptionalCommunityDbRegistry>,
): TabRouteHints | undefined {
  if (!registry) return undefined
  const preliminary = normalizeTabRouteKey(pathname)
  if (!preliminary) return undefined
  const channelId = preliminary.entity.type === "server-channel"
    ? preliminary.entity.channelId
    : preliminary.entity.type === "dm"
      ? preliminary.entity.dmId
      : null
  if (!channelId) return undefined
  const channel = registry.collections.channels.get(channelId)
  if (!channel) return undefined
  const parent = channel.parentChannelId
    ? registry.collections.channels.get(channel.parentChannelId)
    : undefined
  return {
    channelType: channel.type,
    parentChannelType: parent?.type === "text" || parent?.type === "forum" || parent?.type === "dm" || parent?.type === "group_dm"
      ? parent.type
      : undefined,
  }
}

export function useDesktopTabs({
  accountId,
  frameHref,
  enabled,
  adapter,
  onNavigate,
  onBridgeChange,
}: {
  accountId: string
  frameHref: string
  enabled: boolean
  adapter: DesktopWindowChromeAdapter
  onNavigate: (href: string) => void
  onBridgeChange?: (bridge: DesktopTabNavigationBridge | null) => void
}) {
  const registry = useOptionalCommunityDbRegistry()
  const [{ owner, ownerAccountId }, setOwnerState] = useState(() => ({
    ownerAccountId: accountId,
    owner: createDesktopTabsStore(accountId, frameHref),
  }))

  let activeOwner = owner
  if (ownerAccountId !== accountId) {
    activeOwner = createDesktopTabsStore(accountId, frameHref)
    setOwnerState({ ownerAccountId: accountId, owner: activeOwner })
  }

  const state: DesktopTabsState = useSelector(activeOwner.store, (current) => current)
  const silentRestoreRef = useRef<{ routeKey: string; anchorSeq: number } | null>(null)
  const lastSyncedHrefRef = useRef<string | null>(null)

  const captureOutgoingAnchor = useCallback(() => {
    const currentState = activeOwner.store.state
    const currentTab = currentState.tabs.find((tab) => tab.id === currentState.activeTabId)
    if (!currentTab) return
    const target = normalizeTabRouteKey(currentTab.routeKey, "", resolveHintsForRoute(currentTab.routeKey, registry))
    if (!target?.supportsAnchorSeq) return
    const seq = captureActiveConversationAnchorSeq(registry)
    activeOwner.dispatch({ type: "record-anchor-seq", tabId: currentTab.id, anchorSeq: seq })
  }, [activeOwner, registry])

  const navigateToTab = useCallback((tab: DesktopTab) => {
    const target = normalizeTabRouteKey(tab.routeKey, "", resolveHintsForRoute(tab.routeKey, registry))
    if (tab.anchorSeq != null && target?.supportsAnchorSeq) {
      silentRestoreRef.current = { routeKey: tab.routeKey, anchorSeq: tab.anchorSeq }
    } else if (silentRestoreRef.current?.routeKey === tab.routeKey) {
      silentRestoreRef.current = null
    }
    lastSyncedHrefRef.current = tab.lastHref
    onNavigate(tab.lastHref)
  }, [onNavigate, registry])

  useEffect(() => {
    if (!enabled) return
    if (lastSyncedHrefRef.current === frameHref) return
    lastSyncedHrefRef.current = frameHref
    const hints = resolveHintsForRoute(frameHref, registry)
    const normalized = normalizeTabRouteKey(frameHref, "", hints)
    if (
      silentRestoreRef.current
      && normalized?.routeKey !== silentRestoreRef.current.routeKey
    ) {
      silentRestoreRef.current = null
    }
    const transition = activeOwner.dispatch({
      type: "sync-route",
      pathname: frameHref,
      hints,
      now: Date.now(),
    })
    if (transition.capped) {
      toast("Close or unpin a tab to open another")
    }
  }, [activeOwner, enabled, frameHref, registry])

  const selectTab = useCallback((tabId: string) => {
    if (activeOwner.store.state.activeTabId === tabId) return
    captureOutgoingAnchor()
    const transition = activeOwner.dispatch({ type: "activate-tab", tabId, now: Date.now() })
    if (transition.activatedTab) {
      navigateToTab(transition.activatedTab)
    }
  }, [activeOwner, captureOutgoingAnchor, navigateToTab])

  const closeTab = useCallback((tabId: string) => {
    if (activeOwner.store.state.activeTabId === tabId) {
      captureOutgoingAnchor()
    }
    const transition = activeOwner.dispatch({ type: "close-tab", tabId, now: Date.now() })
    if (transition.shouldCloseWindow) {
      void adapter.windowActions.close()
      return
    }
    if (transition.activatedTab) {
      navigateToTab(transition.activatedTab)
    }
  }, [activeOwner, adapter.windowActions, captureOutgoingAnchor, navigateToTab])

  const closeActiveTab = useCallback(() => {
    closeTab(activeOwner.store.state.activeTabId)
  }, [activeOwner, closeTab])

  const closeOtherTabs = useCallback((keepTabId: string) => {
    const transition = activeOwner.dispatch({ type: "close-other-tabs", keepTabId, now: Date.now() })
    if (transition.activatedTab) {
      navigateToTab(transition.activatedTab)
    }
  }, [activeOwner, navigateToTab])

  const closeTabsToRight = useCallback((fromTabId: string) => {
    const transition = activeOwner.dispatch({ type: "close-tabs-to-right", fromTabId, now: Date.now() })
    if (transition.activatedTab) {
      navigateToTab(transition.activatedTab)
    }
  }, [activeOwner, navigateToTab])

  const reopenClosedTab = useCallback(() => {
    captureOutgoingAnchor()
    const transition = activeOwner.dispatch({ type: "reopen-closed-tab", now: Date.now() })
    if (transition.capped) {
      toast("Close or unpin a tab to reopen another")
      return
    }
    if (transition.activatedTab) {
      navigateToTab(transition.activatedTab)
    }
  }, [activeOwner, captureOutgoingAnchor, navigateToTab])

  const openInTab = useCallback((href: string, options?: { activate?: boolean }) => {
    const activate = options?.activate ?? false
    if (activate) captureOutgoingAnchor()
    const hints = resolveHintsForRoute(href, registry)
    const transition = activeOwner.dispatch({
      type: "open-tab",
      pathname: href,
      hints,
      activate,
      now: Date.now(),
    })
    if (transition.capped) {
      toast("Close or unpin a tab to open another")
      return
    }
    if (activate && transition.activatedTab) {
      navigateToTab(transition.activatedTab)
    }
  }, [activeOwner, captureOutgoingAnchor, navigateToTab, registry])

  const openNewTab = useCallback(() => {
    const allPinnedAtCap =
      activeOwner.store.state.tabs.length >= DESKTOP_TABS_MAX_COUNT
      && activeOwner.store.state.tabs.every((tab) => tab.pinned)
    if (allPinnedAtCap) {
      toast("Close or unpin a tab to open another")
      return
    }
    openQuickSwitcherForNewTab()
  }, [activeOwner])

  const togglePin = useCallback((tabId: string) => {
    activeOwner.dispatch({ type: "toggle-pin", tabId })
  }, [activeOwner])

  const activateIndex = useCallback((indexOneBased: number) => {
    captureOutgoingAnchor()
    const transition = activeOwner.dispatch({ type: "activate-index", indexOneBased, now: Date.now() })
    if (transition.activatedTab) {
      navigateToTab(transition.activatedTab)
    }
  }, [activeOwner, captureOutgoingAnchor, navigateToTab])

  const cycleTab = useCallback((direction: 1 | -1) => {
    captureOutgoingAnchor()
    const transition = activeOwner.dispatch({ type: "cycle-tab", direction, now: Date.now() })
    if (transition.activatedTab) {
      navigateToTab(transition.activatedTab)
    }
  }, [activeOwner, captureOutgoingAnchor, navigateToTab])

  const promoteWorkDraftTab = useCallback((channelId: string, title?: string) => {
    const transition = activeOwner.dispatch({
      type: "promote-work-draft",
      channelId,
      title,
      now: Date.now(),
    })
    if (transition.activatedTab) {
      lastSyncedHrefRef.current = transition.activatedTab.lastHref
    }
  }, [activeOwner])

  const peekSilentRestoreAnchorSeq = useCallback((routeKey: string): number | null => {
    const pending = silentRestoreRef.current
    return pending && pending.routeKey === routeKey ? pending.anchorSeq : null
  }, [])

  const clearSilentRestoreAnchorSeq = useCallback((routeKey: string) => {
    if (silentRestoreRef.current?.routeKey === routeKey) {
      silentRestoreRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!enabled) return
    return adapter.onNativeCloseTabRequest(closeActiveTab)
  }, [adapter, closeActiveTab, enabled])

  const shortcutHandlers = useMemo(() => ({
    onNewTab: openNewTab,
    onCloseTab: closeActiveTab,
    onReopenClosedTab: reopenClosedTab,
    onActivateIndex: activateIndex,
    onCycleTab: cycleTab,
  }), [activateIndex, closeActiveTab, cycleTab, openNewTab, reopenClosedTab])

  useDesktopTabShortcuts({
    enabled,
    platform: getNativeDesktopPlatform(),
    handlers: shortcutHandlers,
  })

  const bridge: DesktopTabNavigationBridge = useMemo(() => ({
    openInTab,
    closeActiveTab,
    openNewTab,
    reopenClosedTab,
    promoteWorkDraftTab,
    peekSilentRestoreAnchorSeq,
    clearSilentRestoreAnchorSeq,
  }), [
    clearSilentRestoreAnchorSeq,
    closeActiveTab,
    openInTab,
    openNewTab,
    peekSilentRestoreAnchorSeq,
    promoteWorkDraftTab,
    reopenClosedTab,
  ])

  useEffect(() => {
    if (!onBridgeChange) return
    onBridgeChange(enabled ? bridge : null)
    return () => {
      onBridgeChange(null)
    }
  }, [bridge, enabled, onBridgeChange])

  const canOpenNewTab = !(
    state.tabs.length >= DESKTOP_TABS_MAX_COUNT
    && state.tabs.every((tab) => tab.pinned)
  )

  return {
    state,
    bridge,
    canOpenNewTab,
    selectTab,
    closeTab,
    closeOtherTabs,
    closeTabsToRight,
    reopenClosedTab,
    openNewTab,
    togglePin,
  }
}
