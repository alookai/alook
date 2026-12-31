"use client"

import { community_channels_bot_no_access } from "#paraglide/messages/community_channels_bot_no_access"
import { community_channels_delete_channel } from "#paraglide/messages/community_channels_delete_channel"
import { community_channels_delete_channel_desc } from "#paraglide/messages/community_channels_delete_channel_desc"
import { community_channels_delete_channel_title } from "#paraglide/messages/community_channels_delete_channel_title"
import { community_channels_edit_channel } from "#paraglide/messages/community_channels_edit_channel"
import { community_channels_manage_members } from "#paraglide/messages/community_channels_manage_members"
import { memo, useCallback, useState } from "react"
import { ForumPostCount } from "../forum/forum-post-count"
import { ChannelRowFollowingBots } from "../channel-following-bots"
import { CommunityNavigationLink } from "../../shell/community-navigation-link"
import { useCommunityPreviewNavigation } from "../../shell/community-preview-navigation"

import { BellOff, BotOff, Loader2, Pencil, PencilOff, Trash2, Users } from "@/components/icons/lucide";
import { OpenInNewTabMenuItem, useOptionalDesktopTabActions } from "@/contexts/community/desktop-tabs"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { ChannelDndBinding, useChannelDndRow } from "./channel-dnd"
import { ChannelRowIcon } from "./channel-tree-primitives"
import { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, isKeyboardContextMenu } from "@/components/ui/context-menu"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { DropLine } from "../../drop-line"
import { tid } from "@/lib/community/testids"
import type { NavigationChannel } from "@/lib/community/models/navigation"
import { selectUnreadPresentation } from "@/lib/community/navigation/unread-presentation"
import { prefetchStaleForumFeed } from "@/hooks/community/use-forum-feed"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { ChannelUnreadIndicator } from "./channel-unread-indicator"
import { useDndContextMenu } from "../../use-dnd-context-menu"

export function hasChannelMenu(h: { onEdit?: unknown; onManageMembers?: unknown; onDelete?: unknown; onRequestDelete?: unknown; canOpenInTab?: unknown }) {
  return !!(h.onEdit || h.onManageMembers || h.onDelete || h.onRequestDelete || h.canOpenInTab)
}

export const PendingChannelRow = memo(function PendingChannelRow({ ch }: { ch: NavigationChannel }) {
  return (
    <div
      aria-disabled
      className="group relative flex h-8 w-full cursor-default items-center gap-2 rounded-md px-2 text-sm text-muted-foreground opacity-60 select-none"
    >
      <span className="grid size-5 shrink-0 place-items-center opacity-70">
        <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
      </span>
      <span className="truncate font-semibold">{ch.name}</span>
    </div>
  )
})

