"use client"

import { memo, useCallback, useId, useRef, useState, type PointerEvent } from "react"
import { Avatar } from "../../community-avatar"
import { GroupDmAvatar } from "../../group-dm-avatar"
import { CommunityNavigationLink } from "../community-navigation-link"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import {
  markHoverTooltipClosed,
  useHoverTooltipDelay,
} from "@/hooks/use-hover-tooltip-delay"
import { dmHref } from "@/lib/community/navigation/community-route"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import type {
  UserBarPinnedDmItem,
  UserBarPinnedDmSnapState,
} from "./use-shell-pinned-dms-controller"
import styles from "./user-bar-pinned-dms-drawer.module.css"

const HANDLE_SWIPE_COLLAPSE_PX = 18
const STRIP_SWIPE_COLLAPSE_PX = 24
const TAB_SWIPE_EXPAND_PX = 16

type DragOrigin = {
  pointerId: number
  startX: number
  startY: number
  source: "handle" | "strip" | "tab"
}

const PinnedDmAvatarItem = memo(function PinnedDmAvatarItem({
  item,
  onPickDm,
  shouldSuppressClick,
}: {
  item: UserBarPinnedDmItem
  onPickDm: (dmId: string) => void
  shouldSuppressClick: () => boolean
}) {
  const hoverCapable = useHoverCapable()
  const { schedule: scheduleHoverDelay, cancel: clearHoverTimer } = useHoverTooltipDelay()
  const itemRef = useRef<HTMLDivElement | null>(null)
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)

  const showTooltip = useCallback(() => {
    clearHoverTimer()
    if (!hoverCapable) return
    if (itemRef.current) setAnchorEl(itemRef.current)
  }, [clearHoverTimer, hoverCapable])

  const scheduleTooltip = useCallback(() => {
    clearHoverTimer()
    if (!hoverCapable) return
    scheduleHoverDelay(showTooltip)
  }, [clearHoverTimer, hoverCapable, scheduleHoverDelay, showTooltip])

  const hideTooltip = useCallback(() => {
    clearHoverTimer()
    setAnchorEl((current) => {
      if (current !== null) markHoverTooltipClosed()
      return null
    })
  }, [clearHoverTimer])

  const handleActivate = useCallback(() => {
    if (shouldSuppressClick()) return
    hideTooltip()
    onPickDm(item.id)
  }, [hideTooltip, item.id, onPickDm, shouldSuppressClick])

  const isGroup = item.kind === "group_dm"
  const ariaLabel = item.unread ? `${item.name}, unread` : item.name

  return (
    <div
      ref={itemRef}
      role="listitem"
      className="relative flex shrink-0 items-center justify-center"
      onPointerEnter={(event) => {
        if (event.pointerType === "touch") return
        scheduleTooltip()
      }}
      onPointerLeave={hideTooltip}
      onPointerDown={hideTooltip}
      onFocus={showTooltip}
      onBlur={hideTooltip}
      onKeyDown={(event) => {
        if (event.key === "Escape") hideTooltip()
      }}
    >
      <CommunityNavigationLink
        href={dmHref(item.id)}
        active={item.active}
        onActivate={handleActivate}
        data-testid={tid.userBarPinnedDmItem(item.id)}
        data-slot="community-user-bar-pinned-dm-item"
        data-active={item.active ? "true" : undefined}
        data-unread={item.unread ? "true" : undefined}
        aria-label={ariaLabel}
        className={cn(
          styles.itemLink,
          isGroup ? "rounded-lg" : "rounded-full",
          item.active && styles.itemActive,
          "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-muted focus-visible:outline-none",
        )}
      >
        {isGroup ? (
          <GroupDmAvatar members={item.memberPreviews ?? []} size={32} />
        ) : (
          <Avatar
            label={item.avatar}
            seed={item.userId}
            size={32}
            presence={item.presence}
            ringColor="var(--user-bar-surface, var(--muted))"
          />
        )}
        {item.unread && (
          <span
            data-slot="community-user-bar-pinned-dm-unread"
            aria-hidden="true"
            className={styles.unreadDot}
          />
        )}
      </CommunityNavigationLink>
      {hoverCapable && anchorEl !== null && (
        <Tooltip open>
          <TooltipContent anchor={anchorEl} side="top" sideOffset={8}>
            {item.name}
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  )
})

export const UserBarPinnedDmsDrawer = memo(function UserBarPinnedDmsDrawer({
  items,
  snapState,
  onSnapStateChange,
  onPickDm,
  yielded = false,
  variant = "all",
}: {
  items: readonly UserBarPinnedDmItem[]
  snapState: UserBarPinnedDmSnapState
  onSnapStateChange: (next: UserBarPinnedDmSnapState) => void
  onPickDm: (dmId: string) => void
  yielded?: boolean
  variant?: "all" | "expanded" | "collapsed"
}) {
  const stripId = useId()
  const dragOriginRef = useRef<DragOrigin | null>(null)
  const suppressNextClickRef = useRef(false)

  const shouldSuppressClick = useCallback(() => {
    if (!suppressNextClickRef.current) return false
    suppressNextClickRef.current = false
    return true
  }, [])

  const beginDrag = useCallback(
    (source: DragOrigin["source"]) => (event: PointerEvent<HTMLElement>) => {
      suppressNextClickRef.current = false
      if (event.button !== 0 && event.pointerType === "mouse") return
      dragOriginRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        source,
      }
    },
    [],
  )

  const moveDrag = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      const origin = dragOriginRef.current
      if (!origin || origin.pointerId !== event.pointerId) return
      const dx = event.clientX - origin.startX
      const dy = event.clientY - origin.startY
      const absX = Math.abs(dx)
      const absY = Math.abs(dy)

      if (origin.source === "tab") {
        if (dy <= -TAB_SWIPE_EXPAND_PX && absY > absX * 1.25) {
          dragOriginRef.current = null
          suppressNextClickRef.current = true
          onSnapStateChange("expanded")
        }
        return
      }

      const threshold = origin.source === "handle" ? HANDLE_SWIPE_COLLAPSE_PX : STRIP_SWIPE_COLLAPSE_PX
      const ratio = origin.source === "handle" ? 1.25 : 1.5
      if (dy >= threshold && absY > absX * ratio) {
        dragOriginRef.current = null
        suppressNextClickRef.current = true
        onSnapStateChange("collapsed")
      }
    },
    [onSnapStateChange],
  )

  const endDrag = useCallback((event: PointerEvent<HTMLElement>) => {
    const origin = dragOriginRef.current
    if (!origin || origin.pointerId !== event.pointerId) return
    const dx = event.clientX - origin.startX
    const dy = event.clientY - origin.startY
    const absX = Math.abs(dx)
    const absY = Math.abs(dy)
    dragOriginRef.current = null

    if (origin.source === "tab") {
      if (dy <= -TAB_SWIPE_EXPAND_PX && absY > absX * 1.25) {
        suppressNextClickRef.current = true
        onSnapStateChange("expanded")
      }
      return
    }

    const threshold = origin.source === "handle" ? HANDLE_SWIPE_COLLAPSE_PX : STRIP_SWIPE_COLLAPSE_PX
    const ratio = origin.source === "handle" ? 1.25 : 1.5
    if (dy >= threshold && absY > absX * ratio) {
      suppressNextClickRef.current = true
      onSnapStateChange("collapsed")
    }
  }, [onSnapStateChange])

  const cancelDrag = useCallback((event: PointerEvent<HTMLElement>) => {
    if (dragOriginRef.current?.pointerId === event.pointerId) {
      dragOriginRef.current = null
    }
  }, [])

  if (items.length === 0 || yielded) return null
  if (variant === "expanded" && snapState !== "expanded") return null
  if (variant === "collapsed" && snapState !== "collapsed") return null

  if (snapState === "collapsed") {
    const expandLabel = `Expand pinned messages (${items.length})`
    return (
      <div
        data-testid={tid.userBarPinnedDms}
        data-slot="community-user-bar-pinned-dms"
        data-state="collapsed"
        className={styles.collapsedInset}
      >
        <Tooltip>
          <TooltipTrigger
            render={(
              <button
                type="button"
                data-testid={tid.userBarPinnedDmsToggle}
                data-slot="community-user-bar-pinned-dms-handle"
                aria-expanded={false}
                aria-label={expandLabel}
                className={cn(
                  styles.collapsedHandle,
                  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                )}
                onPointerDown={(event) => {
                  event.stopPropagation()
                  beginDrag("tab")(event)
                }}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={cancelDrag}
                onClick={(event) => {
                  event.stopPropagation()
                  if (shouldSuppressClick()) return
                  onSnapStateChange("expanded")
                }}
                onKeyDown={() => {
                  suppressNextClickRef.current = false
                }}
              >
                <svg
                  aria-hidden="true"
                  width="30"
                  height="7"
                  viewBox="0 0 30 7"
                  fill="none"
                  className={styles.collapsedChevron}
                >
                  <path
                    d="M 2.5 5 L 15 2.25 L 27.5 5"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            )}
          />
          <TooltipContent side="top" sideOffset={6}>
            {expandLabel}
          </TooltipContent>
        </Tooltip>
      </div>
    )
  }

  return (
    <div
      data-testid={tid.userBarPinnedDms}
      data-slot="community-user-bar-pinned-dms"
      data-state="expanded"
      className={cn(styles.dock, styles.expandedSurface)}
      onPointerDown={beginDrag("strip")}
      onPointerMove={moveDrag}
      onPointerUp={endDrag}
      onPointerCancel={cancelDrag}
    >
      <button
        type="button"
        data-testid={tid.userBarPinnedDmsToggle}
        data-slot="community-user-bar-pinned-dms-handle"
        aria-expanded={true}
        aria-controls={stripId}
        aria-label="Collapse pinned messages"
        className={cn(
          styles.handleButton,
          "rounded-t-xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        )}
        onPointerDown={(event) => {
          event.stopPropagation()
          beginDrag("handle")(event)
        }}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={cancelDrag}
        onClick={() => {
          if (shouldSuppressClick()) return
          onSnapStateChange("collapsed")
        }}
        onKeyDown={() => {
          suppressNextClickRef.current = false
        }}
      >
        <span aria-hidden="true" className={styles.handleBar} />
      </button>
      <div
        id={stripId}
        role="list"
        aria-label="Pinned direct messages"
        data-slot="community-user-bar-pinned-dms-strip"
        className={cn(styles.strip, "overflow-x-auto overflow-y-hidden scrollbar-none")}
      >
        {items.map((item) => (
          <PinnedDmAvatarItem
            key={item.id}
            item={item}
            onPickDm={onPickDm}
            shouldSuppressClick={shouldSuppressClick}
          />
        ))}
      </div>
    </div>
  )
})
