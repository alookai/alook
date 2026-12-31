"use client"

import {
  community_bots_local_triggers_delete_title,
} from "#paraglide/messages/community_bots_local_triggers_delete_title"
import { community_channels_category_private } from "#paraglide/messages/community_channels_category_private"
import { community_channels_category_public } from "#paraglide/messages/community_channels_category_public"
import { community_channels_category_settings } from "#paraglide/messages/community_channels_category_settings"
import {
  community_channels_category_settings_for_aria,
} from "#paraglide/messages/community_channels_category_settings_for_aria"
import { community_channels_create_channel } from "#paraglide/messages/community_channels_create_channel"
import {
  community_channels_create_channel_in_aria,
} from "#paraglide/messages/community_channels_create_channel_in_aria"
import { community_channels_delete_category } from "#paraglide/messages/community_channels_delete_category"
import { community_channels_delete_category_desc } from "#paraglide/messages/community_channels_delete_category_desc"
import { IconButton } from "@/components/ui/icon-button"
import { useAtom, useCreateAtom } from "@tanstack/react-store";

import type React from "react"
import { memo, useCallback, useId, useRef } from "react"
import { Plus, Settings, Trash2 } from "@/components/icons/lucide";
import { useExpandRevealMotion } from "@/hooks/use-surface-continuity-motion"
import { ChannelDndBinding, useChannelDndRow } from "./channel-dnd"
import {
  CHANNEL_CATEGORY_HEADER_CLASS,
  ChannelCategoryChevron,
  ChannelCategoryIcon,
} from "./channel-tree-primitives"
import { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, isKeyboardContextMenu } from "@/components/ui/context-menu"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { tid } from "@/lib/community/testids"
import { DropLine } from "../../drop-line"
import { useDndContextMenu } from "../../use-dnd-context-menu"

export function hasCategoryMenu(h: { onAddChannel?: unknown; onSettings?: unknown; onDelete?: unknown; onRequestDelete?: unknown }) {
  return !!(h.onAddChannel || h.onSettings || h.onDelete || h.onRequestDelete)
}

