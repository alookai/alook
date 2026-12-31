"use client"

import * as m from "#paraglide/messages"
import {
  isDesktopPaneGuarded, mayRemoveDesktopPane, tryCloseFocusedDesktopSidePane,
} from "@/contexts/community/desktop-pane-context"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useSelector } from "@tanstack/react-store"
import { toast } from "sonner"
import { desktopSlotId, type DesktopTabNavigationBridge } from "@/contexts/community/desktop-tabs"
import { startChannelSwitchTimer } from "@/lib/community/navigation/channel-switch-telemetry"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { parsePositiveSeqParam } from "@/lib/community/messages/messages"
import type { DesktopHistorySlot } from "@/lib/community/navigation/application-location"
import {
  createDesktopTabsStore,
  DESKTOP_HOME_ID,
  DESKTOP_TABS_MAX_COUNT,
  type DesktopTab,
  type DesktopTabsState,
} from "@/lib/community/navigation/desktop-tabs-store"
import { normalizeTabRouteKey, type TabRouteHints } from "@/lib/community/navigation/tab-route-key"
import { CONVERSATION_TAIL_SPACE_PX } from "@/lib/community/navigation/conversation-layout"
import { FOLLOWING_TAIL_ATTR, MESSAGE_LIST_CONTENT_SELECTOR, READ_POSITION_READY_ATTR } from "@/lib/community/navigation/conversation-dom-contract"
import { getNativeDesktopPlatform } from "@/lib/desktop-chrome/tauri-chrome-adapter"
import type { DesktopWindowChromeAdapter } from "@/lib/desktop-chrome/types"
import { openQuickSwitcherForNewTab } from "./use-quick-switcher-shortcut"
import {
  createDesktopCloseTabDeduper,
  hasOpenBlockingModal,
  useDesktopTabShortcuts,
} from "./use-desktop-tab-shortcuts"

function readSeqParam(href: string): number | undefined {
  const query = href.split("#", 1)[0]?.split("?")[1]
  return query ? parsePositiveSeqParam(new URLSearchParams(query).get("seq")) : undefined
}

function withSeqParam(href: string, seq: number): string {
  const [withoutHash = href, hash] = href.split("#", 2)
  const [pathname = withoutHash, search = ""] = withoutHash.split("?", 2)
  const params = new URLSearchParams(search)
  params.set("seq", String(seq))
  return `${pathname}?${params.toString()}${hash !== undefined ? `#${hash}` : ""}`
}

function cappedTabToastMessage(accountId: string, tabs: readonly DesktopTab[], action: "open" | "reopen"): string {
  const hasGuarded = tabs.some(tab => !tab.pinned && isDesktopPaneGuarded(desktopSlotId(accountId, tab.id)))
  if (hasGuarded) {
    return action === "open"
      ? m.community_shell_tabs_cap_guarded_open()
      : m.community_shell_tabs_cap_guarded_reopen()
  }
  return action === "open"
    ? m.community_shell_tabs_cap_open()
    : m.community_shell_tabs_cap_reopen()
}

function captureActiveConversationAnchor(
  registry: ReturnType<typeof useOptionalCommunityDbRegistry>,
  tabId: string,
  channelId: string,
): number | null | undefined {
  if (typeof document === "undefined" || !registry) return undefined
  const main = document.getElementById("community-main-content")
  const primary = Array.from(main?.querySelectorAll("[data-desktop-primary]") ?? [])
    .find(element => !element.closest("[hidden]")) ?? (tabId === DESKTOP_HOME_ID ? main : null)
  const viewport = Array.from(primary?.querySelectorAll<HTMLElement>(
    '[data-alook="message-stream"] [data-slot="scroll-area-viewport"]',
  ) ?? []).find(el => !el.closest("[data-desktop-side-pane]") && !el.closest("[hidden]")) ?? null
  if (!viewport || !viewport.clientHeight || viewport.getAttribute("aria-busy") === "true") return undefined
  const content = viewport.querySelector<HTMLElement>(MESSAGE_LIST_CONTENT_SELECTOR)
  if (content?.getAttribute(READ_POSITION_READY_ATTR) === "false") return undefined
  if (content?.getAttribute(FOLLOWING_TAIL_ATTR) === "true") return null
  if (viewport.scrollHeight <= viewport.clientHeight + 1) return null
  const capsule = Number(viewport.dataset.composerOcclusion ?? "0")
  const safeCapsule = Number.isFinite(capsule) && capsule > 0 ? capsule : 0
  if (viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop - safeCapsule <= CONVERSATION_TAIL_SPACE_PX) return null

  const viewportRect = viewport.getBoundingClientRect()
  for (const row of viewport.querySelectorAll<HTMLElement>("[data-msg-id]")) {
    const rect = row.getBoundingClientRect()
    if (rect.bottom > viewportRect.top && rect.top < viewportRect.top + viewport.clientHeight - safeCapsule) {
      const msg = row.dataset.msgId ? registry.collections.messages.get(row.dataset.msgId) : undefined
      if (msg?.channelId === channelId && typeof msg.seq === "number" && msg.seq > 0) return msg.seq
    }
  }
  return undefined
}

