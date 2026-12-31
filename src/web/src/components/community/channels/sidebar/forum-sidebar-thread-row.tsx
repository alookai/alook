"use client"

import { common_label_pinned } from "#paraglide/messages/common_label_pinned"
import {
  community_bots_memberships_leave_aria,
} from "#paraglide/messages/community_bots_memberships_leave_aria"
import { community_channels_dm_pin_to_top } from "#paraglide/messages/community_channels_dm_pin_to_top"
import { community_channels_dm_unpin_from_top } from "#paraglide/messages/community_channels_dm_unpin_from_top"
import { community_members_leave } from "#paraglide/messages/community_members_leave"
import { memo, useCallback, useState, type MouseEvent, type ReactNode } from "react"
import { PinOff } from "lucide-react"
import { LogOut, Pin, X } from "@/components/icons/lucide"
import { OpenInNewTabMenuItem, useOptionalDesktopTabActions } from "@/contexts/community/desktop-tabs"
import { CommunityNavigationLink } from "../../shell/community-navigation-link"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { IconButton } from "@/components/ui/icon-button"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import type { ForumSidebarThread } from "@/hooks/community/use-forum-sidebar-threads"
import { selectUnreadPresentation } from "@/lib/community/navigation/unread-presentation"
import { ChannelUnreadIndicator } from "./channel-unread-indicator"
import { ChannelRowFollowingBots } from "../channel-following-bots"
import { useChannelDragActive } from "./channel-dnd"

export const FORUM_SIDEBAR_ROW_HEIGHT = 28

export function SidebarThreadBranch({
  count,
  children,
}: {
  count: number
  children: ReactNode
}) {
  if (count <= 0) return null
  const branchY = (index: number) => index * FORUM_SIDEBAR_ROW_HEIGHT + FORUM_SIDEBAR_ROW_HEIGHT / 2
  const lastY = branchY(count - 1)
  const connectorPath = [
    `M 1 0 V ${lastY - 6} Q 1 ${lastY} 7 ${lastY} H 11`,
    ...Array.from({ length: count - 1 }, (_, index) => `M 1 ${branchY(index)} H 11`),
  ].join(" ")
  return (
    <div className="relative mt-0! ml-5">
      <svg
        aria-hidden="true"
        viewBox={`0 0 16 ${count * FORUM_SIDEBAR_ROW_HEIGHT}`}
        preserveAspectRatio="none"
        className="pointer-events-none absolute top-0 left-0 w-4 text-muted-foreground/45"
        style={{ height: count * FORUM_SIDEBAR_ROW_HEIGHT }}
      >
        <path
          d={connectorPath}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      {children}
    </div>
  )
}