// A drag-sortable category. The whole header is the drag surface (no handle) — mouse
// movement or a touch long-press distinguishes collapse from reorder. It is also a drop
// target so channels can be dropped onto it (including its empty space). Right-click
// (or the gear) opens Settings; the "+" creates a channel; a lock shows when private.
export const SortableCategory = memo(function SortableCategory({
  id: catDndId,
  name,
  open,
  onToggle,
  onAddChannel,
  onSettings,
  onDelete,
  onRequestDelete,
  isPrivate,
  canReorder = true,
  pending = false,
  hasChannels,
  className,
  children,
}: {
  id: string
  name: string
  open: boolean
  onToggle: (id: string) => void
  onAddChannel?: (id: string) => void
  onSettings?: (id: string) => void
  onDelete?: (id: string) => void
  onRequestDelete?: (id: string, name: string) => void
  isPrivate?: boolean
  canReorder?: boolean
  pending?: boolean
  hasChannels: boolean
  className?: string
  children?: React.ReactNode
}) {
  const [confirmingDelete, setConfirmingDelete] = useAtom(useCreateAtom(false))
  const [menuActivated, setMenuActivated] = useAtom(useCreateAtom(false))
  const {
    elementRef,
    headerRef,
    pressAllowsDragRef,
    bindingRef,
    setActivatorNodeRef,
    setNodeRef,
    isDragging,
    isOver,
    placement,
    lineSide,
    suppressClick,
    resumeClick,
  } = useChannelDndRow(catDndId, "category")
  const style = { opacity: isDragging ? 0.3 : 1, zIndex: isDragging ? 10 : undefined }
  const showLine = isOver && !isDragging && placement !== "append"
  const activateMenu = menuActivated ? undefined : () => setMenuActivated(true)
  const hasMenu = hasCategoryMenu({ onAddChannel, onSettings, onDelete, onRequestDelete })
  const menu = useDndContextMenu({ canOpen: hasMenu, canDrag: () => canReorder, suppressOpen: suppressClick })
  const handleMenuOpenChange = useCallback<NonNullable<React.ComponentProps<typeof ContextMenu>["onOpenChange"]>>((nextOpen, details) => {
    if (nextOpen && !menuActivated) setMenuActivated(true)
    menu.onOpenChange(nextOpen, details)
  }, [menu, menuActivated, setMenuActivated])
  const descriptionId = useId()
  const contentRef = useRef<HTMLDivElement>(null)
  useExpandRevealMotion({ ref: contentRef, open })
  const handleToggle = () => {
    if (hasChannels && !suppressClick()) onToggle(catDndId)
  }
  const headerProps = {
    ref: setActivatorNodeRef,
    "data-slot": "channel-category-header",
    "data-testid": tid.categoryHeader(catDndId),
    "data-dragging": isDragging || undefined,
    onPointerEnter: activateMenu,
    onPointerDownCapture: (event: React.PointerEvent<HTMLElement>) => { activateMenu?.(); resumeClick(event) },
    onTouchStartCapture: (event: React.TouchEvent<HTMLElement>) => { activateMenu?.(); resumeClick(event) },
    onFocusCapture: activateMenu,
    onContextMenuCapture: activateMenu,
    onKeyDownCapture: (event: React.KeyboardEvent<HTMLElement>) => {
      activateMenu?.()
      if (event.key === "Enter" || event.key === " " || isKeyboardContextMenu(event.nativeEvent)) resumeClick(event)
    },
    onClick: (event: React.MouseEvent<HTMLElement>) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest("button")) return
      handleToggle()
    },
    className: `${CHANNEL_CATEGORY_HEADER_CLASS} ${placement === "append" ? "bg-primary/5 ring-1 ring-primary" : ""} ${canReorder ? "cursor-grab active:cursor-grabbing" : "cursor-pointer"}`,
  }
  const headerInner = (
    <>
      <button
        type="button"
        data-dnd-drag-activator=""
        aria-label={name}
        aria-describedby={descriptionId}
        aria-expanded={hasChannels ? open : undefined}
        onClick={handleToggle}
        className={`flex min-w-0 flex-1 items-center gap-1 rounded text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${canReorder ? "cursor-grab active:cursor-grabbing" : "cursor-pointer"}`}
      >
        <ChannelCategoryIcon isPrivate={isPrivate} />
        <span className="pointer-events-none flex-1 truncate text-left">{name}</span>
      </button>
      <span id={descriptionId} className="sr-only">
        {isPrivate ? community_channels_category_private() : community_channels_category_public()}
      </span>
      {onSettings && (
      <IconButton variant="ghost" size="icon"
        onPointerDown={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
        onDragStart={(e) => { e.preventDefault(); e.stopPropagation() }}
        onClick={(e) => { e.stopPropagation(); onSettings(catDndId) }}
        className="hidden size-4 place-items-center rounded hover:bg-accent sm:grid sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
        tooltip={community_channels_category_settings()}
        aria-label={community_channels_category_settings_for_aria({ name })}
      >
        <Settings className="size-3" />
      </IconButton>
      )}
      {onAddChannel && (
      <IconButton variant="ghost" size="icon"
        onPointerDown={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
        onDragStart={(e) => { e.preventDefault(); e.stopPropagation() }}
        onClick={(e) => { e.stopPropagation(); onAddChannel(catDndId) }}
        className="hidden size-4 place-items-center rounded hover:bg-accent sm:grid sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
        tooltip={community_channels_create_channel()}
        aria-label={community_channels_create_channel_in_aria({ name })}
      >
        <Plus className="size-3" />
      </IconButton>
      )}
      {hasChannels && <ChannelCategoryChevron open={open} />}
    </>
  )
  const canDelete = Boolean(onRequestDelete || onDelete)
  const triggerDelete = () => {
    if (onRequestDelete) onRequestDelete(catDndId, name)
    else setConfirmingDelete(true)
  }
  return (
    <div ref={setNodeRef} data-channel-category={catDndId} style={style} className={`relative ${className ?? "mb-4"} ${pending ? "opacity-60" : ""}`}>
      {showLine && <DropLine side={lineSide} />}
      <ContextMenu disabled={!hasMenu} actionsRef={menu.actionsRef} onOpenChange={handleMenuOpenChange}>
        <ContextMenuTrigger render={<div {...headerProps} />} {...menu.triggerProps}>
          {headerInner}
        </ContextMenuTrigger>
        {hasMenu && menuActivated && <ContextMenuContent className="w-48">
          <div className="truncate px-2 py-2 text-xs font-semibold text-muted-foreground">{name}</div>
          {onAddChannel && (
            <ContextMenuItem onClick={() => onAddChannel(catDndId)}>
              <Plus className="size-4" /> {community_channels_create_channel()}
            </ContextMenuItem>
          )}
          {onSettings && (
            <ContextMenuItem onClick={() => onSettings(catDndId)}>
              <Settings className="size-4" /> {community_channels_category_settings()}
            </ContextMenuItem>
          )}
          {canDelete && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem
                onClick={triggerDelete}
                className="text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive"
              >
                <Trash2 className="size-4" /> {community_channels_delete_category()}
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>}
      </ContextMenu>
      {canReorder && (
        <ChannelDndBinding
          id={catDndId}
          kind="category"
          elementRef={elementRef}
          headerRef={headerRef}
          pressAllowsDragRef={pressAllowsDragRef}
          bindingRef={bindingRef}
        />
      )}
      {open && children != null && (
        <div ref={contentRef} className={`rounded-md transition-colors ${isOver ? "bg-accent/40" : ""}`}>
          {children}
        </div>
      )}
      {onDelete && !onRequestDelete && confirmingDelete && (
        <ConfirmDialog
          open={confirmingDelete}
          onOpenChange={setConfirmingDelete}
          title={community_bots_local_triggers_delete_title({ name })}
          description={community_channels_delete_category_desc()}
          confirmLabel={community_channels_delete_category()}
          onConfirm={() => { setConfirmingDelete(false); onDelete(catDndId) }}
        />
      )}
    </div>
  )
})
