"use client"

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react"
import {
  community_shell_tabs_close_guard_toast,
} from "#paraglide/messages/community_shell_tabs_close_guard_toast"
import { toast } from "sonner"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import type { CommunityRuntime } from "@/stores/community/runtime"
import type { ForwardedMessagesPreviewTarget } from "@/stores/community"
import type { DesktopPaneQuoteSource } from "@/lib/community/messages/sidepane-selection-quote"
import { communityScopeAllowsAccess } from "@/stores/community/ws-store"

const WIDE_PX = 681, DEFAULT_MAX_PANE_PX = 640, MIN_PRIMARY_PX = 320, EXIT_MS = 120
const WIDTH_KEY = "community:desktopSidePaneWidth:v1"
export const MIN_PANE_PX = 360

export type DesktopPaneIcon =
  | "doc" | "slides" | "page" | "game" | "code" | "table"
  | "file" | "html" | "forwarded" | "message" | "diagram" | "tasks"
export type DesktopPaneScope = { serverId?: string | null; channelId?: string; parentChannelId?: string | null }
export type DesktopPaneContent = {
  key: `attachment:${string}` | `page:${string}` | `message:${string}` | `block:${string}` | `task:${string}`
  title: string
  icon?: DesktopPaneIcon
  scope?: DesktopPaneScope
  quoteSource?: DesktopPaneQuoteSource
  body?: ReactNode | ((close: () => void) => ReactNode)
  forwarded?: ForwardedMessagesPreviewTarget
}
export type DesktopPaneItem = { active: boolean; close: () => void; guard: (saving: boolean) => () => void }

export const DesktopPaneContext = createContext<((content: DesktopPaneContent) => void) | null>(null)
export const DesktopPaneItemContext = createContext<DesktopPaneItem | null>(null)
export const useOpenDesktopPane = () => useContext(DesktopPaneContext)
export const useDesktopPaneItem = () => useContext(DesktopPaneItemContext)

export function readRuntimeDesktopPaneScope(runtime: CommunityRuntime | null | undefined): DesktopPaneScope | undefined {
  const ui = runtime?.ui.get()
  return ui && (ui.currentServerId || ui.currentChannelId)
    ? { serverId: ui.currentServerId, channelId: ui.currentChannelId ?? undefined }
    : undefined
}

export function isEventInDesktopSidePane(event: { target: EventTarget | null }): boolean {
  return Boolean(
    (event.target instanceof Element && event.target.closest("[data-desktop-side-pane]"))
    || (typeof document !== "undefined" && document.activeElement instanceof Element && document.activeElement.closest("[data-desktop-side-pane]")),
  )
}

export function useDesktopPaneGuard(dirty: boolean, saving = false) {
  const item = useDesktopPaneItem()
  useLayoutEffect(() => { if (item && (dirty || saving)) return item.guard(saving) }, [item, dirty, saving])
}

export function useDesktopPaneRequest(
  openPane: ((content: DesktopPaneContent) => void) | null,
  requestKey: string | null,
  build: () => DesktopPaneContent,
  onHandled?: () => void,
) {
  const handled = useRef<string | null>(null)
  const latest = useLatestRef({ build, onHandled })
  useLayoutEffect(() => {
    if (!requestKey) { handled.current = null; return }
    if (!openPane || handled.current === requestKey) return
    handled.current = requestKey; openPane(latest.current.build()); latest.current.onHandled?.()
  }, [latest, openPane, requestKey])
}

export const readPaneWidth = () => {
  try { const n = typeof localStorage === "undefined" ? NaN : Number(localStorage.getItem(WIDTH_KEY)); return Number.isFinite(n) && n >= MIN_PANE_PX ? n : null } catch { return null }
}
export const writePaneWidth = (w: number | null) => {
  if (w !== null && Number.isFinite(w) && w >= MIN_PANE_PX) try { if (typeof localStorage !== "undefined") localStorage.setItem(WIDTH_KEY, String(Math.round(w))) } catch {}
}
export const maxPaneWidth = (w: number) =>
  !Number.isFinite(w) || w <= 0 ? 800 : Math.max(MIN_PANE_PX, Math.min(Math.floor(w * 0.7), Math.floor(w) - MIN_PRIMARY_PX))
