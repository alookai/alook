"use client"

import { memo, useCallback, useId, useRef, useState, type PointerEvent } from "react"
import { CircleHelp } from "@/components/icons/lucide"
import { Avatar } from "../../community-avatar"
import { GroupDmAvatar } from "../../group-dm-avatar"
import { CommunityNavigationLink } from "../community-navigation-link"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHorizontalScrollStrip } from "@/hooks/use-horizontal-scroll-strip"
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
const HANDLE_SWIPE_EXPAND_PX = 16

type DragOrigin = {
  pointerId: number
  startX: number
  startY: number
  source: "handle-collapse" | "strip-collapse" | "handle-expand"
}

const PinnedDmAvatarItem = memo(function PinnedDmAvatarItem({
  item,
  collapsed,
  onPickDm,
  shouldSuppressClick,
}: {
  item: UserBarPinnedDmItem
  collapsed: boolean
  onPickDm: (dmId: string) => void
  shouldSuppressClick: () => boolean
}) {
  const hoverCapable = useHoverCapable()
  const { schedule: scheduleHoverDelay, cancel: clearHoverTimer } = useHoverTooltipDelay()
  const itemRef = useRef<HTMLDivElement | null>(null)
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)

  const showTooltip = useCallback(() => {
    clearHoverTimer()
    if (!hoverCapable || collapsed) return
    if (itemRef.current) setAnchorEl(itemRef.current)
  }, [clearHoverTimer, collapsed, hoverCapable])

  const scheduleTooltip = useCallback(() => {
    clearHoverTimer()
    if (!hoverCapable || collapsed) return
    scheduleHoverDelay(showTooltip)
  }, [clearHoverTimer, collapsed, hoverCapable, scheduleHoverDelay, showTooltip])

  const hideTooltip = useCallback(() => {
    clearHoverTimer()
    setAnchorEl((current) => {
      if (current !== null) markHoverTooltipClosed()
      return null
    })
  }, [clearHoverTimer])

  const handleActivate = useCallback(() => {
    if (collapsed || shouldSuppressClick()) return
    hideTooltip()
    onPickDm(item.id)
  }, [collapsed, hideTooltip, item.id, onPickDm, shouldSuppressClick])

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
      onFocus={(event) => {
        try {
          if (!event.target.matches(":focus-visible")) return
        } catch {
          return
        }
        showTooltip()
      }}
      onBlur={hideTooltip}
      onKeyDown={(event) => {
        if (event.key === "Escape") hideTooltip()
      }}
    >
      <CommunityNavigationLink
        href={dmHref(item.id)}
        active={item.active}
        tabIndex={collapsed ? -1 : undefined}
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
      {!collapsed && hoverCapable && anchorEl !== null && (
        <Tooltip open>
          <TooltipContent anchor={anchorEl} side="top" sideOffset={8}>
            {item.name}
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  )
})

function releaseCapture(target: HTMLElement, pointerId: number) {
  try {
    if (target.hasPointerCapture?.(pointerId)) {
      target.releasePointerCapture(pointerId)
    }
  } catch {
    // Synthetic test events may not have active pointer capture.
  }
}

