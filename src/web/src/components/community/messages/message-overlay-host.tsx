"use client"

import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode, type RefObject } from "react"
import { createStore, useSelector, type Store } from "@tanstack/react-store"
import { useMessageMarked } from "@/hooks/community/use-inbox"
import { useScrollHoverSuppression } from "@/hooks/community/use-scroll-hover-suppression"
import { DropdownMenu, DropdownMenuContent } from "@/components/ui/dropdown-menu"
import {
  MessageContextItems,
  MessageDropdownItems,
  type MessageLinkMenuHandlers,
  type MessageMenuHandlers,
} from "./message-menu"
import {
  copyMessageExternalLink,
  openMessageExternalLink,
  type MessageExternalLinkTarget,
} from "./markdown/message-external-link"

type MessageOverlayPointAnchor = {
  getBoundingClientRect: () => DOMRect
}

export type ActiveMessageOverlayMenu = {
  kind: "context" | "touch"
  messageId: string
  anchor: MessageOverlayPointAnchor
  rowEl: HTMLElement | null
  restoreFocusOnKeyboardClose: boolean
  linkTarget: MessageExternalLinkTarget | null
  handlers: Omit<MessageMenuHandlers, "marked">
}

type MessageOverlayState = {
  hoveredId: string | null
  toolbarOpenId: string | null
  activeMenu: ActiveMessageOverlayMenu | null
  scrolling: boolean
  pinnedMessageId: string | null
}

export type MessageOverlayHost = {
  store: Store<MessageOverlayState>
  setHovered: (messageId: string) => void
  clearHovered: (messageId: string) => void
  setToolbarOpen: (messageId: string, open: boolean) => void
  setScrolling: (scrolling: boolean) => void
  isScrolling: () => boolean
  getPinnedMessageId: () => string | null
  openMenu: (menu: ActiveMessageOverlayMenu) => void
  closeMenu: () => void
}

function resolvePinnedMessageId(
  toolbarOpenId: string | null,
  activeMenu: ActiveMessageOverlayMenu | null,
): string | null {
  return activeMenu?.messageId ?? toolbarOpenId ?? null
}

const MessageOverlayHostContext = createContext<MessageOverlayHost | null>(null)
const noopStore = createStore<MessageOverlayState>({
  hoveredId: null,
  toolbarOpenId: null,
  activeMenu: null,
  scrolling: false,
  pinnedMessageId: null,
})

export function useMessageOverlayHost(): MessageOverlayHost | null {
  return useContext(MessageOverlayHostContext)
}

export function useMessageOverlayToolbarActive(host: MessageOverlayHost | null, messageId: string): boolean {
  return useSelector(host ? host.store : noopStore, (state) => (
    host !== null && (state.hoveredId === messageId || state.toolbarOpenId === messageId)
  ))
}

export function useMessageOverlayToolbarOpen(host: MessageOverlayHost | null, messageId: string): boolean {
  return useSelector(host ? host.store : noopStore, (state) => (
    host !== null && state.toolbarOpenId === messageId
  ))
}

export function useMessageOverlayPinnedMessageId(host: MessageOverlayHost | null): string | null {
  return useSelector(host ? host.store : noopStore, (state) => (
    host !== null ? state.pinnedMessageId : null
  ))
}

export function MessageDropdownItemsWithMark({
  messageId,
  touch = false,
  ...props
}: Omit<MessageMenuHandlers, "marked"> & MessageLinkMenuHandlers & {
  messageId: string
  touch?: boolean
}) {
  const { data: markedData } = useMessageMarked(messageId, Boolean(props.onMark))
  return <MessageDropdownItems {...props} marked={markedData?.marked ?? false} touch={touch} />
}

export function MessageContextItemsWithMark({
  messageId,
  ...props
}: Omit<MessageMenuHandlers, "marked"> & MessageLinkMenuHandlers & {
  messageId: string
}) {
  const { data: markedData } = useMessageMarked(messageId, Boolean(props.onMark))
  return <MessageContextItems {...props} marked={markedData?.marked ?? false} />
}

