"use client"

import { EmptyState } from "../../empty-state"
import { CommunityNavigationLink } from "../../shell/community-navigation-link"
import { dmHref } from "@/lib/community/navigation/community-route"
import { memo, useCallback, useRef, useState } from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import { PinOff, type LucideIcon } from "lucide-react";
import { Users, Ban, Monitor, Bot, Shield, CalendarDays, MessagesSquare, Pin, Plus } from "@/components/icons/lucide";
import { useSkeletonRevealMotion } from "@/hooks/use-surface-continuity-motion"
import { ConversationResolutionErrorFrame } from "../conversation-resolution-error-frame"
import { Avatar } from "../../community-avatar"
import { GroupDmAvatar } from "../../group-dm-avatar"
import { ChannelRowFollowingBots } from "../channel-following-bots"
import { Badge } from "@/components/ui/badge"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { IconButton } from "@/components/ui/icon-button"
import { Skeleton } from "@/components/ui/skeleton"
import { Separator } from "@/components/ui/separator"
import { ScrollArea, ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { tid } from "@/lib/community/testids"
import type { DM } from "@/lib/community/models/people"
import { selectUnreadPresentation } from "@/lib/community/navigation/unread-presentation"
import { compactRequestCount } from "@/lib/community/social/friend-requests"
import {
  COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
  measureCommunityVirtualizerElement,
  observeCommunityVirtualizerRect,
} from "@/hooks/community/virtualizer-react-options"

const DM_ROW_ESTIMATE = 48
const DM_SIDEBAR_TRAILING_SLOT_CLASS = "inline-flex w-7 shrink-0 items-center justify-center sm:w-6"

type PinnedGroupPosition = "single" | "top" | "middle" | "bottom"

const PINNED_GROUP_RADIUS_CLASS: Record<PinnedGroupPosition, string> = {
  single: "rounded-md",
  top: "rounded-t-md rounded-b-none",
  middle: "rounded-none",
  bottom: "rounded-t-none rounded-b-md",
}

function resolvePinnedGroupPosition(
  isPinned: boolean,
  prevPinned: boolean,
  nextPinned: boolean,
): PinnedGroupPosition | undefined {
  if (!isPinned) return undefined
  if (prevPinned && nextPinned) return "middle"
  if (prevPinned) return "bottom"
  if (nextPinned) return "top"
  return "single"
}

const DmSidebarRow = memo(function DmSidebarRow({
  dm,
  active,
  isBlocked,
  isFirstUnpinned,
  pinnedGroup,
  onPickDm,
  onTogglePinDm,
}: {
  dm: DM
  active: boolean
  isBlocked: boolean
  isFirstUnpinned: boolean
  pinnedGroup?: PinnedGroupPosition
  onPickDm: (id: string) => void
  onTogglePinDm?: (dm: DM) => void
}) {
  const isGroup = dm.kind === "group_dm"
  const isPinned = Boolean(dm.pinnedAt)
  const [menuActivated, setMenuActivated] = useState(false)
  const activateMenu = useCallback(() => {
    if (!menuActivated) setMenuActivated(true)
  }, [menuActivated])
  const unread = selectUnreadPresentation({
    accountUnread: dm.unread === true,
    active,
    muted: !isGroup && isBlocked,
  })
  const handleActivate = useCallback(() => onPickDm(dm.id), [dm.id, onPickDm])
  const handleTogglePin = useCallback(() => onTogglePinDm?.(dm), [dm, onTogglePinDm])
  const previewText = dm.preview || ""

  const rowBody = (
    <div
      className={[
        "group/dm-row relative flex w-full items-center",
        isFirstUnpinned ? "mt-1.5 pt-1.5" : "",
      ].join(" ")}
    >
      {isFirstUnpinned && (
        <Separator className="pointer-events-none absolute inset-x-2 top-0" />
      )}
      <CommunityNavigationLink
        data-testid={tid.dmRow(dm.id)}
        data-pinned={isPinned ? "true" : undefined}
        data-pinned-group={pinnedGroup}
        href={dmHref(dm.id)}
        active={active}
        onActivate={handleActivate}
        className={[
          "flex w-full items-center gap-3 px-2 py-2 transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
          pinnedGroup ? PINNED_GROUP_RADIUS_CLASS[pinnedGroup] : "rounded-md",
          active
            ? "bg-sidebar-accent text-foreground"
            : isPinned
              ? "bg-sidebar-accent/35 text-muted-foreground hover:bg-sidebar-accent/70 hover:text-foreground"
              : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
        ].join(" ")}
      >
        {isGroup ? (
          <GroupDmAvatar members={dm.memberPreviews ?? []} size={32} />
        ) : (
          <Avatar label={dm.avatar} seed={dm.userId} size={32} presence={isBlocked ? undefined : dm.status} ringColor="var(--sidebar)" />
        )}
        <div className="min-w-0 flex-1 text-left">
          <div className="flex items-center gap-1.5">
            <span className="min-w-0 truncate text-sm leading-tight text-foreground">{dm.name}</span>
            {isGroup && dm.memberCount != null && (
              <Badge variant="secondary" className="h-4.5 px-1.5 py-0 leading-none tabular-nums text-muted-foreground">
                {dm.memberCount}
              </Badge>
            )}
            {isPinned && (
              <Pin
                data-testid={tid.dmPinnedBadge(dm.id)}
                aria-label="Pinned"
                className="size-3 shrink-0 text-primary/80"
              />
            )}
          </div>
          <div className="truncate text-xs leading-tight text-muted-foreground">{previewText}</div>
        </div>
        <ChannelRowFollowingBots
          channelId={dm.id}
          active={active}
          showAvatars={isGroup}
          className={isGroup || unread.showDot || isBlocked ? undefined : "w-7 justify-center sm:w-6"}
        />
        {!isGroup && isBlocked && (
          <span data-slot="dm-sidebar-blocked-indicator" className={DM_SIDEBAR_TRAILING_SLOT_CLASS}>
            <Ban className="size-4 text-destructive" />
          </span>
        )}
        {unread.showDot && (
          <span data-slot="dm-sidebar-unread-indicator" className={DM_SIDEBAR_TRAILING_SLOT_CLASS}>
            <span className="size-2 shrink-0 rounded-full bg-primary" />
          </span>
        )}
      </CommunityNavigationLink>
      {onTogglePinDm && (
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid={tid.dmPinToggle(dm.id)}
          tooltip={isPinned ? "Unpin from top" : "Pin to top"}
          className={[
            "absolute right-1.5 top-1/2 -translate-y-1/2 size-6 rounded-md bg-sidebar/90 text-muted-foreground opacity-0 transition-opacity hover:bg-sidebar-accent hover:text-foreground focus-visible:opacity-100 group-hover/dm-row:opacity-100",
            isPinned ? "text-primary" : "",
          ].join(" ")}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            handleTogglePin()
          }}
        >
          {isPinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
        </IconButton>
      )}
    </div>
  )

  if (!onTogglePinDm) return rowBody

  return (
    <ContextMenu>
      <ContextMenuTrigger
        onPointerEnter={activateMenu}
        onFocusCapture={activateMenu}
        onContextMenuCapture={activateMenu}
        onPointerDownCapture={activateMenu}
        onKeyDownCapture={activateMenu}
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

export const DmSidebar = memo(function DmSidebar({
  dms, activeDm, blockedUserIds, loading, onPickDm, onTogglePinDm, onCreateGroupDm, onShowFriends, onShowMachines, onShowBots, onShowPrivacy, onShowSchedule,
  friendsActive, machinesActive, botsActive, privacyActive, scheduleActive,
  friendRequestCount = 0,
  loadError,
}: {
  dms: DM[]
  activeDm: string | null
  blockedUserIds?: Set<string>
  loading?: boolean
  loadError?: { retrying: boolean; onRetry: () => void }
  onPickDm: (id: string) => void
  onTogglePinDm?: (dm: DM) => void
  onCreateGroupDm?: () => void
  onShowFriends: () => void
  onShowMachines?: () => void
  onShowBots?: () => void
  onShowPrivacy?: () => void
  onShowSchedule?: () => void
  friendsActive?: boolean
  friendRequestCount?: number
  machinesActive?: boolean
  botsActive?: boolean
  privacyActive?: boolean
  scheduleActive?: boolean
}) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const listContentRef = useRef<HTMLDivElement>(null)
  useSkeletonRevealMotion({ ref: listContentRef, loading: Boolean(loading && dms.length === 0) })
  const isFriendsActive = friendsActive ?? (activeDm === null && !machinesActive && !botsActive && !privacyActive && !scheduleActive)
  const requestCount = compactRequestCount(friendRequestCount)
  const shortcuts: Array<{
    href: string; label: string; Icon: LucideIcon; active?: boolean; onActivate: () => void
    testId?: string; ariaLabel?: string; badge?: string | null
  }> = [
    { href: "/c/me/friends", label: "Friends", Icon: Users, active: isFriendsActive, onActivate: onShowFriends,
      ariaLabel: requestCount ? `Friends, ${requestCount} new requests` : "Friends", badge: requestCount },
    ...(onShowMachines ? [{ href: "/c/me/machines", label: "Machines", Icon: Monitor, active: machinesActive, onActivate: onShowMachines, testId: tid.machineGuideIntroSource }] : []),
    ...(onShowBots ? [{ href: "/c/me/bots", label: "My Bots", Icon: Bot, active: botsActive, onActivate: onShowBots }] : []),
    ...(onShowSchedule ? [{ href: "/c/me/schedule", label: "Schedule", Icon: CalendarDays, active: scheduleActive, onActivate: onShowSchedule, testId: tid.scheduleShortcut }] : []),
    ...(onShowPrivacy ? [{ href: "/c/me/privacy", label: "Privacy", Icon: Shield, active: privacyActive, onActivate: onShowPrivacy }] : []),
  ]
  const activeShortcut = shortcuts.findIndex((shortcut) => shortcut.active)
  // eslint-disable-next-line react-hooks/incompatible-library -- supported TanStack Virtual imperative adapter
  const virtualizer = useVirtualizer({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    enabled: dms.length > 0,
    count: dms.length,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => DM_ROW_ESTIMATE,
    overscan: 10,
    initialRect: { width: 240, height: 600 },
    measureElement: measureCommunityVirtualizerElement,
    observeElementRect: observeCommunityVirtualizerRect,
  })
  const virtualItems = virtualizer.getVirtualItems()
  return (
    <aside className="@container/sidebar-list flex min-h-0 min-w-0 flex-1 flex-col">
      <div data-slot="dm-sidebar-shortcuts" className="shrink-0 px-2 pt-4">
        <div className="relative isolate flex flex-col gap-1">
          <span
            aria-hidden
            data-slot="dm-sidebar-shortcut-indicator"
            className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-9 rounded-md bg-sidebar-accent transition-[transform,opacity] duration-200 ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none"
            style={{ transform: `translateY(${Math.max(activeShortcut, 0) * 2.5}rem)`, opacity: activeShortcut < 0 ? 0 : 1 }}
          />
          {shortcuts.map((shortcut) => (
            <CommunityNavigationLink
              key={shortcut.href}
              data-testid={shortcut.testId}
              aria-label={shortcut.ariaLabel}
              href={shortcut.href}
              prefetchMode="visible"
              active={shortcut.active}
              onActivate={shortcut.onActivate}
              className={[
                "flex h-9 w-full items-center gap-3 rounded-md px-2 text-sm font-medium transition-[color,background-color,transform] duration-150 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none",
                shortcut.active ? "text-foreground" : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
              ].join(" ")}
            >
              <span className="flex size-8 shrink-0 items-center justify-center">
                <shortcut.Icon className="size-5" />
              </span>
              <span className="min-w-0 flex-1 truncate">{shortcut.label}</span>
              {shortcut.badge && (
                <>
                  {" "}
                  <span data-slot="dm-sidebar-shortcut-badge-slot" className="ml-auto inline-flex min-w-7 shrink-0 items-center justify-center sm:min-w-6">
                    <span data-testid={tid.friendsShortcutBadge} className="grid h-5 min-w-5 place-items-center rounded-full bg-primary px-1 text-xs font-semibold tabular-nums text-primary-foreground">
                      {shortcut.badge}
                    </span>
                  </span>
                </>
              )}
            </CommunityNavigationLink>
          ))}
        </div>
        <Separator className="my-2" />
        {onCreateGroupDm && (
          <div
            data-slot="dm-sidebar-contacts-header"
            className="flex items-center justify-between px-2 pt-1 pb-1.5 text-xs font-semibold text-muted-foreground/80 select-none"
          >
            <span>Direct Messages</span>
            <IconButton
              type="button"
              variant="secondary"
              size="icon-xs"
              data-testid={tid.groupDmCreateOpen}
              tooltip="New group chat"
              className="size-7 rounded-md border-border text-secondary-foreground sm:size-6"
              onClick={onCreateGroupDm}
            >
              <Plus className="size-3.5" />
            </IconButton>
          </div>
        )}
      </div>
      <ScrollAreaRoot className="flex min-h-0 flex-1 flex-col">
        <ScrollAreaViewport ref={viewportRef} data-slot="dm-sidebar-list" className="flex min-h-0 flex-1 flex-col overflow-x-clip overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4 px-2 pb-4">
          <ScrollAreaContent ref={listContentRef} className="flex min-h-full flex-1 flex-col">
            {loadError ? (
              <ConversationResolutionErrorFrame as="div" title="Couldn't load direct messages" {...loadError} />
            ) : loading && dms.length === 0 ? (
              <DmRowsSkeleton />
            ) : dms.length === 0 ? (
              <EmptyState icon={MessagesSquare} label="Your direct messages will appear here." />
            ) : (
              <div ref={virtualizer.containerRef} className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
                {virtualItems.map((virtualItem) => {
                  const d = dms[virtualItem.index]
                  if (!d) return null
                  const prev = virtualItem.index > 0 ? dms[virtualItem.index - 1] : undefined
                  const next = virtualItem.index + 1 < dms.length ? dms[virtualItem.index + 1] : undefined
                  const isFirstUnpinned = !d.pinnedAt && Boolean(prev?.pinnedAt)
                  const pinnedGroup = resolvePinnedGroupPosition(
                    Boolean(d.pinnedAt),
                    Boolean(prev?.pinnedAt),
                    Boolean(next?.pinnedAt),
                  )
                  return (
                    <div
                      key={d.id}
                      data-index={virtualItem.index}
                      ref={virtualizer.measureElement}
                      className="absolute top-0 left-0 w-full"
                      style={{ transform: `translateY(${virtualItem.start}px)` }}
                    >
                      <DmSidebarRow
                        dm={d}
                        active={d.id === activeDm}
                        isBlocked={d.kind !== "group_dm" && (blockedUserIds?.has(d.userId) ?? false)}
                        isFirstUnpinned={isFirstUnpinned}
                        pinnedGroup={pinnedGroup}
                        onPickDm={onPickDm}
                        onTogglePinDm={onTogglePinDm}
                      />
                    </div>
                  )
                })}
              </div>
            )}
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar orientation="vertical" />
      </ScrollAreaRoot>
    </aside>
  )
})

export function DmSidebarSkeleton() {
  return (
    <aside
      data-testid={tid.dmSidebarPending}
      aria-label="Loading direct messages"
      aria-busy={true}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div className="shrink-0 px-2 pt-4">
        <div className="flex flex-col gap-1">
          <Skeleton className="h-9 w-full rounded-md" />
          <Skeleton className="h-9 w-full rounded-md" />
          <Skeleton className="h-9 w-full rounded-md" />
          <Skeleton className="h-9 w-full rounded-md" />
          <Skeleton className="h-9 w-full rounded-md" />
        </div>
        <Separator className="my-2" />
      </div>
      <ScrollArea className="flex min-h-0 flex-1 flex-col" viewportClassName="min-h-0 flex-1 scroll-fade-y scroll-fade-4 px-2 pb-4">
        <DmRowsSkeleton />
      </ScrollArea>
    </aside>
  )
}

function DmRowsSkeleton() {
  return (
    <>
      {Array.from({ length: 5 }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 rounded-md px-2 py-2">
          <Skeleton className="size-8 shrink-0 rounded-full" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton className="h-3.5 w-3/5 rounded" />
            <Skeleton className="h-3 w-4/5 rounded" />
          </div>
        </div>
      ))}
    </>
  )
}
