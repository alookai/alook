"use client"

import { memo, useCallback, useState, type MouseEvent } from "react"
import { PinOff } from "lucide-react"
import { Pin } from "@/components/icons/lucide"
import { CommunityNavigationLink } from "../../shell/community-navigation-link"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu"
import { IconButton } from "@/components/ui/icon-button"
import { tid } from "@/lib/community/testids"
import type { ForumSidebarThread } from "@/hooks/community/use-forum-sidebar-threads"
import { selectUnreadPresentation } from "@/lib/community/navigation/unread-presentation"
import { ChannelUnreadIndicator } from "./channel-unread-indicator"
import { ChannelRowFollowingBots } from "../channel-following-bots"
import { useChannelDragActive } from "./channel-dnd"

export const FORUM_SIDEBAR_ROW_HEIGHT = 28

export const ForumSidebarThreadRow = memo(function ForumSidebarThreadRow({
  parentId,
  thread,
  href,
  active,
  muted,
  onSelectForumThread,
  onTogglePinThread,
}: {
  parentId: string
  thread: ForumSidebarThread
  href?: string
  active: boolean
  muted: boolean
  onSelectForumThread?: (parentId: string, id: string) => void
  onTogglePinThread?: (thread: ForumSidebarThread) => void
}) {
  const dragActive = useChannelDragActive()
  const isPinned = Boolean(thread.pinnedAt)
  const [menuActivated, setMenuActivated] = useState(false)
  const activateMenu = useCallback(() => {
    if (!menuActivated) setMenuActivated(true)
  }, [menuActivated])
  const handleSelect = useCallback(() => onSelectForumThread?.(parentId, thread.id), [onSelectForumThread, parentId, thread.id])
  const handleTogglePin = useCallback(() => onTogglePinThread?.(thread), [onTogglePinThread, thread])
  const unread = selectUnreadPresentation({
    accountUnread: thread.unread,
    active,
    muted,
  })
  const rowProps = {
    style: { height: FORUM_SIDEBAR_ROW_HEIGHT },
    "data-testid": tid.forumSidebarThread(thread.id),
    "data-pinned": isPinned ? "true" : undefined,
    "aria-current": active ? "page" as const : undefined,
    onContextMenu: !onTogglePinThread
      ? (event: MouseEvent<HTMLElement>) => {
          event.preventDefault()
          event.stopPropagation()
        }
      : undefined,
    className: [
      "relative ml-4 flex w-[calc(100%-1rem)] min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-xs font-medium transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
      onTogglePinThread ? "group-hover/thread-row:pr-8 group-focus-within/thread-row:pr-8" : "",
      active
        ? "bg-sidebar-accent text-foreground"
        : muted
          ? "text-muted-foreground hover:bg-sidebar-accent/60 group-hover/thread-row:bg-sidebar-accent/60 hover:text-foreground group-hover/thread-row:text-foreground"
          : unread.emphasize
            ? "text-foreground hover:bg-sidebar-accent/60 group-hover/thread-row:bg-sidebar-accent/60"
            : "text-muted-foreground hover:bg-sidebar-accent/60 group-hover/thread-row:bg-sidebar-accent/60 hover:text-foreground group-hover/thread-row:text-foreground",
    ].join(" "),
  }
  const content = (
    <>
      <span className="min-w-0 flex-1 truncate">{thread.title}</span>
      {isPinned && (
        <Pin
          data-testid={tid.threadPinnedBadge(thread.id)}
          aria-label="Pinned"
          className={[
            "size-3 shrink-0 text-primary/80",
            onTogglePinThread ? "group-hover/thread-row:hidden group-focus-within/thread-row:hidden" : "",
          ].join(" ")}
        />
      )}
      <ChannelRowFollowingBots channelId={thread.id} active={active} />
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
      {onTogglePinThread && (
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid={tid.threadPinToggle(thread.id)}
          aria-pressed={isPinned}
          tooltip={isPinned ? "Unpin from top" : "Pin to top"}
          className={[
            "pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 size-5 rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-sidebar-accent hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/thread-row:pointer-events-auto group-hover/thread-row:opacity-100 group-focus-within/thread-row:pointer-events-auto group-focus-within/thread-row:opacity-100",
            isPinned ? "text-primary" : "",
          ].join(" ")}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            if (event.detail > 0) event.currentTarget.blur()
            handleTogglePin()
          }}
        >
          {isPinned ? <PinOff className="size-3" /> : <Pin className="size-3" />}
        </IconButton>
      )}
    </div>
  )

  if (!onTogglePinThread) return rowBody

  return (
    <ContextMenu>
      <ContextMenuTrigger
        onPointerEnter={activateMenu}
        onFocusCapture={activateMenu}
        onContextMenuCapture={activateMenu}
        onPointerDownCapture={activateMenu}
        onKeyDownCapture={activateMenu}
        onContextMenu={(event) => event.stopPropagation()}
        render={<div className="w-full" />}
      >
        {rowBody}
      </ContextMenuTrigger>
      {menuActivated && (
        <ContextMenuContent className="w-44">
          <ContextMenuItem onClick={handleTogglePin}>
            {isPinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
            {isPinned ? "Unpin from top" : "Pin to top"}
          </ContextMenuItem>
        </ContextMenuContent>
      )}
    </ContextMenu>
  )
})