function SharedMessageMenuPortal({ store, closeMenu }: {
  store: Store<MessageOverlayState>
  closeMenu: () => void
}) {
  const activeMenu = useSelector(store, (state) => state.activeMenu)
  const linkMenuHandlers = useMemo<MessageLinkMenuHandlers>(() => ({
    linkTarget: activeMenu?.linkTarget ?? null,
    onCopyLink: (target: MessageExternalLinkTarget) => {
      void copyMessageExternalLink(target)
    },
    onOpenLink: (target: MessageExternalLinkTarget) => {
      void openMessageExternalLink(target)
    },
  }), [activeMenu?.linkTarget])

  return (
    <DropdownMenu
      open={Boolean(activeMenu)}
      onOpenChange={(open) => {
        if (!open) closeMenu()
      }}
    >
      {activeMenu && (
        <DropdownMenuContent
          data-message-touch-menu={activeMenu.kind === "touch" ? "" : undefined}
          anchor={activeMenu.anchor}
          positionMethod="fixed"
          side="bottom"
          align="start"
          collisionPadding={8}
          collisionAvoidance={{ side: "flip", align: "shift", fallbackAxisSide: "none" }}
          className={activeMenu.kind === "touch" ? "w-48 select-none" : "w-48"}
          finalFocus={activeMenu.kind === "context" && activeMenu.restoreFocusOnKeyboardClose
            ? (closeType) => {
                if (closeType === "keyboard") activeMenu.rowEl?.focus({ preventScroll: true })
                return false
              }
            : undefined}
        >
          <MessageDropdownItemsWithMark
            messageId={activeMenu.messageId}
            {...activeMenu.handlers}
            {...linkMenuHandlers}
            touch={activeMenu.kind === "touch"}
          />
        </DropdownMenuContent>
      )}
    </DropdownMenu>
  )
}

export function MessageOverlayHostProvider({
  scrollRef,
  children,
}: {
  scrollRef?: RefObject<HTMLDivElement | null>
  children: ReactNode
}) {
  const [store] = useState(() => createStore<MessageOverlayState>({
    hoveredId: null,
    toolbarOpenId: null,
    activeMenu: null,
    scrolling: false,
    pinnedMessageId: null,
  }))
  const pendingHoveredIdRef = useRef<string | null>(null)

  const setHovered = useCallback((messageId: string) => {
    if (store.state.scrolling) {
      pendingHoveredIdRef.current = messageId
      return
    }
    pendingHoveredIdRef.current = null
    store.setState((current) => (
      current.scrolling || current.hoveredId === messageId
        ? current
        : { ...current, hoveredId: messageId }
    ))
  }, [store])

  const clearHovered = useCallback((messageId: string) => {
    if (pendingHoveredIdRef.current === messageId) {
      pendingHoveredIdRef.current = null
    }
    store.setState((current) => (current.hoveredId === messageId ? { ...current, hoveredId: null } : current))
  }, [store])

  const setToolbarOpen = useCallback((messageId: string, open: boolean) => {
    store.setState((current) => {
      const next = open ? messageId : (current.toolbarOpenId === messageId ? null : current.toolbarOpenId)
      if (current.toolbarOpenId === next) return current
      return {
        ...current,
        toolbarOpenId: next,
        pinnedMessageId: resolvePinnedMessageId(next, current.activeMenu),
      }
    })
  }, [store])

  const setScrolling = useCallback((scrolling: boolean) => {
    store.setState((current) => {
      if (scrolling) {
        const hasOpenOverlay = current.toolbarOpenId !== null || current.activeMenu !== null
        const nextHoveredId = hasOpenOverlay ? current.hoveredId : null
        if (current.scrolling && current.hoveredId === nextHoveredId) return current
        return { ...current, scrolling: true, hoveredId: nextHoveredId }
      }
      if (!current.scrolling) return current
      const pending = pendingHoveredIdRef.current
      pendingHoveredIdRef.current = null
      return {
        ...current,
        scrolling: false,
        hoveredId: pending ?? current.hoveredId,
      }
    })
  }, [store])

  const isScrolling = useCallback(() => store.state.scrolling, [store])
  const getPinnedMessageId = useCallback(() => store.state.pinnedMessageId, [store])

  const openMenu = useCallback((menu: ActiveMessageOverlayMenu) => {
    store.setState((current) => ({
      ...current,
      activeMenu: menu,
      pinnedMessageId: resolvePinnedMessageId(current.toolbarOpenId, menu),
    }))
  }, [store])

  const closeMenu = useCallback(() => {
    store.setState((current) => (
      current.activeMenu === null
        ? current
        : {
            ...current,
            activeMenu: null,
            pinnedMessageId: resolvePinnedMessageId(current.toolbarOpenId, null),
          }
    ))
  }, [store])

  useScrollHoverSuppression(scrollRef, setScrolling)

  const host = useMemo<MessageOverlayHost>(() => ({
    store,
    setHovered,
    clearHovered,
    setToolbarOpen,
    setScrolling,
    isScrolling,
    getPinnedMessageId,
    openMenu,
    closeMenu,
  }), [clearHovered, closeMenu, getPinnedMessageId, isScrolling, openMenu, setHovered, setScrolling, setToolbarOpen, store])

  return (
    <MessageOverlayHostContext.Provider value={host}>
      {children}
      <SharedMessageMenuPortal store={store} closeMenu={closeMenu} />
    </MessageOverlayHostContext.Provider>
  )
}
