"use client"

import {
  memo,
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
  type RefObject,
} from "react"
import { community_shell_tabs_close_named } from "#paraglide/messages/community_shell_tabs_close_named"
import { community_shell_tabs_collapse_panel } from "#paraglide/messages/community_shell_tabs_collapse_panel"
import { community_shell_tabs_expand_side_panel } from "#paraglide/messages/community_shell_tabs_expand_side_panel"
import { community_shell_tabs_panel_aria } from "#paraglide/messages/community_shell_tabs_panel_aria"
import { community_shell_tabs_resize_panel_aria } from "#paraglide/messages/community_shell_tabs_resize_panel_aria"
import {
  community_shell_tabs_save_or_close_panel,
} from "#paraglide/messages/community_shell_tabs_save_or_close_panel"
import { community_shell_tabs_side_panel_aria } from "#paraglide/messages/community_shell_tabs_side_panel_aria"
import { errors_lazy_target_forwarded_messages } from "#paraglide/messages/errors_lazy_target_forwarded_messages"
import { isImeConfirming } from "@/lib/ime"
import { PanelRight, PanelRightClose } from "lucide-react"
import { toast } from "sonner"
import {
  ClipboardCheck, Code2Icon, File, FileSpreadsheet, FileText, Gamepad2,
  Globe, MessageSquare, MessagesSquare, Network, Presentation, X,
} from "@/components/icons/lucide"
import { IconButton } from "@/components/ui/icon-button"
import { UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import {
  defaultPaneWidth, DesktopPaneContext, DesktopPaneItemContext, guardDesktopPane, maxPaneWidth, MIN_PANE_PX, readPaneWidth, readRuntimeDesktopPaneScope,
  useDesktopPaneExit, useDesktopPaneFocus, useDesktopPaneGeometry, useDesktopPaneScopeEviction,
  useHasDesktopPaneToggleHost, useRegisterDesktopPaneClose, useRegisterDesktopPaneToggle, writePaneWidth,
  type DesktopPaneContent, type DesktopPaneIcon, type DesktopPaneToggleState,
} from "@/contexts/community/desktop-pane-context"
import { DesktopSlotContext, useTabStrip } from "@/contexts/community/desktop-tabs"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { MessageSelectionQuoteHostContext } from "@/hooks/community/use-message-selection-quote"
import { useSidepaneSelectionQuote } from "@/hooks/community/use-sidepane-selection-quote"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { cn } from "@/lib/utils"
import { useUiHandlers, type ForwardedMessagesPreviewTarget } from "@/stores/community"
import { SelectionQuotePill } from "../../messages/message-selection-quote-overlay"
import styles from "./desktop-tab-bar.module.css"

const LazyForwardedSheet = createPreloadableLazy(
  () => import("../../messages/forwarded-messages-sheet").then(module => module.ForwardedMessagesSheet),
  undefined,
  { stage: "forwarded messages", displayLabel: errors_lazy_target_forwarded_messages },
).Component

function ForwardedPane({ target, close }: { target: ForwardedMessagesPreviewTarget; close: () => void }) {
  const ui = useUiHandlers()
  return (
    <LazyForwardedSheet
      embedded
      open
      target={target}
      onOpenChange={next => { if (!next) close() }}
      onOpenProfile={ui.openProfile}
      onPreviewImage={ui.previewImage}
      onPreviewAttachment={ui.previewAttachment}
      onOpenPage={ui.openPage}
    />
  )
}

const MAX_PANE_ITEMS = 6
type Key = DesktopPaneContent["key"]
type PaneEntry = DesktopPaneContent & { instance: symbol }
type PaneTabEntry = DesktopPaneContent & { instance?: symbol }
type Panel = { items: PaneEntry[]; active: Key }

const PANE_ICONS: Record<DesktopPaneIcon, ComponentType<{ className?: string }>> = {
  doc: FileText, slides: Presentation, page: Globe, game: Gamepad2, html: Globe, code: Code2Icon,
  table: FileSpreadsheet, file: File, forwarded: MessagesSquare, message: MessageSquare,
  diagram: Network, tasks: ClipboardCheck,
}

function PaneItemHost({ item, active, slotId, paneRef, onClose, onCloseKey, onGuard }: {
  item: PaneTabEntry
  active: boolean
  slotId?: string
  paneRef?: RefObject<HTMLDivElement | null>
  onClose?: (instance: symbol) => void
  onCloseKey: (key: Key) => void
  onGuard: (key: Key, saving: boolean) => () => void
}) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const hoverCapable = useHoverCapable()
  const close = useCallback(() => {
    if (onClose && item.instance) onClose(item.instance)
    else onCloseKey(item.key)
  }, [item.instance, item.key, onClose, onCloseKey])
  const guard = useCallback((saving: boolean) => onGuard(item.key, saving), [onGuard, item.key])
  const ctx = useMemo(() => ({ active, close, guard }), [active, close, guard])
  const sidepaneQuote = useSidepaneSelectionQuote({
    containerRef: bodyRef,
    boundaryRef: paneRef,
    active,
    slotId: slotId ?? null,
    quoteSource: item.quoteSource,
    hoverCapable,
  })
  return (
    <ConversationActivityContext value={active}>
      <DesktopSlotContext value={slotId ?? null}>
        <DesktopPaneItemContext value={ctx}>
          <MessageSelectionQuoteHostContext value={sidepaneQuote.iframeSelectionHost}>
            <div ref={bodyRef} className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {item.forwarded
                ? <ForwardedPane target={item.forwarded} close={close} />
                : typeof item.body === "function" ? item.body(close) : item.body}
            </div>
            {sidepaneQuote.selectionQuote && (
              <SelectionQuotePill
                quote={sidepaneQuote.selectionQuote}
                hoverCapable={hoverCapable}
                onQuote={sidepaneQuote.quoteSelection}
              />
            )}
          </MessageSelectionQuoteHostContext>
        </DesktopPaneItemContext>
      </DesktopSlotContext>
    </ConversationActivityContext>
  )
}

