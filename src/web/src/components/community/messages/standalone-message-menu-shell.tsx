"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import type { ReactElement, RefObject } from "react"
import { Reply } from "@/components/icons/lucide"
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu"
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import {
  copyMessageExternalLink,
  openMessageExternalLink,
  type MessageExternalLinkTarget,
} from "./markdown/message-external-link"
import type { MessageMenuHandlers } from "./message-menu"
import { MessageContextItemsWithMark, MessageDropdownItemsWithMark } from "./message-overlay-host"
import type { MessageMenuPointAnchor, SwipeVisualState } from "./message-interaction-helpers"

export type StandaloneMessageOverlayController = {
  activated: boolean
  localHovered: boolean
  localToolbarOpen: boolean
  touchMenuOpen: boolean
  setLocalToolbarOpen: (open: boolean) => void
  activate: () => void
  deactivate: () => void
  openTouchMenu: (anchor: MessageMenuPointAnchor, linkTarget?: MessageExternalLinkTarget | null) => void
  closeTouchMenu: () => void
  captureContextMenu: (selectedText: string | null, linkTarget: MessageExternalLinkTarget | null) => void
}

export type StandaloneMessageMenuShellState = {
  activated: boolean
  contextOpen: boolean
  setContextOpen: (open: boolean) => void
  contextSelectedText: string | null
  touchMenuOpen: boolean
  setTouchMenuOpen: (open: boolean) => void
  touchMenuAnchor: MessageMenuPointAnchor | null
  linkTarget: MessageExternalLinkTarget | null
  setLinkTarget: (target: MessageExternalLinkTarget | null) => void
}

export function useStandaloneMessageOverlay(): {
  controller: StandaloneMessageOverlayController
  shellState: StandaloneMessageMenuShellState
} {
  const [localToolbarOpen, setLocalToolbarOpen] = useAtom(useCreateAtom(false))
  const [localHovered, setLocalHovered] = useAtom(useCreateAtom(false))
  const [contextOpen, setContextOpen] = useAtom(useCreateAtom(false))
  const [contextSelectedText, setContextSelectedText] = useAtom(useCreateAtom<string | null>(null))
  const [touchMenuOpen, setTouchMenuOpen] = useAtom(useCreateAtom(false))
  const [touchMenuAnchor, setTouchMenuAnchor] = useAtom(useCreateAtom<MessageMenuPointAnchor | null>(null))
  const [linkTarget, setLinkTarget] = useAtom(useCreateAtom<MessageExternalLinkTarget | null>(null))
  const [activated, setActivated] = useAtom(useCreateAtom(false))

  const controller: StandaloneMessageOverlayController = {
    activated,
    localHovered,
    localToolbarOpen,
    touchMenuOpen,
    setLocalToolbarOpen,
    activate: () => {
      if (!activated) setActivated(true)
      if (!localHovered) setLocalHovered(true)
    },
    deactivate: () => {
      if (!localToolbarOpen && !contextOpen) {
        setLocalHovered(false)
      }
    },
    openTouchMenu: (anchor, target) => {
      if (target !== undefined) setLinkTarget(target)
      setTouchMenuAnchor(anchor)
      setTouchMenuOpen(true)
    },
    closeTouchMenu: () => {
      setTouchMenuOpen(false)
    },
    captureContextMenu: (selectedText, target) => {
      setContextSelectedText(selectedText)
      setLinkTarget(target)
    },
  }

  return {
    controller,
    shellState: {
      activated,
      contextOpen,
      setContextOpen,
      contextSelectedText,
      touchMenuOpen,
      setTouchMenuOpen,
      touchMenuAnchor,
      linkTarget,
      setLinkTarget,
    },
  }
}