export const defaultPaneWidth = (w: number) =>
  !Number.isFinite(w) || w <= 0 ? undefined : Math.max(MIN_PANE_PX, Math.min(Math.round(w * 0.44), DEFAULT_MAX_PANE_PX, maxPaneWidth(w)))

export function useDesktopPaneGeometry(hostRef: RefObject<HTMLDivElement | null>, enabled = true) {
  const [geometry, setGeometry] = useState({ wide: false, containerWidth: 0 })
  useLayoutEffect(() => {
    const element = enabled ? hostRef.current : null
    if (!element) { setGeometry(prev => (prev.wide || prev.containerWidth ? { wide: false, containerWidth: 0 } : prev)); return }
    const update = (w: number) => {
      if (w <= 0 || (typeof document !== "undefined" && document.fullscreenElement)) return
      const rounded = Math.round(w), wide = w >= WIDE_PX
      setGeometry(prev => (prev.wide === wide && prev.containerWidth === rounded ? prev : { wide, containerWidth: rounded }))
    }
    update(element.getBoundingClientRect().width)
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(([entry]) => { if (entry) update(entry.contentRect.width) })
    observer.observe(element); return () => observer.disconnect()
  }, [enabled, hostRef])
  return enabled ? geometry : { wide: false, containerWidth: 0 }
}

function findVisiblePaneComposer(pane: HTMLElement): HTMLElement | null {
  const panels = pane.querySelectorAll<HTMLElement>('[role="tabpanel"]:not([hidden])')
  for (const panel of panels) {
    const composer = panel.querySelector<HTMLElement>('[contenteditable="true"]')
    if (composer && !composer.closest("[hidden], [inert]")) return composer
  }
  return null
}

function schedulePaneFocus(hostRef: RefObject<HTMLDivElement | null>, paneRef: RefObject<HTMLDivElement | null>, triggerRef: RefObject<WeakRef<HTMLElement> | null>, mode: "enter" | "restore") {
  return requestAnimationFrame(() => {
    const root = hostRef.current; if (!root?.getClientRects().length) return
    if (mode === "enter") {
      const pane = paneRef.current
      if (pane && !pane.contains(document.activeElement)) {
        const target =
          findVisiblePaneComposer(pane)
          ?? pane.querySelector<HTMLElement>('[aria-selected="true"][role="tab"]')
          ?? pane
        target.focus({ preventScroll: true })
      }
      return
    }
    const trigger = triggerRef.current?.deref()
    triggerRef.current = null
    const target = trigger?.isConnected && trigger.getClientRects().length ? trigger : root.querySelector<HTMLElement>('[data-desktop-primary] [contenteditable="true"]')
    target?.focus({ preventScroll: true })
  })
}

export function useDesktopPaneFocus(hostRef: RefObject<HTMLDivElement | null>, paneRef: RefObject<HTMLDivElement | null>, triggerRef: RefObject<WeakRef<HTMLElement> | null>, dep: unknown) {
  const pendingRef = useRef<"enter" | "restore" | null>(null)
  const requestFocus = useCallback((mode: "enter" | "restore") => { pendingRef.current = mode }, [])
  useEffect(() => {
    const mode = pendingRef.current; if (!mode) return
    pendingRef.current = null
    const frame = schedulePaneFocus(hostRef, paneRef, triggerRef, mode)
    return () => cancelAnimationFrame(frame)
  }, [dep, hostRef, paneRef, triggerRef])
  return requestFocus
}

export function useDesktopPaneExit<T>(paneRef: RefObject<HTMLDivElement | null>) {
  const [exiting, setExiting] = useState<T | null>(null)
  const timer = useRef<number | null>(null)
  const clear = useCallback(() => {
    if (timer.current !== null) { window.clearTimeout(timer.current); timer.current = null }
    setExiting(null)
  }, [])
  const beginExit = useCallback((snapshot: T) => {
    const canAnimate = typeof window !== "undefined" && typeof window.matchMedia === "function"
      && !window.matchMedia("(prefers-reduced-motion: reduce)").matches && (paneRef.current?.getBoundingClientRect().width ?? 0) > 0
    if (!canAnimate) { clear(); return }
    if (timer.current !== null) window.clearTimeout(timer.current)
    setExiting(snapshot)
    timer.current = window.setTimeout(() => { timer.current = null; setExiting(null) }, EXIT_MS + 40)
  }, [clear, paneRef])
  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current) }, [])
  return { exiting, beginExit, cancelExit: clear }
}