export const SortableChannel = memo(function SortableChannel({
  ch,
  categoryId,
  muted,
  href,
  active,
  onClick,
  onEdit,
  onDelete,
  onRequestDelete,
  onManageMembers,
  canReorder = true,
}: {
  ch: NavigationChannel
  categoryId?: string
  muted?: boolean
  href?: string
  active: boolean
  onClick: (channelId: string) => void
  onEdit?: (channel: NavigationChannel, categoryId?: string) => void
  onDelete?: (channelId: string) => void
  onRequestDelete?: (channel: NavigationChannel) => void
  onManageMembers?: (channel: NavigationChannel) => void
  canReorder?: boolean
}) {
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [menuActivated, setMenuActivated] = useState(false)
  const {
    elementRef,
    headerRef,
    pressAllowsDragRef,
    bindingRef,
    setNodeRef,
    isDragging,
    isOver,
    placement,
    lineSide,
    dragActive,
    suppressClick,
    resumeClick,
  } = useChannelDndRow(ch.id, "channel")
  const preview = useCommunityPreviewNavigation()
  const registry = useOptionalCommunityDbRegistry()
  const isMuted = muted ?? ch.muted === true
  const style = { opacity: isDragging ? 0.3 : 1, zIndex: isDragging ? 10 : undefined }
  const showLine = isOver && !isDragging && placement !== "append"
  const activate = useCallback(() => { if (!suppressClick()) onClick(ch.id) }, [ch.id, onClick, suppressClick])
  const activateMenu = menuActivated ? undefined : () => setMenuActivated(true)
  const prefetchForum = useCallback(() => {
    if (preview || active || ch.type !== "forum" || ch.pending) return
    void import("../../shell/community-me-routes-bundle").catch(() => undefined)
    if (registry) prefetchStaleForumFeed(registry.queryClient, ch.id)
  }, [active, ch.id, ch.pending, ch.type, preview, registry])
  const handleHoverOrFocus = useCallback(() => {
    if (!menuActivated) setMenuActivated(true)
    prefetchForum()
  }, [menuActivated, prefetchForum, setMenuActivated])
  const unread = selectUnreadPresentation({
    accountUnread: ch.unread,
    active,
    muted: isMuted,
    passive: ch.passiveUnread === true,
  })
  const openInTab = useOptionalDesktopTabActions()?.openInTab
  const canOpenInTab = Boolean(openInTab && href)
  const hasMenu = hasChannelMenu({ onEdit, onManageMembers, onDelete, onRequestDelete, canOpenInTab })
  const menu = useDndContextMenu({ canOpen: hasMenu, canDrag: () => canReorder, suppressOpen: suppressClick })
  const handleMenuOpenChange = useCallback<NonNullable<React.ComponentProps<typeof ContextMenu>["onOpenChange"]>>((nextOpen, details) => {
    if (nextOpen && !menuActivated) setMenuActivated(true)
    menu.onOpenChange(nextOpen, details)
  }, [menu, menuActivated, setMenuActivated])
  const rowProps = {
    ref: setNodeRef,
    style,
    "data-testid": tid.channelRow(ch.id),
    "data-active": active ? "true" : undefined,
    "data-dragging": isDragging || undefined,
    "data-channel-tree-row": ch.id,
    "aria-roledescription": canReorder ? "draggable" : undefined,
    role: "button", tabIndex: 0,
    onPointerEnter: handleHoverOrFocus,
    onPointerDownCapture: (event: React.PointerEvent<HTMLElement>) => { activateMenu?.(); resumeClick(event) },
    onTouchStartCapture: (event: React.TouchEvent<HTMLElement>) => { activateMenu?.(); resumeClick(event) },
    onFocusCapture: handleHoverOrFocus,
    onContextMenuCapture: activateMenu,
    onKeyDownCapture: (event: React.KeyboardEvent<HTMLElement>) => {
      activateMenu?.()
      if (event.key === "Enter" || event.key === " " || isKeyboardContextMenu(event.nativeEvent)) resumeClick(event)
    },
    onClickCapture: (event: React.MouseEvent) => { if (suppressClick()) { event.preventDefault(); event.stopPropagation() } },
    className: [
      "group relative flex h-8 w-full cursor-pointer touch-manipulation items-center gap-2 rounded-md px-2 text-sm transition-colors duration-150 select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
      canReorder ? "active:cursor-grabbing" : "",
      active
        ? "bg-sidebar-accent text-foreground"
        : isMuted
        ? "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
        : unread.emphasize
          ? "text-foreground hover:bg-sidebar-accent/60"
          : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
    ].join(" "),
  }
  const content = (
    <>
      {showLine && <DropLine side={lineSide} />}
      <ChannelUnreadIndicator visible={unread.showDot} hidden={isDragging} />
      <ChannelRowIcon kind={ch.type} />
      <span className="flex h-5 min-w-0 flex-1 flex-wrap content-start items-center gap-x-2 overflow-hidden">
        <span className="pointer-events-none max-w-full shrink-0 truncate font-semibold">{ch.name}</span>
        {ch.type === "forum" ? <ForumPostCount channelId={ch.id} previewCount={ch.unarchivedPostCount} /> : null}
      </span>
      {ch.type !== "forum" ? <ChannelRowFollowingBots channelId={ch.id} active={active} /> : null}
      {ch.postingPolicy === "admins_only" ? (
      <PencilOff
        data-testid={tid.channelRowReadOnly(ch.id)}
        aria-hidden="true"
        className="pointer-events-none size-3.5 shrink-0 opacity-65"
      />
      ) : null}
      {ch.botDefaultPermission === "none" ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                data-testid={tid.channelRowBotNone(ch.id)}
                aria-label={community_channels_bot_no_access()}
                className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground/75"
              />
            }
          >
            <BotOff className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent>{community_channels_bot_no_access()}</TooltipContent>
        </Tooltip>
      ) : null}
      {isMuted ? (
      <BellOff className="pointer-events-none size-4 shrink-0 opacity-70" />
      ) : null}
    </>
  )
  const row = href ? (
    <CommunityNavigationLink {...rowProps} role="link" href={href} active={active}
      navigationDisabled={dragActive !== null} onActivate={activate}>
      {content}
    </CommunityNavigationLink>
  ) : (
    <div {...rowProps} onClick={activate}>{content}</div>
  )
  const canDelete = Boolean(onRequestDelete || onDelete)
  const triggerDelete = () => {
    if (onRequestDelete) onRequestDelete(ch)
    else setConfirmingDelete(true)
  }
  return (
    <>
      <ContextMenu disabled={!hasMenu} actionsRef={menu.actionsRef} onOpenChange={handleMenuOpenChange}>
        <ContextMenuTrigger render={row} {...menu.triggerProps} />
        {hasMenu && menuActivated && <ContextMenuContent className="w-48">
          <div className="truncate px-2 py-2 text-xs font-semibold text-muted-foreground">/{ch.name}</div>
          {canOpenInTab && (
            <>
              <OpenInNewTabMenuItem href={href} />
              {(onEdit || onManageMembers || canDelete) && <ContextMenuSeparator />}
            </>
          )}
          {onEdit && (
            <ContextMenuItem onClick={() => onEdit(ch, categoryId)}>
              <Pencil className="size-4" /> {community_channels_edit_channel()}
            </ContextMenuItem>
          )}
          {onManageMembers && (
            <ContextMenuItem onClick={() => onManageMembers(ch)}>
              <Users className="size-4" /> {community_channels_manage_members()}
            </ContextMenuItem>
          )}
          {canDelete && (
            <>
              {onEdit && <ContextMenuSeparator />}
              <ContextMenuItem
                onClick={triggerDelete}
                className="text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive"
              >
                <Trash2 className="size-4" /> {community_channels_delete_channel()}
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>}
      </ContextMenu>
      {canReorder && (
        <ChannelDndBinding
          id={ch.id}
          kind="channel"
          elementRef={elementRef}
          headerRef={headerRef}
          pressAllowsDragRef={pressAllowsDragRef}
          bindingRef={bindingRef}
        />
      )}
      {onDelete && !onRequestDelete && confirmingDelete && (
        <ConfirmDialog
          open={confirmingDelete}
          onOpenChange={setConfirmingDelete}
          title={community_channels_delete_channel_title({ name: ch.name })}
          description={community_channels_delete_channel_desc()}
          confirmLabel={community_channels_delete_channel()}
          onConfirm={() => { setConfirmingDelete(false); onDelete(ch.id) }}
        />
      )}
    </>
  )
})