export function SwipeReplyAffordance({ swipeVisual }: { swipeVisual: SwipeVisualState }) {
  return (
    <div
      aria-hidden
      data-mobile-reply-affordance
      data-threshold-crossed={swipeVisual.crossed || undefined}
      className={
        "pointer-events-none absolute inset-y-0 right-0 z-0 flex w-14 "
        + "items-center justify-center text-muted-foreground"
      }
      style={{
        opacity: Math.min(1, -swipeVisual.offset / 48),
        ...(swipeVisual.offset < 0
          ? { transform: `translate3d(${Math.max(0, 48 + swipeVisual.offset)}px, 0, 0)` }
          : {}),
      }}
    >
      <Reply className="size-5" />
    </div>
  )
}

export function StandaloneMessageMenuShell({
  messageId,
  grouped,
  selectMode,
  onCopy,
  row,
  interactive,
  swipeReplyEnabled,
  swipeVisual,
  touchMenuActive,
  contextMenuEnabled,
  contextRowRef,
  menuHandlers,
  shellState,
}: {
  messageId: string
  grouped?: boolean
  selectMode?: boolean
  onCopy?: (selectedText?: string) => void
  row: ReactElement
  interactive: boolean
  swipeReplyEnabled: boolean
  swipeVisual: SwipeVisualState
  touchMenuActive: boolean
  contextMenuEnabled: boolean
  contextRowRef: RefObject<HTMLDivElement | null>
  menuHandlers: Omit<MessageMenuHandlers, "marked">
  shellState: StandaloneMessageMenuShellState
}) {
  if (!interactive) return row

  const {
    activated,
    contextOpen,
    setContextOpen,
    contextSelectedText,
    touchMenuOpen,
    setTouchMenuOpen,
    touchMenuAnchor,
    linkTarget,
    setLinkTarget,
  } = shellState

  const linkMenuHandlers = {
    linkTarget,
    onCopyLink: (target: MessageExternalLinkTarget) => {
      void copyMessageExternalLink(target)
    },
    onOpenLink: (target: MessageExternalLinkTarget) => {
      void openMessageExternalLink(target)
    },
  }

  return (
    <DropdownMenu
      open={touchMenuOpen && !selectMode}
      onOpenChange={(open) => {
        setTouchMenuOpen(open && !selectMode)
        if (!open) setLinkTarget(null)
      }}
    >
      <div className="relative">
        {swipeReplyEnabled && <SwipeReplyAffordance swipeVisual={swipeVisual} />}
        <ContextMenu
          disabled={!contextMenuEnabled}
          open={contextOpen && contextMenuEnabled}
          onOpenChange={(open) => {
            setContextOpen(open && contextMenuEnabled)
            if (!open) {
              setLinkTarget(null)
            }
          }}
        >
          <ContextMenuTrigger
            className="select-text"
            style={{ WebkitTouchCallout: "default" }}
            render={row}
          />
          {activated && !touchMenuActive && (
            <ContextMenuContent className="w-48" finalFocus={contextSelectedText ? (closeType) => {
              if (closeType === "keyboard") contextRowRef.current?.focus({ preventScroll: true })
              return false
            } : undefined}>
              <MessageContextItemsWithMark
                messageId={messageId}
                {...menuHandlers}
                {...linkMenuHandlers}
                onCopy={onCopy ? () => onCopy(contextSelectedText ?? undefined) : undefined}
              />
            </ContextMenuContent>
          )}
        </ContextMenu>
        {touchMenuActive && (
          <DropdownMenuTrigger
            disabled={selectMode}
            render={(
              <button
                type="button"
                aria-hidden
                tabIndex={-1}
                className={`pointer-events-none absolute right-0 size-0 overflow-hidden ${grouped ? "top-0" : "top-3"}`}
              />
            )}
          />
        )}
      </div>
      {touchMenuActive && (
        <DropdownMenuContent
          data-message-touch-menu=""
          anchor={touchMenuAnchor ?? undefined}
          positionMethod="fixed"
          side="bottom"
          align="start"
          collisionPadding={8}
          collisionAvoidance={{ side: "flip", align: "shift", fallbackAxisSide: "none" }}
          className="w-48 select-none"
        >
          <MessageDropdownItemsWithMark messageId={messageId} {...menuHandlers} {...linkMenuHandlers} touch />
        </DropdownMenuContent>
      )}
    </DropdownMenu>
  )
}