export function useDesktopPaneScopeEviction<T extends { key: DesktopPaneContent["key"]; scope?: DesktopPaneScope }>(
  items: readonly T[] | undefined,
  onEvict: (revokedKeys: Set<DesktopPaneContent["key"]>) => void,
) {
  const wsStore = useOptionalCommunityDbRegistry()?.runtime.ws
  const latest = useLatestRef({ items, onEvict })
  useEffect(() => {
    if (!wsStore) return
    const check = () => {
      const live = latest.current.items
      if (!live?.length) return
      const wsState = wsStore.get()
      const revoked = new Set<DesktopPaneContent["key"]>()
      for (const item of live) {
        if (item.scope && !communityScopeAllowsAccess(wsState, item.scope)) revoked.add(item.key)
      }
      if (revoked.size > 0) latest.current.onEvict(revoked)
    }
    check()
    const sub = wsStore.subscribe(check)
    return () => { sub.unsubscribe() }
  }, [latest, wsStore])
}

const guardedSlots = new Map<string, Set<symbol>>()
export function guardDesktopPane(slot: string) {
  const guards = guardedSlots.get(slot) ?? new Set<symbol>(), id = Symbol()
  guards.add(id); guardedSlots.set(slot, guards)
  return () => { guards.delete(id); if (!guards.size) guardedSlots.delete(slot) }
}
export const isDesktopPaneGuarded = (slot: string) => guardedSlots.has(slot)
export function mayRemoveDesktopPane(slot: string) {
  if (!guardedSlots.has(slot)) return true
  toast(community_shell_tabs_close_guard_toast())
  return false
}

export type DesktopPaneToggleState = { open: boolean; count: number; toggle: () => void }
const paneToggles = new Map<string, DesktopPaneToggleState>()
const paneToggleListeners = new Set<() => void>()
let paneToggleHostCount = 0
const notifyPaneToggles = () => { for (const listener of paneToggleListeners) listener() }
const subscribePaneToggles = (listener: () => void) => {
  paneToggleListeners.add(listener)
  return () => { paneToggleListeners.delete(listener) }
}
function registerDesktopPaneToggle(slot: string, state: DesktopPaneToggleState | null) {
  if (state) paneToggles.set(slot, state)
  else paneToggles.delete(slot)
  notifyPaneToggles()
  return () => {
    if (!state || paneToggles.get(slot) === state) { paneToggles.delete(slot); notifyPaneToggles() }
  }
}
export function useRegisterDesktopPaneToggle(slot: string | undefined, state: DesktopPaneToggleState | null) {
  useLayoutEffect(() => {
    if (!slot) return
    return registerDesktopPaneToggle(slot, state)
  }, [slot, state])
}
export function useDesktopPaneToggle(slot: string | null): DesktopPaneToggleState | null {
  const hasHost = Boolean(slot)
  useLayoutEffect(() => {
    if (!hasHost) return
    paneToggleHostCount += 1
    notifyPaneToggles()
    return () => { paneToggleHostCount = Math.max(0, paneToggleHostCount - 1); notifyPaneToggles() }
  }, [hasHost])
  return useSyncExternalStore(
    subscribePaneToggles,
    () => (slot ? paneToggles.get(slot) ?? null : null),
    () => null,
  )
}
const paneClosers = new Map<HTMLElement, () => boolean>()
export function useRegisterDesktopPaneClose(
  paneRef: RefObject<HTMLDivElement | null>, enabled: boolean, onClose: () => boolean,
) {
  const latest = useLatestRef(onClose)
  useLayoutEffect(() => {
    const el = enabled ? paneRef.current : null
    if (!el) return
    const close = () => latest.current()
    paneClosers.set(el, close)
    return () => { if (paneClosers.get(el) === close) paneClosers.delete(el) }
  }, [enabled, latest, paneRef])
}
export function tryCloseFocusedDesktopSidePane(): boolean {
  const el = typeof document !== "undefined" ? document.activeElement : null
  const pane = el instanceof Element ? el.closest<HTMLElement>("[data-desktop-side-pane]") : null
  return pane?.contains(el) ? (paneClosers.get(pane)?.() ?? false) : false
}
export function useHasDesktopPaneToggleHost(): boolean {
  return useSyncExternalStore(
    subscribePaneToggles,
    () => paneToggleHostCount > 0,
    () => false,
  )
}