export function DesktopPaneTabs({
  items, active, select, close, closeInstance, onCollapse, parentActive = true, slotId, paneRef, guard,
}: {
  parentActive?: boolean
  slotId?: string
  paneRef?: RefObject<HTMLDivElement | null>
  guard: (key: Key, saving: boolean) => () => void
  items: PaneTabEntry[]
  active: Key
  select: (key: Key) => void
  close: (key: Key) => void
  closeInstance?: (instance: symbol) => void
  onCollapse?: () => void
}) {
  const id = useId(), strip = useTabStrip(active), multi = items.length > 1
  return (
    <>
      <div data-slot="desktop-pane-header" className="flex h-12 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2.5 select-none">
        <div
          ref={strip}
          role="tablist"
          aria-label={community_shell_tabs_panel_aria()}
          className="flex h-full min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden scrollbar-none"
        >
          {items.map((item, index) => {
            const isActive = active === item.key
            const Icon = PANE_ICONS[item.icon ?? "file"]
            return (
              <div key={item.key} data-slot="desktop-pane-tab" data-closable="true" data-active={isActive ? "true" : "false"} role="presentation"
                className={multi ? cn(styles.tabSlot, "group/tab") : "group/tab relative flex h-7 max-w-full min-w-0 items-center rounded-md border-0 bg-transparent text-foreground transition-colors duration-150"}>
                <button type="button" role="tab" id={id + "tab" + index} title={item.title} aria-controls={id + "body" + index} aria-selected={isActive} tabIndex={isActive ? 0 : -1}
                  className={cn("flex h-full w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md pl-2 pr-7 text-left text-xs outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    multi ? (isActive ? "font-medium text-foreground" : "font-normal text-muted-foreground group-hover/tab:text-foreground") : "text-sm font-medium text-foreground")}
                  onClick={() => select(item.key)}
                  onMouseDown={e => { if (e.button === 1) e.preventDefault() }}
                  onAuxClick={e => { if (e.button === 1) { e.preventDefault(); close(item.key) } }}
                  onKeyDown={e => {
                    if (e.key === "Delete") { e.preventDefault(); close(item.key); return }
                    const next = e.key === "ArrowLeft" ? (index + items.length - 1) % items.length : e.key === "ArrowRight" ? (index + 1) % items.length
                      : e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : null
                    if (next === null) return
                    e.preventDefault(); select(items[next]!.key); strip.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus()
                  }}>
                  <Icon className={cn("size-3.5 shrink-0", isActive ? "text-foreground/75" : "text-muted-foreground/75 group-hover/tab:text-foreground")} aria-hidden="true" />
                  <span className="truncate">{item.title}</span>
                </button>
                <span className={styles.tabCloseWrap}>
                  <IconButton
                    tooltip={community_shell_tabs_close_named({ name: item.title })}
                    tooltipSide="bottom"
                    variant="ghost"
                    onPointerDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); close(item.key) }}
                    className={cn(multi && styles.tabCloseButton, "flex size-5 shrink-0 items-center justify-center rounded-sm p-0 hover:bg-foreground/8 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                      multi ? (isActive ? "text-foreground/75" : "text-muted-foreground/75 group-hover/tab:text-foreground") : "text-muted-foreground/75")}>
                    <X className="size-3 shrink-0" aria-hidden="true" />
                  </IconButton>
                </span>
              </div>
            )
          })}
        </div>
        {onCollapse && (
          <IconButton
            tooltip={community_shell_tabs_collapse_panel()}
            tooltipSide="bottom"
            variant="ghost"
            size="icon-sm"
            onPointerDown={e => e.stopPropagation()} onClick={onCollapse}
            className="size-7 shrink-0 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
            <PanelRightClose className="size-4" aria-hidden="true" />
          </IconButton>
        )}
      </div>
      {items.map((item, index) => (
        <div key={item.key} role="tabpanel" aria-labelledby={id + "tab" + index} id={id + "body" + index}
          hidden={active !== item.key} className="flex min-h-0 flex-1 flex-col overflow-hidden hidden:hidden">
          <PaneItemHost
            item={item}
            active={parentActive && active === item.key}
            slotId={slotId}
            paneRef={paneRef}
            onClose={closeInstance}
            onCloseKey={close}
            onGuard={guard}
          />
        </div>
      ))}
    </>
  )
}

export const DesktopChatPane = memo(function DesktopChatPane({
  children,
  slotId,
  guardSlotId,
  active = true,
  enablePane = true,
}: {
  children: ReactNode; slotId?: string; guardSlotId?: string; active?: boolean; enablePane?: boolean
}) {
  const host = useRef<HTMLDivElement>(null), paneRef = useRef<HTMLDivElement>(null), paneWrapRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ startX: number; startWidth: number; maxWidth: number } | null>(null)
  const { wide, containerWidth } = useDesktopPaneGeometry(host, enablePane)
  const [panel, renderPanel] = useState<Panel | null>(null)
  const current = useRef<Panel | null>(null), [discard, setDiscard] = useState<PaneEntry | null>(null)
  const setPanel = useCallback((next: Panel | null) => { current.current = next; renderPanel(next) }, [])
  const [collapsed, renderCollapsed] = useState(false)
  const collapsedRef = useRef(false)
  const setCollapsed = useCallback((next: boolean) => { collapsedRef.current = next; renderCollapsed(next) }, [])
  const blockers = useRef(new Map<Key, boolean>()), triggerRef = useRef<WeakRef<HTMLElement> | null>(null)
  const effectiveGuardSlot = guardSlotId ?? slotId
  const guard = useCallback((key: Key, saving: boolean) => {
    blockers.current.set(key, saving)
    const release = effectiveGuardSlot ? guardDesktopPane(effectiveGuardSlot) : undefined
    return () => { blockers.current.delete(key); release?.() }
  }, [effectiveGuardSlot])
  const [paneWidth, setPaneWidth] = useState<number | null>(() => (enablePane ? readPaneWidth() : null))
  const widthRef = useRef<number | null>(paneWidth)
  const requestFocus = useDesktopPaneFocus(host, paneRef, triggerRef, collapsed ? null : panel)
  const { exiting, beginExit, cancelExit } = useDesktopPaneExit<Panel | "collapse">(paneRef)

  const evictRevoked = useCallback((revokedKeys: Set<Key>) => {
    const live = current.current
    if (!live) return
    const items = live.items.filter(row => !revokedKeys.has(row.key))
    if (items.length === live.items.length) return
    const activeAlive = items.some(row => row.key === live.active)
    if (!items.length) { cancelExit(); setCollapsed(false) }
    setPanel(items.length ? { items, active: activeAlive ? live.active : items[0]!.key } : null)
  }, [cancelExit, setCollapsed, setPanel])
  useDesktopPaneScopeEviction(panel?.items, evictRevoked)

  const runtime = useOptionalCommunityDbRegistry()?.runtime
  const open = useCallback((rawItem: DesktopPaneContent) => {
    const item: DesktopPaneContent = rawItem.scope !== undefined ? rawItem : { ...rawItem, scope: readRuntimeDesktopPaneScope(runtime) }
    const wasHidden = !current.current || collapsedRef.current
    cancelExit()
    setCollapsed(false)
    const activeEl = document.activeElement
    if (wasHidden && activeEl instanceof HTMLElement && !paneRef.current?.contains(activeEl)) {
      triggerRef.current = new WeakRef(activeEl)
    }
    if (!current.current) {
      const nextWidth = widthRef.current ?? readPaneWidth()
      widthRef.current = nextWidth
      setPaneWidth(nextWidth)
    }
    const items = current.current?.items ?? [], existing = items.find(row => row.key === item.key)
    requestFocus("enter")
    if (!existing) {
      const created: PaneEntry = { ...item, instance: Symbol() }
      let nextItems = items
      if (nextItems.length >= MAX_PANE_ITEMS) {
        const evictIdx = nextItems.findIndex(row => row.key !== current.current?.active && !blockers.current.has(row.key))
        if (evictIdx < 0) {
          toast(community_shell_tabs_save_or_close_panel())
          return
        }
        nextItems = nextItems.filter((_, idx) => idx !== evictIdx)
      }
      setPanel({ active: item.key, items: [...nextItems, created] })
    } else if (item.key.startsWith("page:")) setPanel({ active: item.key, items })
    else setPanel({ active: item.key, items: items.map(row => row === existing ? { ...item, instance: row.instance } : row) })
  }, [cancelExit, requestFocus, runtime, setCollapsed, setPanel])

  const select = useCallback((key: Key) => { if (current.current?.items.some(row => row.key === key)) setPanel({ ...current.current, active: key }) }, [setPanel])
  const remove = useCallback((entry: PaneEntry | undefined, confirmed = false) => {
    const live = current.current
    if (!entry || !live) return
    const index = live.items.findIndex(row => row.instance === entry.instance)
    if (index < 0 || blockers.current.get(entry.key)) return
    if (!confirmed && blockers.current.has(entry.key)) { select(entry.key); setDiscard(entry); return }
    const items = live.items.filter(row => row.instance !== entry.instance)
    const next = items[Math.min(index, items.length - 1)], wasActive = entry.key === live.active
    if (!next) {
      if (wide && !collapsedRef.current) beginExit(live)
      setCollapsed(false)
    }
    if (wasActive) requestFocus(next ? "enter" : "restore")
    setPanel(next ? { items, active: wasActive ? next.key : live.active } : null)
  }, [beginExit, requestFocus, select, setCollapsed, setPanel, wide])
  const close = useCallback((key: Key) => remove(current.current?.items.find(row => row.key === key)), [remove])
  const closeInstance = useCallback((instance: symbol) => remove(current.current?.items.find(row => row.instance === instance)), [remove])
  const collapsePanel = useCallback(() => {
    if (!current.current || collapsedRef.current) return
    if (wide) beginExit("collapse")
    requestFocus("restore")
    setCollapsed(true)
  }, [beginExit, requestFocus, setCollapsed, wide])
  const expandPanel = useCallback(() => {
    if (!current.current) return
    cancelExit()
    requestFocus("enter")
    setCollapsed(false)
  }, [cancelExit, requestFocus, setCollapsed])
  const togglePanel = useCallback(() => {
    if (collapsedRef.current) expandPanel()
    else collapsePanel()
  }, [collapsePanel, expandPanel])

  const hasToggleHost = useHasDesktopPaneToggleHost()
  const toggleState = useMemo<DesktopPaneToggleState | null>(
    () => (wide && panel && panel.items.length > 0 ? { open: !collapsed, count: panel.items.length, toggle: togglePanel } : null),
    [collapsed, panel, togglePanel, wide],
  )
  useRegisterDesktopPaneToggle(effectiveGuardSlot, toggleState)

  const isCollapsing = collapsed && exiting === "collapse"
  const isClosingExit = !panel && exiting !== null && exiting !== "collapse"
  const displayed = panel ?? (isClosingExit ? exiting : null)
  const isCollapsedHidden = Boolean(panel) && collapsed && !isCollapsing
  const isExiting = isClosingExit || isCollapsing
  const closeFocusedSidePane = useCallback(() => {
    if (!current.current?.active || collapsedRef.current) return false
    close(current.current.active)
    return true
  }, [close])
  useRegisterDesktopPaneClose(paneRef, Boolean(active && panel && !collapsed && !isExiting), closeFocusedSidePane)
  const split = wide && !!displayed && !isCollapsedHidden, maxWidth = maxPaneWidth(containerWidth)
  const showWebExpandButton = !hasToggleHost && wide && Boolean(panel) && collapsed && !isCollapsing
  const resolvedWidth = paneWidth !== null ? Math.max(MIN_PANE_PX, Math.min(paneWidth, maxWidth)) : defaultPaneWidth(containerWidth)
  return (
    <div ref={host} data-desktop-focused={slotId ? "" : undefined} className="relative isolate has-data-[fullscreen=true]:z-30 data-resizing:[&_iframe]:pointer-events-none flex min-h-0 min-w-0 flex-1">
      <div data-desktop-primary="" className="isolate flex min-h-0 min-w-0 flex-1 flex-col" inert={!!panel && !collapsed && !wide}>
        <DesktopPaneContext value={wide ? open : null}>{children}</DesktopPaneContext>
      </div>
      {showWebExpandButton && panel && (
        <div className="absolute top-14 right-3 z-20">
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tooltip={community_shell_tabs_expand_side_panel({ count: String(panel.items.length) })}
            tooltipSide="left"
            data-slot="desktop-pane-expand"
            data-testid="desktop-pane-expand"
            onClick={expandPanel}
            className="relative size-8 rounded-md border border-border/60 bg-background text-muted-foreground shadow-(--e1) hover:bg-muted hover:text-foreground"
          >
            <PanelRight className="size-4 shrink-0" aria-hidden="true" />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-primary"
            />
          </IconButton>
        </div>
      )}
      {split && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={community_shell_tabs_resize_panel_aria()}
          aria-valuemin={MIN_PANE_PX}
          aria-valuemax={maxWidth}
          aria-valuenow={resolvedWidth ?? MIN_PANE_PX}
          tabIndex={0}
          className="group/resize relative z-20 -mx-1 flex w-2 shrink-0 cursor-col-resize items-center justify-center bg-transparent select-none outline-none"
          onPointerDown={e => {
            if (e.button !== 0) return
            dragRef.current = { startX: e.clientX, startWidth: paneWrapRef.current?.getBoundingClientRect().width ?? resolvedWidth ?? MIN_PANE_PX, maxWidth }
            host.current?.setAttribute("data-resizing", ""); e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerMove={e => {
            const drag = dragRef.current
            if (!drag || !paneWrapRef.current) return
            const next = Math.max(MIN_PANE_PX, Math.min(drag.maxWidth, Math.round(drag.startWidth + (drag.startX - e.clientX))))
            widthRef.current = next; paneWrapRef.current.style.width = `${next}px`
          }}
          onLostPointerCapture={() => {
            dragRef.current = null; host.current?.removeAttribute("data-resizing")
            if (widthRef.current !== null) { setPaneWidth(widthRef.current); writePaneWidth(widthRef.current) }
          }}
          onKeyDown={e => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return
            e.preventDefault()
            const next = Math.max(MIN_PANE_PX, Math.min(maxWidth, (widthRef.current ?? resolvedWidth ?? MIN_PANE_PX) + (e.key === "ArrowLeft" ? 24 : -24)))
            widthRef.current = next; setPaneWidth(next); writePaneWidth(next)
          }}>
          <span aria-hidden="true" className="pointer-events-none h-full w-0.5 bg-primary/45 opacity-0 transition-opacity duration-150 group-hover/resize:opacity-100 group-focus-visible/resize:opacity-100 in-data-resizing:opacity-100" />
        </div>
      )}
      {displayed && (
        <div ref={paneWrapRef} hidden={isCollapsedHidden} style={wide ? { width: resolvedWidth !== undefined ? `${resolvedWidth}px` : "44%" } : undefined}
          className={wide ? "isolate flex h-full min-h-0 min-w-0 shrink-0 flex-col hidden:hidden has-data-[fullscreen=true]:z-50" : "absolute inset-0 z-10 flex flex-col hidden:hidden"}>
          <div ref={paneRef} role="region" tabIndex={-1} data-slot="desktop-side-panel" data-desktop-side-pane="" data-pane-state={isExiting ? "exiting" : "open"}
            aria-label={community_shell_tabs_side_panel_aria()}
            aria-hidden={isExiting || isCollapsedHidden || undefined}
            inert={isExiting || isCollapsedHidden || undefined}
            onAnimationEnd={isExiting ? e => { if (e.target === e.currentTarget) cancelExit() } : undefined}
            className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background outline-none has-data-[fullscreen=true]:animate-none",
              split && cn(styles.paneSurface, "border-l border-border"))}
            onPaste={e => e.stopPropagation()}
            onKeyDown={e => {
              if (
                e.key === "Escape"
                && !e.repeat
                && !e.defaultPrevented
                && !isImeConfirming(e)
                && e.currentTarget.contains(e.target as Node)
              ) {
                e.stopPropagation()
                if (current.current?.active) close(current.current.active)
              }
            }}>
            <DesktopPaneContext value={wide ? open : null}>
              <DesktopPaneTabs
                {...displayed}
                parentActive={active && !isExiting && !isCollapsedHidden}
                slotId={slotId}
                paneRef={paneRef}
                guard={guard}
                select={select}
                close={close}
                closeInstance={closeInstance}
                onCollapse={hasToggleHost && wide ? undefined : collapsePanel}
              />
            </DesktopPaneContext>
            {discard && <UnsavedChangesDialog open onKeepEditing={() => setDiscard(null)} onDiscard={() => { setDiscard(null); remove(discard, true) }} />}
          </div>
        </div>
      )}
    </div>
  )
})
