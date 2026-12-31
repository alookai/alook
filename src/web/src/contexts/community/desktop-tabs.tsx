"use client"

import { createContext, useCallback, useContext, useLayoutEffect, useRef, useSyncExternalStore } from "react"
import {
  community_shell_tabs_open_in_new_tab,
} from "#paraglide/messages/community_shell_tabs_open_in_new_tab"
import { ArrowUpRight } from "@/components/icons/lucide"
import { ContextMenuItem } from "@/components/ui/context-menu"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { readCommunityApplicationLocationSnapshot, subscribeCommunityApplicationLocation } from "@/lib/community/navigation/application-location"
import { channelHref, dmHref } from "@/lib/community/navigation/community-route"

export const desktopSlotId = (accountId: string, tabId: string): string => JSON.stringify([accountId, tabId])

export type DesktopTabNavigationBridge = Readonly<{
  accountId?: string
  focusedSlots?: readonly Readonly<{ slotId: string; routeKey: string }>[]
  ownsTab?: (tabId: string, href: string) => boolean
  selectHome?: () => void
  openInTab: (href: string, options?: { activate?: boolean }) => boolean
  closeTab?: (tabId: string, options?: { force?: boolean }) => void
  closeActiveTab: (options?: { force?: boolean }) => void
  openNewTab: () => void
  reopenClosedTab: () => void
  peekSilentRestoreAnchorSeq: (routeKey: string) => number | null
  clearSilentRestoreAnchorSeq: (routeKey: string) => void
}>

export const DesktopTabsActionsContext = createContext<DesktopTabNavigationBridge | null>(null)
export const DesktopSlotContext = createContext<string | null>(null)
export const useDesktopSlotId = () => useContext(DesktopSlotContext)
export const useOptionalDesktopTabActions = () => useContext(DesktopTabsActionsContext)

const noopSubscribe = () => () => {}
const noSlot = () => null

export function useDesktopHistoryTabId(accountId: string | null): string | null {
  return useSyncExternalStore(
    accountId ? subscribeCommunityApplicationLocation : noopSubscribe,
    accountId ? () => {
      const slot = readCommunityApplicationLocationSnapshot()?.desktopSlot
      return slot?.accountId === accountId ? slot.tabId : null
    } : noSlot,
    noSlot,
  )
}

export function useFocusedMessageNavigation() {
  const slot = useDesktopSlotId()
  const frame = useContext(CommunityRouteContext)
  const openInTab = useOptionalDesktopTabActions()?.openInTab
  const open = useCallback((serverId: string | null, channelId: string, seq?: number) => {
    const path = serverId ? channelHref(serverId, channelId) : dmHref(channelId)
    return openInTab?.(seq === undefined ? path : `${path}?seq=${seq}`, { activate: true }) ?? false
  }, [openInTab])
  return slot !== null && frame?.breakpoint !== "mobile" ? open : undefined
}

function revealActiveTab(list: HTMLDivElement) {
  const active = list.querySelector<HTMLElement>('[data-active="true"]')
  if (!active || !list.clientWidth) return
  const outer = list.getBoundingClientRect()
  const tab = active.getBoundingClientRect()
  if (tab.left < outer.left) list.scrollLeft += tab.left - outer.left
  else if (tab.right > outer.right) list.scrollLeft += tab.right - outer.right
}

export function OpenInNewTabMenuItem({ href }: { href?: string }) {
  const openInTab = useOptionalDesktopTabActions()?.openInTab
  if (!openInTab || !href) return null
  return (
    <ContextMenuItem onClick={() => openInTab(href, { activate: true })}>
      <ArrowUpRight className="size-4" />
      <span>{community_shell_tabs_open_in_new_tab()}</span>
    </ContextMenuItem>
  )
}

export function useTabStrip(activeKey: string | null) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const list = ref.current
    if (!list) return
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || list.scrollWidth <= list.clientWidth || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return
      event.preventDefault()
      list.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? list.clientWidth : 1)
    }
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => revealActiveTab(list))
    observer?.observe(list)
    list.addEventListener("wheel", wheel, { passive: false })
    return () => { observer?.disconnect(); list.removeEventListener("wheel", wheel) }
  }, [])
  useLayoutEffect(() => { if (ref.current && activeKey !== null) revealActiveTab(ref.current) }, [activeKey])
  return ref
}