export const ForumSidebarThreadRow = memo(function ForumSidebarThreadRow({
  parentId,
  thread,
  href,
  active,
  muted,
  onSelectForumThread,
  onTogglePinThread,
  onLeaveThread,
}: {
  parentId: string
  thread: ForumSidebarThread
  href?: string
  active: boolean
  muted: boolean
  onSelectForumThread?: (parentId: string, id: string) => void
  onTogglePinThread?: (thread: ForumSidebarThread) => void
  onLeaveThread?: (thread: ForumSidebarThread) => void
}) {
  const dragActive = useChannelDragActive()
  const hoverCapable = useHoverCapable()
  const openInTab = useOptionalDesktopTabActions()?.openInTab
  const canOpenInTab = Boolean(openInTab && href)
  const isPinned = Boolean(thread.pinnedAt)
  const hasMenu = Boolean(canOpenInTab || onTogglePinThread || onLeaveThread)
  const showLeaveButton = Boolean(onLeaveThread) && hoverCapable
  const [menuActivated, setMenuActivated] = useState(false)
  const activateMenu = useCallback(() => {
    if (!menuActivated) setMenuActivated(true)
  }, [menuActivated])
  const handleSelect = useCallback(() => onSelectForumThread?.(parentId, thread.id), [onSelectForumThread, parentId, thread.id])
  const handleTogglePin = useCallback(() => onTogglePinThread?.(thread), [onTogglePinThread, thread])
  const handleLeave = useCallback(() => onLeaveThread?.(thread), [onLeaveThread, thread])
  const handleLeaveClick = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    onLeaveThread?.(thread)
  }, [onLeaveThread, thread])
  const unread = selectUnreadPresentation({
    accountUnread: thread.unread,
    active,
    muted,
    passive: thread.passiveUnread === true,
  })
  const trailingFadeClass = showLeaveButton
    ? "isolate opacity-100 transition-opacity duration-170 delay-40 ease-continuity group-hover/thread-row:opacity-0 group-hover/thread-row:duration-110 group-hover/thread-row:delay-0 group-focus-within/thread-row:opacity-0 group-focus-within/thread-row:duration-110 group-focus-within/thread-row:delay-0 motion-reduce:transition-none"
    : undefined
  const rowProps = {
    style: { height: FORUM_SIDEBAR_ROW_HEIGHT },
    "data-slot": "forum-sidebar-thread-row",
    "data-testid": tid.forumSidebarThread(thread.id),
    "data-active": active ? "true" : undefined,
    "data-pinned": isPinned ? "true" : undefined,
    "aria-current": active ? "page" as const : undefined,
    onContextMenu: !hasMenu
      ? (event: MouseEvent<HTMLElement>) => {
          event.preventDefault()
          event.stopPropagation()
        }
      : undefined,
    className: cn(
      "relative ml-4 flex w-[calc(100%-1rem)] min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-xs font-medium transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
      active
        ? "bg-sidebar-accent text-foreground"
        : muted
          ? "text-muted-foreground hover:bg-sidebar-accent/60 group-hover/thread-row:bg-sidebar-accent/60 hover:text-foreground group-hover/thread-row:text-foreground"
          : unread.emphasize
            ? "text-foreground hover:bg-sidebar-accent/60 group-hover/thread-row:bg-sidebar-accent/60"
            : "text-muted-foreground hover:bg-sidebar-accent/60 group-hover/thread-row:bg-sidebar-accent/60 hover:text-foreground group-hover/thread-row:text-foreground",
    ),
  }
  const content = (
    <>
      <span className="min-w-0 flex-1 truncate">{thread.title}</span>
      <span
        data-slot="forum-sidebar-thread-trailing"
        className={cn(
          "ml-auto inline-flex shrink-0 items-center justify-end gap-1.5",
          showLeaveButton ? "min-w-6" : "empty:hidden",
          trailingFadeClass,
        )}
      >
        <ChannelRowFollowingBots channelId={thread.id} active={active} className="ml-0" />
        {isPinned && (
          <span
            data-slot="forum-sidebar-pinned-indicator"
            className="inline-flex size-6 shrink-0 items-center justify-center"
          >
            <Pin
              data-testid={tid.threadPinnedBadge(thread.id)}
              aria-label={common_label_pinned()}
              isAnimated={false}
              className="size-3 shrink-0 text-primary"
            />
          </span>
        )}
      </span>
      <ChannelUnreadIndicator visible={unread.showDot} dot />
    </>
  )
  const rowBody = (
    <div className="group/thread-row relative" style={{ height: FORUM_SIDEBAR_ROW_HEIGHT }}>
      {href ? (
        <CommunityNavigationLink
          {...rowProps}
          href={href}
          active={active}
          onActivate={handleSelect}
          navigationDisabled={dragActive !== null}
        >
          {content}
        </CommunityNavigationLink>
      ) : (
        <button {...rowProps} type="button" onClick={handleSelect}>{content}</button>
      )}
      {showLeaveButton && (
        <span className="pointer-events-none absolute inset-y-0 right-2 z-10 flex items-center">
          <IconButton
            type="button"
            variant="ghost"
            size="icon-xs"
            tooltip={community_members_leave()}
            aria-label={community_bots_memberships_leave_aria({ name: thread.title })}
            data-slot="forum-sidebar-thread-leave"
            data-testid={tid.forumSidebarThreadLeave(thread.id)}
            onClick={handleLeaveClick}
            className="pointer-events-none isolate size-6 rounded-md text-muted-foreground opacity-0 transition-opacity duration-100 delay-0 ease-continuity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:duration-120 focus-visible:delay-0 group-hover/thread-row:pointer-events-auto group-hover/thread-row:opacity-100 group-hover/thread-row:duration-170 group-hover/thread-row:delay-35 group-focus-within/thread-row:pointer-events-auto group-focus-within/thread-row:opacity-100 group-focus-within/thread-row:duration-120 group-focus-within/thread-row:delay-0 max-sm:after:hidden motion-reduce:transition-none"
          >
            <span className="inline-flex scale-85 transition-transform duration-100 delay-0 ease-continuity group-hover/thread-row:scale-100 group-hover/thread-row:duration-170 group-hover/thread-row:delay-35 group-focus-within/thread-row:scale-100 group-focus-within/thread-row:duration-120 group-focus-within/thread-row:delay-0 motion-reduce:scale-100 motion-reduce:transition-none">
              <X className="size-3.5" />
            </span>
          </IconButton>
        </span>
      )}
    </div>
  )

  if (!hasMenu) return rowBody

  return (
    <ContextMenu>
      <ContextMenuTrigger
        onPointerEnter={activateMenu}
        onFocusCapture={activateMenu}
        onContextMenuCapture={activateMenu}
        onPointerDownCapture={activateMenu}
        onTouchStartCapture={activateMenu}
        onKeyDownCapture={activateMenu}
        onContextMenu={(event) => event.stopPropagation()}
        render={<div className="w-full" />}
      >
        {rowBody}
      </ContextMenuTrigger>
      {menuActivated && (
        <ContextMenuContent className="w-44">
          <OpenInNewTabMenuItem href={href} />
          {onTogglePinThread && (
            <ContextMenuItem onClick={handleTogglePin}>
              {isPinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
              <span>{isPinned ? community_channels_dm_unpin_from_top() : community_channels_dm_pin_to_top()}</span>
            </ContextMenuItem>
          )}
          {(canOpenInTab || onTogglePinThread) && onLeaveThread && <ContextMenuSeparator />}
          {onLeaveThread && (
            <ContextMenuItem
              variant="destructive"
              data-testid={tid.forumSidebarThreadLeaveMenuItem(thread.id)}
              onClick={handleLeave}
            >
              <LogOut className="size-4" />
              {community_members_leave()}
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      )}
    </ContextMenu>
  )
})
