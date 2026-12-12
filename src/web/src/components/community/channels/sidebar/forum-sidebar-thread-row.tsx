"use client"

import { memo, useCallback, useState, type MouseEvent, type ReactNode } from "react"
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
import { useHoverCapable } from "@/hooks/use-hover-capable"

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
  const hoverCapable = useHoverCapable()
  const showInlinePinToggle = Boolean(onTogglePinThread) && hoverCapable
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
    "data-slot": "forum-sidebar-thread-row",
    "data-testid": tid.forumSidebarThread(thread.id),
    "data-active": active ? "true" : undefined,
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
      showInlinePinToggle
        ? isPinned
          ? "pr-9"
          : "group-hover/thread-row:pr-9 group-focus-within/thread-row:pr-9"
        : "",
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
      <ChannelRowFollowingBots channelId={thread.id} active={active} />
      {isPinned && !showInlinePinToggle && (
        <span data-slot="forum-sidebar-pinned-indicator" className="inline-flex size-6 shrink-0 items-center justify-center">
          <Pin
            data-testid={tid.threadPinnedBadge(thread.id)}
            aria-label="Pinned"
            className="size-3 shrink-0 text-primary/80"
          />
        </span>
      )}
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
      {showInlinePinToggle && (
        <div className="pointer-events-none absolute inset-y-0 right-2 flex items-center">
          <IconButton
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid={tid.threadPinToggle(thread.id)}
            aria-pressed={isPinned}
            tooltip={isPinned ? "Unpin from top" : "Pin to top"}
            className={[
              "size-6 rounded-md transition-opacity hover:bg-sidebar-accent hover:text-foreground active:transform-none!",
              isPinned
                ? "pointer-events-auto text-primary/80 opacity-100 hover:text-primary group-hover/thread-row:text-primary group-focus-within/thread-row:text-primary"
                : "pointer-events-none text-muted-foreground opacity-0 focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/thread-row:pointer-events-auto group-hover/thread-row:opacity-100 group-focus-within/thread-row:pointer-events-auto group-focus-within/thread-row:opacity-100",
            ].join(" ")}
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              if (event.detail > 0) event.currentTarget.blur()
              handleTogglePin()
            }}
          >
            <span className="inline-flex items-center justify-center transition-transform duration-75 group-active/button:scale-90 motion-reduce:transition-none">
              {isPinned ? (
                <>
                  <Pin
                    data-testid={tid.threadPinnedBadge(thread.id)}
                    aria-hidden="true"
                    className="size-3 group-hover/thread-row:hidden group-focus-within/thread-row:hidden"
                  />
                  <PinOff
                    aria-hidden="true"
                    className="hidden size-3 group-hover/thread-row:block group-focus-within/thread-row:block"
                  />
                </>
              ) : (
                <Pin aria-hidden="true" className="size-3" />
              )}
            </span>
          </IconButton>
        </div>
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