export const UserBarPinnedDmsDrawer = memo(function UserBarPinnedDmsDrawer({
  items,
  snapState,
  onSnapStateChange,
  onPickDm,
  yielded = false,
}: {
  items: readonly UserBarPinnedDmItem[]
  snapState: UserBarPinnedDmSnapState
  onSnapStateChange: (next: UserBarPinnedDmSnapState) => void
  onPickDm: (dmId: string) => void
  yielded?: boolean
}) {
  const stripId = useId()
  const stripRef = useRef<HTMLDivElement | null>(null)
  const dragOriginRef = useRef<DragOrigin | null>(null)
  const suppressClickUntilRef = useRef(0)
  const isMounted = items.length > 0 && !yielded
  const isCollapsed = snapState === "collapsed"

  useHorizontalScrollStrip(stripRef, {
    enabled: isMounted && !isCollapsed,
    contentKey: items.length,
  })

  const shouldSuppressClick = useCallback(() => {
    if (suppressClickUntilRef.current === 0) return false
    const active = Date.now() <= suppressClickUntilRef.current
    suppressClickUntilRef.current = 0
    return active
  }, [])

  const beginDrag = useCallback(
    (source: DragOrigin["source"], capture = false) => (event: PointerEvent<HTMLElement>) => {
      suppressClickUntilRef.current = 0
      if (event.button !== 0 && event.pointerType === "mouse") return
      if (capture) {
        try {
          event.currentTarget.setPointerCapture?.(event.pointerId)
        } catch {
          // Synthetic test events may not register an active pointer id.
        }
      }
      dragOriginRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        source,
      }
    },
    [],
  )

  const evaluateDrag = useCallback(
    (event: PointerEvent<HTMLElement>, finalize: boolean) => {
      const origin = dragOriginRef.current
      if (!origin || origin.pointerId !== event.pointerId) return
      const dx = event.clientX - origin.startX
      const dy = event.clientY - origin.startY
      const absX = Math.abs(dx)
      const absY = Math.abs(dy)
      if (finalize) {
        dragOriginRef.current = null
        releaseCapture(event.currentTarget, event.pointerId)
      }

      if (origin.source === "handle-expand") {
        if (dy <= -HANDLE_SWIPE_EXPAND_PX && absY > absX * 1.25) {
          dragOriginRef.current = null
          releaseCapture(event.currentTarget, event.pointerId)
          suppressClickUntilRef.current = Date.now() + 80
          onSnapStateChange("expanded")
        }
        return
      }

      const threshold = origin.source === "handle-collapse"
        ? HANDLE_SWIPE_COLLAPSE_PX
        : STRIP_SWIPE_COLLAPSE_PX
      const ratio = origin.source === "handle-collapse" ? 1.25 : 1.5
      if (dy >= threshold && absY > absX * ratio) {
        dragOriginRef.current = null
        releaseCapture(event.currentTarget, event.pointerId)
        suppressClickUntilRef.current = Date.now() + 80
        onSnapStateChange("collapsed")
      }
    },
    [onSnapStateChange],
  )

  const moveDrag = useCallback(
    (event: PointerEvent<HTMLElement>) => evaluateDrag(event, false),
    [evaluateDrag],
  )

  const endDrag = useCallback(
    (event: PointerEvent<HTMLElement>) => evaluateDrag(event, true),
    [evaluateDrag],
  )

  const cancelDrag = useCallback((event: PointerEvent<HTMLElement>) => {
    if (dragOriginRef.current?.pointerId === event.pointerId) {
      dragOriginRef.current = null
      releaseCapture(event.currentTarget, event.pointerId)
    }
  }, [])

  if (!isMounted) return null

  const toggleLabel = isCollapsed
    ? `Expand pinned messages (${items.length})`
    : "Collapse pinned messages"

  return (
    <div
      data-testid={tid.userBarPinnedDms}
      data-slot="community-user-bar-pinned-dms"
      data-state={snapState}
      className={styles.dockRoot}
    >
      <div
        data-slot="community-user-bar-pinned-dms-stage"
        className={styles.slideStage}
        aria-hidden={isCollapsed || undefined}
        inert={isCollapsed || undefined}
      >
        <div
          data-slot="community-user-bar-pinned-dms-panel"
          className={styles.panel}
          onPointerDown={beginDrag("strip-collapse")}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={cancelDrag}
        >
          {!isCollapsed && (
            <Popover>
              <PopoverTrigger
                openOnHover
                delay={150}
                data-testid={tid.userBarPinnedDmsHelp}
                data-slot="community-user-bar-pinned-dms-help"
                aria-label="About pinned direct messages"
                className={cn(
                  styles.helpButton,
                  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                )}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => event.stopPropagation()}
              >
                <CircleHelp className="size-3.5" aria-hidden="true" />
              </PopoverTrigger>
              <PopoverContent
                data-testid={tid.userBarPinnedDmsHelpContent}
                side="top"
                align="end"
                className="w-68 max-w-[calc(var(--app-safe-width)-2rem)] p-3 text-xs leading-relaxed"
              >
                <p className="text-muted-foreground">
                  Shortcuts to your pinned Direct Messages. Pin or unpin conversations in Direct Messages to update this list.
                </p>
              </PopoverContent>
            </Popover>
          )}
          <div
            ref={stripRef}
            id={stripId}
            role="list"
            aria-label="Pinned direct messages"
            data-slot="community-user-bar-pinned-dms-strip"
            data-scroll-fade-x="none"
            className={cn(styles.strip, "overflow-x-auto overflow-y-hidden scrollbar-none")}
          >
            {items.map((item) => (
              <PinnedDmAvatarItem
                key={item.id}
                item={item}
                collapsed={isCollapsed}
                onPickDm={onPickDm}
                shouldSuppressClick={shouldSuppressClick}
              />
            ))}
          </div>
        </div>
      </div>

      <div
        data-slot="community-user-bar-pinned-dms-handle-track"
        className={styles.handleTrack}
      >
        <Tooltip>
          <TooltipTrigger
            render={(
              <button
                type="button"
                data-testid={tid.userBarPinnedDmsToggle}
                data-slot="community-user-bar-pinned-dms-handle"
                aria-expanded={!isCollapsed}
                aria-controls={stripId}
                aria-label={toggleLabel}
                className={cn(
                  styles.handleButton,
                  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                )}
                onPointerDown={(event) => {
                  event.stopPropagation()
                  beginDrag(isCollapsed ? "handle-expand" : "handle-collapse", true)(event)
                }}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={cancelDrag}
                onClick={(event) => {
                  event.stopPropagation()
                  if (shouldSuppressClick()) return
                  onSnapStateChange(isCollapsed ? "expanded" : "collapsed")
                }}
                onKeyDown={() => {
                  suppressClickUntilRef.current = 0
                }}
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 30 8"
                  width={30}
                  height={8}
                  fill="none"
                  data-slot="community-user-bar-pinned-dms-grabber"
                  className={styles.grabberGlyph}
                >
                  <path
                    d={isCollapsed ? "M 2 5.25 L 15 2.5 L 28 5.25" : "M 2 3.75 L 15 3.75 L 28 3.75"}
                    className={styles.grabberStroke}
                    stroke="currentColor"
                    strokeWidth={2.5}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            )}
          />
          <TooltipContent side="top" sideOffset={6}>
            {toggleLabel}
          </TooltipContent>
        </Tooltip>
      </div>
    </div>
  )
})