function resolveHintsForRoute(
  pathname: string,
  registry: ReturnType<typeof useOptionalCommunityDbRegistry>,
): TabRouteHints | undefined {
  if (!registry) return undefined
  const preliminary = normalizeTabRouteKey(pathname)
  const channelId = preliminary?.entity.type === "server-channel" ? preliminary.entity.channelId
    : preliminary?.entity.type === "dm" ? preliminary.entity.dmId : null
  const channel = channelId ? registry.collections.channels.get(channelId) : undefined
  if (!channel) return undefined
  const parent = channel.parentChannelId ? registry.collections.channels.get(channel.parentChannelId) : undefined
  return {
    channelType: channel.type === "text" || channel.type === "forum" || channel.type === "thread"
      || channel.type === "dm" || channel.type === "group_dm"
      ? channel.type : undefined,
    parentChannelType: parent?.type === "text" || parent?.type === "forum" || parent?.type === "dm" || parent?.type === "group_dm"
      ? parent.type : undefined,
  }
}

export function useDesktopTabs({
  accountId,
  frameHref,
  frameTabId = null,
  enabled,
  adapter,
  onNavigate,
  onBridgeChange,
}: {
  accountId: string
  frameHref: string
  frameTabId?: string | null
  enabled: boolean
  adapter: DesktopWindowChromeAdapter
  onNavigate: (href: string, slot: DesktopHistorySlot | null) => void
  onBridgeChange?: (bridge: DesktopTabNavigationBridge | null) => void
}) {
  const registry = useOptionalCommunityDbRegistry()
  const newTabRef = useRef<HTMLButtonElement>(null)
  const createOwner = () => createDesktopTabsStore(accountId, frameHref, {
    canRemove: id => mayRemoveDesktopPane(desktopSlotId(accountId, id)),
    canEvict: id => !isDesktopPaneGuarded(desktopSlotId(accountId, id)),
  })
  const [{ owner, ownerAccountId }, setOwnerState] = useState(() => ({ ownerAccountId: accountId, owner: createOwner() }))
  let activeOwner = owner
  if (ownerAccountId !== accountId) {
    activeOwner = createOwner()
    setOwnerState({ ownerAccountId: accountId, owner: activeOwner })
  }

  const state: DesktopTabsState = useSelector(activeOwner.store, current => current)
  const liveOwner = useRef<typeof activeOwner | null>(null)
  const queuedSeq = useRef(new Map<string, { routeKey: string; seq: number }>())
  const silentRestoreRef = useRef<{ tabId: string; routeKey: string; anchorSeq: number } | null>(null)
  const lastSynced = useRef<{ href: string; tabId: string } | null>(null)

  useLayoutEffect(() => {
    if (!enabled) return
    liveOwner.current = activeOwner
    const queue = queuedSeq.current
    return () => { liveOwner.current = null; queue.clear(); silentRestoreRef.current = null; lastSynced.current = null }
  }, [activeOwner, enabled])

  const togglePin = useCallback((tabId: string) => {
    if (liveOwner.current === activeOwner) activeOwner.dispatch({ type: "toggle-pin", tabId })
  }, [activeOwner])

  const ownsTab = useCallback((tabId: string, href: string) => {
    const key = normalizeTabRouteKey(href)?.routeKey
    return activeOwner.store.state.tabs.some(tab => tab.id === tabId && tab.routeKey === key)
  }, [activeOwner])

  const captureOutgoingAnchor = useCallback(() => {
    const cur = activeOwner.store.state
    const tab = cur.activeTabId === DESKTOP_HOME_ID ? cur.home : cur.tabs.find(t => t.id === cur.activeTabId)
    if (!tab || registry?.accountId !== cur.accountId) return
    const target = normalizeTabRouteKey(tab.routeKey, "", resolveHintsForRoute(tab.routeKey, registry))
    const channelId = target?.supportsAnchorSeq
      ? (target.entity.type === "dm" ? target.entity.dmId : target.entity.type === "server-channel" ? target.entity.channelId : null)
      : null
    if (!channelId) return
    const anchorSeq = captureActiveConversationAnchor(registry, tab.id, channelId)
    if (anchorSeq !== undefined) activeOwner.dispatch({ type: "record-anchor-seq", tabId: tab.id, anchorSeq })
  }, [activeOwner, registry])

  const prepareRestore = useCallback((tab: DesktopTab, explicitSeq?: number) => {
    const target = normalizeTabRouteKey(tab.routeKey, "", resolveHintsForRoute(tab.routeKey, registry))
    silentRestoreRef.current = !explicitSeq && target?.supportsAnchorSeq && tab.anchorSeq
      ? { tabId: tab.id, routeKey: tab.routeKey, anchorSeq: tab.anchorSeq }
      : null
  }, [registry])

  useLayoutEffect(() => {
    if (!enabled) return
    const onPop = () => {
      if (liveOwner.current !== activeOwner) return
      const slot = window.history.state?.alookDesktopSlot
      if (slot && slot.accountId !== accountId) return
      const href = window.location.pathname + window.location.search
      const cur = activeOwner.store.state
      const tab = !slot ? cur.home : cur.tabs.find(item => item.id === slot.tabId)
      silentRestoreRef.current = null
      if (cur.activeTabId !== tab?.id) captureOutgoingAnchor()
      if (!tab || cur.activeTabId === tab.id || tab.routeKey !== normalizeTabRouteKey(href)?.routeKey) return
      prepareRestore(tab, readSeqParam(href))
      activeOwner.dispatch({ type: "sync-route", tabId: tab.id, pathname: href, now: Date.now(), hints: resolveHintsForRoute(href, registry) })
      lastSynced.current = { href, tabId: tab.id }
    }
    window.addEventListener("popstate", onPop, true)
    return () => window.removeEventListener("popstate", onPop, true)
  }, [accountId, activeOwner, captureOutgoingAnchor, enabled, prepareRestore, registry])

  const navigateToTab = useCallback((tab: DesktopTab, explicitSeq?: number) => {
    if (liveOwner.current !== activeOwner) return
    const queued = queuedSeq.current.get(tab.id)
    queuedSeq.current.delete(tab.id)
    const seq = explicitSeq ?? (queued?.routeKey === tab.routeKey ? queued.seq : undefined)
    prepareRestore(tab, seq)
    const href = seq == null ? tab.lastHref : withSeqParam(tab.lastHref, seq)
    const target = normalizeTabRouteKey(href)
    const matchId = target?.entity.type === "server-channel" ? target.entity.channelId
      : target?.entity.type === "dm" ? target.entity.dmId
      : undefined
    if (matchId) {
      startChannelSwitchTimer(registry?.queryClient, "desktop_tab", matchId, {
        kind: target?.entity.type === "dm" ? "dm" : undefined,
        registry,
      })
    }
    lastSynced.current = { href, tabId: tab.id }
    onNavigate(href, tab.id === DESKTOP_HOME_ID ? null : { accountId, tabId: tab.id })
  }, [accountId, activeOwner, onNavigate, prepareRestore, registry])

  useLayoutEffect(() => {
    if (!enabled) return
    const tabId = frameTabId ?? DESKTOP_HOME_ID
    if (lastSynced.current?.href === frameHref && lastSynced.current.tabId === tabId) return
    const initial = !lastSynced.current
    lastSynced.current = { href: frameHref, tabId }
    const hints = resolveHintsForRoute(frameHref, registry)
    const normalized = normalizeTabRouteKey(frameHref, undefined, hints)
    const explicitSeq = readSeqParam(frameHref)
    if (explicitSeq || normalized?.routeKey !== silentRestoreRef.current?.routeKey || tabId !== silentRestoreRef.current?.tabId) {
      silentRestoreRef.current = null
    }
    const { activatedTab } = activeOwner.dispatch({ type: "sync-route", tabId, pathname: frameHref, hints, now: Date.now() })
    if (initial && activatedTab?.id === tabId) prepareRestore(activatedTab, explicitSeq)
  }, [activeOwner, enabled, frameHref, frameTabId, prepareRestore, registry])

  const selectTab = useCallback((tabId: string) => {
    if (liveOwner.current !== activeOwner || activeOwner.store.state.activeTabId === tabId) return
    captureOutgoingAnchor()
    const transition = activeOwner.dispatch({ type: "activate-tab", tabId, now: Date.now() })
    if (transition.activatedTab) navigateToTab(transition.activatedTab)
  }, [activeOwner, captureOutgoingAnchor, navigateToTab])

  const selectHome = useCallback(() => selectTab(DESKTOP_HOME_ID), [selectTab])

  const closeTab = useCallback((tabId: string, options?: { force?: boolean }) => {
    if (liveOwner.current !== activeOwner) return
    if (activeOwner.store.state.activeTabId === tabId) captureOutgoingAnchor()
    const transition = activeOwner.dispatch({ type: "close-tab", tabId, force: options?.force, now: Date.now() })
    if (transition.shouldCloseWindow) {
      if (!options?.force && !mayRemoveDesktopPane(desktopSlotId(accountId, DESKTOP_HOME_ID))) return
      void adapter.windowActions.close()
      return
    }
    if (transition.activatedTab) navigateToTab(transition.activatedTab)
  }, [accountId, activeOwner, adapter.windowActions, captureOutgoingAnchor, navigateToTab])

  const closeActiveTab = useCallback((options?: { force?: boolean }) => {
    closeTab(activeOwner.store.state.activeTabId, options)
  }, [activeOwner, closeTab])

  const closeOtherTabs = useCallback((keepTabId: string) => {
    if (liveOwner.current !== activeOwner) return
    captureOutgoingAnchor()
    const transition = activeOwner.dispatch({ type: "close-other-tabs", keepTabId, now: Date.now() })
    if (transition.activatedTab) navigateToTab(transition.activatedTab)
  }, [activeOwner, captureOutgoingAnchor, navigateToTab])

  const closeTabsToRight = useCallback((fromTabId: string) => {
    if (liveOwner.current !== activeOwner) return
    captureOutgoingAnchor()
    const transition = activeOwner.dispatch({ type: "close-tabs-to-right", fromTabId, now: Date.now() })
    if (transition.activatedTab) navigateToTab(transition.activatedTab)
  }, [activeOwner, captureOutgoingAnchor, navigateToTab])

  const reopenClosedTab = useCallback(() => {
    if (liveOwner.current !== activeOwner) return
    captureOutgoingAnchor()
    const transition = activeOwner.dispatch({ type: "reopen-closed-tab", now: Date.now() })
    if (transition.capped) { toast(cappedTabToastMessage(accountId, activeOwner.store.state.tabs, "reopen")); return }
    if (transition.activatedTab) navigateToTab(transition.activatedTab)
  }, [accountId, activeOwner, captureOutgoingAnchor, navigateToTab])

  const openInTab = useCallback((href: string, options?: { activate?: boolean }) => {
    if (liveOwner.current !== activeOwner) return false
    const activate = options?.activate ?? false
    const hints = resolveHintsForRoute(href, registry)
    const target = normalizeTabRouteKey(href, undefined, hints)
    if (!target) return false
    const current = activeOwner.store.state
    const existing = current.tabs.find(tab => tab.routeKey === target.routeKey)
    const allPinned = current.tabs.length >= DESKTOP_TABS_MAX_COUNT && current.tabs.every(tab => tab.pinned)
    if (activate && existing?.id !== current.activeTabId && (existing || !allPinned)) captureOutgoingAnchor()
    const transition = activeOwner.dispatch({ type: "open-tab", pathname: href, hints, activate, now: Date.now() })
    if (transition.capped) { toast(cappedTabToastMessage(accountId, current.tabs, "open")); return false }
    const tab = transition.state.tabs.find(item => item.routeKey === target.routeKey)
    if (!tab) return false
    const seq = readSeqParam(href)
    for (const id of queuedSeq.current.keys()) {
      if (!transition.state.tabs.some(item => item.id === id)) queuedSeq.current.delete(id)
    }
    if (activate) {
      if (current.activeTabId !== tab.id || seq !== undefined || existing?.lastHref !== tab.lastHref) navigateToTab(tab, seq)
    } else if (seq !== undefined) {
      queuedSeq.current.set(tab.id, { routeKey: tab.routeKey, seq })
    }
    return true
  }, [accountId, activeOwner, captureOutgoingAnchor, navigateToTab, registry])

  const openNewTab = useCallback(() => {
    if (liveOwner.current !== activeOwner) return
    newTabRef.current?.focus({ preventScroll: true })
    openQuickSwitcherForNewTab()
  }, [activeOwner])

  const activateIndex = useCallback((indexOneBased: number) => {
    if (liveOwner.current !== activeOwner) return
    const previous = activeOwner.store.state.activeTabId
    captureOutgoingAnchor()
    const transition = activeOwner.dispatch({ type: "activate-index", indexOneBased, now: Date.now() })
    if (transition.activatedTab && transition.activatedTab.id !== previous) navigateToTab(transition.activatedTab)
  }, [activeOwner, captureOutgoingAnchor, navigateToTab])

  const cycleTab = useCallback((direction: 1 | -1) => {
    if (liveOwner.current !== activeOwner) return
    captureOutgoingAnchor()
    const transition = activeOwner.dispatch({ type: "cycle-tab", direction, now: Date.now() })
    if (transition.activatedTab) navigateToTab(transition.activatedTab)
  }, [activeOwner, captureOutgoingAnchor, navigateToTab])

  const peekSilentRestoreAnchorSeq = useCallback((routeKey: string) => {
    const pending = silentRestoreRef.current
    return liveOwner.current === activeOwner && pending?.routeKey === routeKey && pending.tabId === activeOwner.store.state.activeTabId
      ? pending.anchorSeq : null
  }, [activeOwner])

  const clearSilentRestoreAnchorSeq = useCallback((routeKey: string) => {
    if (liveOwner.current === activeOwner && silentRestoreRef.current?.routeKey === routeKey && silentRestoreRef.current.tabId === activeOwner.store.state.activeTabId) {
      silentRestoreRef.current = null
    }
  }, [activeOwner])

  const platform = getNativeDesktopPlatform()
  const shouldHandleCloseTab = useMemo(() => createDesktopCloseTabDeduper(platform), [platform])

  const closeFocusedShortcutTarget = useCallback(() => {
    if (!tryCloseFocusedDesktopSidePane()) closeActiveTab()
  }, [closeActiveTab])
  const closeFromNativeShortcut = useCallback(() => {
    if (hasOpenBlockingModal() || !shouldHandleCloseTab("native")) return
    closeFocusedShortcutTarget()
  }, [closeFocusedShortcutTarget, shouldHandleCloseTab])
  const closeFromKeydownShortcut = useCallback(() => {
    if (!shouldHandleCloseTab("keydown")) return
    closeFocusedShortcutTarget()
  }, [closeFocusedShortcutTarget, shouldHandleCloseTab])
  useEffect(() => {
    if (!enabled) return
    return adapter.onNativeCloseTabRequest(closeFromNativeShortcut)
  }, [adapter, closeFromNativeShortcut, enabled])

  const shortcutHandlers = useMemo(() => ({
    onNewTab: openNewTab, onCloseTab: closeFromKeydownShortcut, onReopenClosedTab: reopenClosedTab,
    onActivateIndex: activateIndex, onCycleTab: cycleTab,
  }), [activateIndex, closeFromKeydownShortcut, cycleTab, openNewTab, reopenClosedTab])

  useDesktopTabShortcuts({ enabled, platform, handlers: shortcutHandlers })

  const focusedSlots = useSelector(
    activeOwner.store,
    cur => cur.tabs.map(tab => ({ slotId: desktopSlotId(accountId, tab.id), routeKey: tab.routeKey })),
    {
      compare: (a, b) => a.length === b.length && a.every((slot, i) => slot.slotId === b[i]!.slotId && slot.routeKey === b[i]!.routeKey),
    },
  )

  const bridge: DesktopTabNavigationBridge = useMemo(() => ({
    accountId, focusedSlots, ownsTab, selectHome, openInTab, closeTab, closeActiveTab, openNewTab, reopenClosedTab,
    peekSilentRestoreAnchorSeq, clearSilentRestoreAnchorSeq,
  }), [
    accountId, focusedSlots, ownsTab, selectHome, openInTab, closeTab, closeActiveTab, openNewTab, reopenClosedTab,
    peekSilentRestoreAnchorSeq, clearSilentRestoreAnchorSeq,
  ])

  const onBridgeChangeRef = useRef(onBridgeChange)
  useLayoutEffect(() => { onBridgeChangeRef.current = onBridgeChange }, [onBridgeChange])

  useEffect(() => {
    if (!onBridgeChange) return
    onBridgeChange(enabled ? bridge : null)
  }, [bridge, enabled, onBridgeChange])

  useEffect(() => () => { onBridgeChangeRef.current?.(null) }, [])

  return {
    state, bridge, canOpenNewTab: enabled, newTabRef,
    selectHome, selectTab, closeTab, closeOtherTabs, closeTabsToRight, reopenClosedTab, openNewTab, togglePin,
  }
}
