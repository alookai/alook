"use client"

import { searchCommunityUsers } from "@/lib/community/social/user-search"
import { useCommunityPreviewProfiles } from "@/stores/community/profile-preview"

import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useVirtualizer } from "@tanstack/react-virtual"

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { captureCommunityLiveSnapshotToken, assertCommunityLiveSnapshotTokenCurrent } from "@/lib/community-db/sync"
import { isAbortError } from "@/lib/errors"
import type React from "react"
import { Users, MessagesSquare, ChevronLeft, Check, LoaderCircle, X, AtSign, UserMinus, Ban, UserPlus, Search, MoreVertical } from "@/components/icons/lucide";
import { toastApiError } from "@/lib/api/client"

import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { FieldError } from "@/components/ui/field"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsList, TabsTrigger, TabsCount, TabsContent } from "@/components/ui/tabs"
import { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, isKeyboardContextMenu } from "@/components/ui/context-menu"
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Avatar } from "../community-avatar"
import { EmptyState } from "../empty-state"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"
import { FriendRowsSkeleton, FriendsPageSkeleton } from "./friends-page-skeleton"
import { useSkeletonRevealMotion } from "@/hooks/use-surface-continuity-motion"
import { hasStatus } from "./status-presets"
import type { Friend, PendingRequest, BlockedUser } from "@/lib/community/models/people"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { isSelfBotFriendship, isPresenceOffline, MIN_SEARCH_LENGTH } from "@alook/shared"
import { useCanonicalProfilesProjection } from "@/lib/community-db/projections"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { actionableIncomingRequests, compactRequestCount } from "@/lib/community/social/friend-requests"
import { useFriendRequestActionState } from "@/hooks/community/use-friend-request-action-state"
import { useDebouncedValue } from "@/hooks/use-debounced-value"
import {
  COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
  measureCommunityVirtualizerElement,
  observeCommunityVirtualizerRect,
} from "@/hooks/community/virtualizer-react-options"
import { tid } from "@/lib/community/testids"

const FRIEND_ROW_ESTIMATE = 52
const BLOCKED_ROW_ESTIMATE = 52
const PENDING_ROW_ESTIMATE = 56
const FILTER_DEBOUNCE_MS = 150

const FriendRow = memo(function FriendRow({
  friend,
  onDm,
  onSelectContextFriend,
  onRequestRemove,
  onBlock,
}: {
  friend: Friend
  onDm?: (userId: string) => void
  onSelectContextFriend: (friend: Friend | null) => void
  onRequestRemove: (friend: Friend) => void
  onBlock?: (id: string) => void
}) {
  const isSelfBot = isSelfBotFriendship(friend.id)
  const offline = isPresenceOffline(friend.status)
  const selectTarget = () => onSelectContextFriend(isSelfBot ? null : friend)
  return (
    <div
      onPointerDownCapture={(event) => {
        if (event.button === 2 || (event.button === 0 && event.ctrlKey)) selectTarget()
      }}
      onTouchStartCapture={selectTarget}
      onContextMenuCapture={selectTarget}
      onKeyDownCapture={(event) => {
        if (isKeyboardContextMenu(event.nativeEvent)) selectTarget()
      }}
      className="flex w-full items-center gap-2 rounded-md px-2 py-2 transition-colors duration-150 hover:bg-accent motion-reduce:transition-none"
    >
      <button
        type="button"
        onClick={() => { if (friend.userId) onDm?.(friend.userId) }}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0"
      >
        <Avatar label={friend.avatar} seed={friend.userId} size={32} presence={friend.status} dim={offline} />
        <div className="min-w-0 flex-1">
          <div className={`truncate text-sm font-medium ${offline ? "text-muted-foreground" : ""}`}>
            {friend.name}
            {friend.discriminator && (
              <span className="ml-1 text-xs font-normal tracking-wide text-muted-foreground">
                #{friend.discriminator}
              </span>
            )}
          </div>
          {hasStatus(friend.statusEmoji, friend.statusText) && (
            <div className="truncate text-xs text-muted-foreground">{friend.statusEmoji} {friend.statusText}</div>
          )}
        </div>
        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-secondary text-muted-foreground"><MessagesSquare className="size-4" /></span>
      </button>
      {!isSelfBot && (
        <FriendActionsDropdown
          friend={friend}
          onRequestRemove={onRequestRemove}
          onBlock={onBlock}
        />
      )}
    </div>
  )
})

function FriendActionsDropdown({
  friend,
  onRequestRemove,
  onBlock,
}: {
  friend: Friend
  onRequestRemove: (friend: Friend) => void
  onBlock?: (id: string) => void
}) {
  const hoverCapable = useHoverCapable()
  const triggerButton = (
    <Button
      variant="ghost"
      size="icon"
      aria-label={`More actions for ${friend.name}`}
      data-testid={tid.friendActionsMenu(friend.id)}
      onClick={(event) => event.stopPropagation()}
      className="size-11 shrink-0 rounded-full text-muted-foreground hover:text-foreground sm:size-8"
    >
      <MoreVertical className="size-4" />
    </Button>
  )
  return (
    <DropdownMenu>
      {hoverCapable ? (
        <Tooltip>
          <DropdownMenuTrigger render={<TooltipTrigger render={triggerButton} />} />
          <TooltipContent>More actions</TooltipContent>
        </Tooltip>
      ) : (
        <DropdownMenuTrigger render={triggerButton} />
      )}
      <DropdownMenuContent
        align="end"
        className="w-44"
        onClick={(event) => event.stopPropagation()}
      >
        <DropdownMenuItem
          data-testid={tid.friendRemoveMenuItem(friend.id)}
          onClick={() => onRequestRemove(friend)}
        >
          <UserMinus className="size-4" /> Remove friend
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          onClick={() => onBlock?.(friend.userId ?? friend.id)}
        >
          <Ban className="size-4" /> Block
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const BlockedFriendRow = memo(function BlockedFriendRow({
  user,
  onUnblock,
}: {
  user: BlockedUser
  onUnblock?: (id: string) => void
}) {
  return (
    <div className="flex items-center gap-3 rounded-md px-2 py-2 hover:bg-accent">
      <Avatar label={user.avatar} seed={user.userId} size={32} dim />
      <div className="min-w-0 flex-1 truncate text-sm font-medium">{user.name}</div>
      <Button variant="secondary" size="sm" onClick={() => onUnblock?.(user.userId ?? user.id)}>Unblock</Button>
    </div>
  )
})

const OutgoingRequestRow = memo(function OutgoingRequestRow({
  request,
  onCancelRequest,
}: {
  request: PendingRequest
  onCancelRequest?: (req: { id: string }) => void
}) {
  return (
    <div className="flex items-center gap-3 rounded-md px-2 py-2 hover:bg-accent">
      <Avatar label={request.avatar} seed={request.userId} size={32} />
      <div className="min-w-0 flex-1 truncate text-sm font-medium">{request.name}</div>
      <IconButton variant="secondary" size="icon-sm" onClick={() => onCancelRequest?.({ id: request.id })} className="rounded-full" tooltip="Cancel request" aria-label="Cancel"><X className="size-4" /></IconButton>
    </div>
  )
})

function FriendSection({ title, count, emptyLabel, emptyDescription, emptyAction, children }: {
  title: string
  count: number
  emptyLabel: string
  emptyDescription?: string
  emptyAction?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mb-2 text-xs font-semibold tabular-nums text-muted-foreground">{title}</div>
      {count === 0 ? <EmptyState icon={Users} label={emptyLabel} description={emptyDescription} action={emptyAction} /> : <div className="flex flex-col gap-1">{children}</div>}
    </div>
  )
}

export function FriendsPage({
  friends, pending, blocked, loading, onBack, reserveBackSlot = false,
  activeTab, onActiveTabChange, onOpenProfile,
  onAccept, onReject, onCancelRequest, onUnblock, onSendRequest, onRemoveFriend, onBlock, onDm,
}: {
  friends: Friend[]
  pending: PendingRequest[]
  blocked: BlockedUser[]
  loading?: boolean
  onBack?: () => void
  reserveBackSlot?: boolean
  onOpenProfile?: OpenProfile
  activeTab?: "all" | "new"
  onActiveTabChange?: (tab: "all" | "new") => void
  onAccept?: (id: string) => Promise<unknown>
  onReject?: (id: string) => Promise<unknown>
  onCancelRequest?: (req: { id: string }) => void
  onUnblock?: (id: string) => void
  /** Resolves false when the request failed, so the field can say so inline. */
  onSendRequest?: (target: { userId: string; username: string }) => void | Promise<boolean | void>
  onRemoveFriend?: (id: string) => void | Promise<unknown>
  onBlock?: (id: string) => void
  onDm?: (userId: string) => void
}) {
  const previewProfiles = useCommunityPreviewProfiles()
  const profileQueryClient = useQueryClient()
  const viewportRef = useRef<HTMLDivElement>(null)
  const [filter, setFilter] = useAtom(useCreateAtom(""))
  const [presenceFilter, setPresenceFilter] = useAtom(useCreateAtom<"all" | "online">("all"))
  const debouncedFilter = useDebouncedValue(filter, FILTER_DEBOUNCE_MS, (value) => value.trim() === "")
  const onlineCount = useMemo(
    () => friends.reduce((count, f) => count + (isPresenceOffline(f.status) ? 0 : 1), 0),
    [friends],
  )
  const filteredFriends = useMemo(() => {
    const q = debouncedFilter.trim().toLowerCase()
    const base = presenceFilter === "online"
      ? friends.filter((f) => !isPresenceOffline(f.status))
      : friends
    if (!q) return base
    return base.filter((f) =>
      f.name.toLowerCase().includes(q)
      || (f.sub ?? "").toLowerCase().includes(q)
      || (f.discriminator ? `#${f.discriminator}`.includes(q) : false)
    )
  }, [friends, debouncedFilter, presenceFilter])

  const contextFriendRef = useRef<Friend | null>(null)
  const [contextFriend, setContextFriend] = useState<Friend | null>(null)
  const handleSelectContextFriend = useCallback((friend: Friend | null) => {
    contextFriendRef.current = friend
    setContextFriend((current) => (current === friend ? current : friend))
  }, [])
  const [pendingRemove, setPendingRemove] = useState<Friend | null>(null)
  const [removing, setRemoving] = useState(false)
  const removingRef = useRef(false)
  const activeRemoveTarget = pendingRemove && (removing || friends.some((f) => f.id === pendingRemove.id))
    ? pendingRemove
    : null
  const handleRequestRemove = useCallback((friend: Friend) => {
    if (isSelfBotFriendship(friend.id) || removingRef.current) return
    setPendingRemove(friend)
  }, [])
  const confirmRemove = async () => {
    if (!activeRemoveTarget || removingRef.current) return
    removingRef.current = true
    setRemoving(true)
    try {
      await onRemoveFriend?.(activeRemoveTarget.id)
      setPendingRemove(null)
    } catch {
      // Caller surfaces the API error; keep the dialog interactive for retry/cancel.
    } finally {
      removingRef.current = false
      setRemoving(false)
    }
  }

  const [addValue, setAddValue] = useAtom(useCreateAtom(""))
  const addInputRef = useRef<HTMLInputElement>(null)
  const addInputComposingRef = useRef(false)
  const suppressImeCommitRef = useRef<"none" | "sync-blur" | "pending" | "saw-change" | "saw-end">("none")
  const pendingResultTapRef = useRef(false)
  const pendingTapCleanupRef = useRef<(() => void) | null>(null)
  const clearPendingResultTap = useCallback(() => {
    pendingResultTapRef.current = false
    pendingTapCleanupRef.current?.()
    pendingTapCleanupRef.current = null
  }, [])
  const setAddInputNode = useCallback((node: HTMLInputElement | null) => {
    addInputRef.current = node
    return () => {
      addInputRef.current = null
      clearPendingResultTap()
    }
  }, [clearPendingResultTap])
  const armPendingResultTap = (pointerId: number, target: HTMLButtonElement) => {
    clearPendingResultTap()
    pendingResultTapRef.current = true
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined
    const onPointerCancel = (event: PointerEvent) => { if (event.pointerId === pointerId) clearPendingResultTap() }
    const onPointerUp = (event: PointerEvent) => {
      if (event.pointerId === pointerId) {
        if (!(event.target instanceof Node) || !target.contains(event.target)) clearPendingResultTap()
        else { clearTimeout(fallbackTimer); fallbackTimer = setTimeout(clearPendingResultTap, 300) }
      }
    }
    window.addEventListener("pointercancel", onPointerCancel, true)
    window.addEventListener("pointerup", onPointerUp, true)
    pendingTapCleanupRef.current = () => {
      window.removeEventListener("pointercancel", onPointerCancel, true)
      window.removeEventListener("pointerup", onPointerUp, true)
      clearTimeout(fallbackTimer)
    }
  }

  const [sendState, setSendState] = useAtom(useCreateAtom<{ status: "idle" | "sending" | "sent" | "failed"; name?: string }>({ status: "idle" }))
  const [searchTerm, setSearchTerm] = useAtom(useCreateAtom(""))
  const profileProjection = useCanonicalProfilesProjection()
  const profilesByUserId = profileProjection.data

  const relById = useMemo(() => {
    const m = new Map<string, "friend" | "pending" | "blocked">()
    for (const p of pending) if (p.userId) m.set(p.userId, "pending")
    for (const f of friends) if (f.userId) m.set(f.userId, "friend")
    for (const b of blocked) if (b.userId) m.set(b.userId, "blocked")
    return m
  }, [friends, pending, blocked])

  const incoming = useMemo(() => actionableIncomingRequests(pending), [pending])
  const outgoing = useMemo(() => pending.filter((p) => p.kind === "outgoing"), [pending])
  const incomingActions = useFriendRequestActionState({
    rows: incoming,
    onAccept,
    onReject,
  })
  const incomingCount = compactRequestCount(incomingActions.items.length)

  useEffect(() => {
    const q = addValue.trim()
    if (q.length < MIN_SEARCH_LENGTH) { setSearchTerm(""); return }
    const timer = setTimeout(() => setSearchTerm(q), 300)
    return () => clearTimeout(timer)
  }, [addValue, setSearchTerm])

  const searchQuery = useQuery({
    queryKey: ["community", "user-search", searchTerm],
    enabled: searchTerm.length >= MIN_SEARCH_LENGTH,
    retry: false,
    queryFn: async ({ signal }) => {
      if (previewProfiles) return { ids: [...previewProfiles.values()].filter((profile) => profile.name?.toLowerCase().includes(searchTerm.toLowerCase())).map((profile) => profile.id), observed: true }

      const token = captureCommunityLiveSnapshotToken(profileQueryClient)
      const assertActive = () => assertCommunityLiveSnapshotTokenCurrent(profileQueryClient, token, signal)
      try {
        const result = await searchCommunityUsers(searchTerm, profileQueryClient, { signal, assertActive }, token)
        assertActive()
        return result
      } catch (error) {
        assertActive()
        if (!isAbortError(error)) toastApiError(error, "Search failed", assertActive)
        throw error
      }
    },
  })
  const searchComplete = !!searchQuery.data && profileProjection.isReady && profileProjection.isEnabled && !profileProjection.isError
    && searchQuery.data.ids.every(id => (previewProfiles ?? profileProjection.resourceProfiles).has(id))
  const isCurrentSearch = () => {
    const state = profileQueryClient.getQueryState<typeof searchQuery.data>(["community", "user-search", searchTerm])
    return searchComplete && (previewProfiles || getCommunityDbRegistry(profileQueryClient) === profileProjection.registry)
      && state?.status === "success" && !state.isInvalidated && state.data === searchQuery.data && state.data?.observed === true
  }
  const searchActionable = !!isCurrentSearch()
  const searchResults = searchTerm === addValue.trim() && searchTerm.length >= MIN_SEARCH_LENGTH && searchComplete ? searchQuery.data!.ids : []

  // eslint-disable-next-line react-hooks/incompatible-library -- supported TanStack Virtual imperative adapter
  const friendsVirtualizer = useVirtualizer({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    count: filteredFriends.length,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => FRIEND_ROW_ESTIMATE,
    overscan: 8,
    initialRect: { width: 520, height: 600 },
    measureElement: measureCommunityVirtualizerElement,
    observeElementRect: observeCommunityVirtualizerRect,
  })
  const friendsTotalSize = friendsVirtualizer.getTotalSize()
  const blockedVirtualizer = useVirtualizer({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    count: blocked.length,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => BLOCKED_ROW_ESTIMATE,
    scrollMargin: friendsTotalSize,
    overscan: 6,
    initialRect: { width: 520, height: 600 },
    measureElement: measureCommunityVirtualizerElement,
    observeElementRect: observeCommunityVirtualizerRect,
  })
  const incomingVirtualizer = useVirtualizer({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    count: incomingActions.items.length,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => PENDING_ROW_ESTIMATE,
    overscan: 6,
    initialRect: { width: 520, height: 600 },
    measureElement: measureCommunityVirtualizerElement,
    observeElementRect: observeCommunityVirtualizerRect,
  })
  const incomingTotalSize = incomingVirtualizer.getTotalSize()
  const outgoingVirtualizer = useVirtualizer({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    count: outgoing.length,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => PENDING_ROW_ESTIMATE,
    scrollMargin: incomingTotalSize,
    overscan: 6,
    initialRect: { width: 520, height: 600 },
    measureElement: measureCommunityVirtualizerElement,
    observeElementRect: observeCommunityVirtualizerRect,
  })

  const showSkeleton = Boolean(loading && friends.length === 0 && pending.length === 0 && blocked.length === 0)
  const contentRef = useRef<HTMLDivElement>(null)
  useSkeletonRevealMotion({ ref: contentRef, loading: showSkeleton })

  if (showSkeleton) {
    return <FriendsPageSkeleton reserveBackSlot={reserveBackSlot || Boolean(onBack)} />
  }

  const sendRequest = (u: { id: string; name: string; discriminator: string }) => {
    clearPendingResultTap()
    if (!isCurrentSearch() || searchTerm !== addValue.trim() || !searchQuery.data?.ids.includes(u.id)) return
    const username = `${u.name}#${u.discriminator}`
    suppressImeCommitRef.current = addInputComposingRef.current ? "pending" : "sync-blur"
    setAddValue("")
    setSearchTerm("")
    setSendState({ status: "sending", name: username })
    try {
      addInputRef.current?.blur()
    } finally {
      if (suppressImeCommitRef.current === "sync-blur") suppressImeCommitRef.current = "none"
    }
    void Promise.resolve(onSendRequest?.({ userId: u.id, username }))
      .then((ok) => setSendState({ status: ok === false ? "failed" : "sent", name: username }))
      .catch(() => setSendState({ status: "failed", name: username }))
  }
  const typedTerm = addValue.trim()
  const searchSettled = searchTerm === typedTerm && searchTerm.length >= MIN_SEARCH_LENGTH && !searchQuery.isFetching
  const notFound = searchSettled && searchComplete && !searchQuery.isError && searchResults.length === 0
  const searchFailed = searchSettled && searchQuery.isError
  const searching = typedTerm.length >= MIN_SEARCH_LENGTH && !searchSettled

  const friendVirtualItems = friendsVirtualizer.getVirtualItems()
  const blockedVirtualItems = blockedVirtualizer.getVirtualItems()
  const incomingVirtualItems = incomingVirtualizer.getVirtualItems()
  const outgoingVirtualItems = outgoingVirtualizer.getVirtualItems()

  return (
    <Tabs
      ref={contentRef}
      defaultValue="all"
      value={activeTab}
      onValueChange={(value) => onActiveTabChange?.(value as "all" | "new")}
      className="min-h-0 flex-1 alook-rounded-inherit"
    >
      <div className="shrink-0 px-4 max-sm:border-b max-sm:border-border/40">
        <header data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex h-12 items-center gap-2 sm:h-auto sm:min-h-12 sm:border-b sm:border-border/40 sm:pt-4 sm:pb-2.5`}>
          {onBack && (
            <Button variant="ghost" size="icon-sm" onClick={onBack} className="shrink-0 text-muted-foreground hover:text-foreground sm:hidden" aria-label="Back"><ChevronLeft className="size-5" /></Button>
          )}
          <TabsList variant="line" className="h-9 group-data-horizontal/tabs:h-9">
            <TabsTrigger value="all" className="h-full px-3.5">All</TabsTrigger>
            <TabsTrigger value="new" className="h-full px-3.5">
              <span className="inline-flex items-center gap-1.5">
                New
                {incomingCount && (
                  <TabsCount data-testid={tid.friendsNewBadge}>
                    {incomingCount}
                  </TabsCount>
                )}
              </span>
            </TabsTrigger>
          </TabsList>
        </header>
      </div>

      <ScrollArea viewportRef={viewportRef} className="min-h-0 flex-1" viewportClassName="scroll-fade-y scroll-fade-4" contentClassName="flex min-h-full flex-col p-4">
        <div data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex flex-1 flex-col`}>
          <TabsContent value="all" className={blocked.length === 0 ? "flex flex-col" : undefined}>
          <div className="mb-4 flex flex-col gap-3">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="h-11 pl-9"
                placeholder="Search friends"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
            <Tabs
              value={presenceFilter}
              onValueChange={(value) => {
                if (value === "all" || value === "online") setPresenceFilter(value)
              }}
              data-slot="friends-presence-filter"
              className="w-fit"
            >
              <TabsList
                aria-label="Filter friends by status"
                className="group-data-horizontal/tabs:h-11 sm:group-data-horizontal/tabs:h-9"
              >
                <TabsTrigger value="all" className="h-9 px-3 text-xs tabular-nums sm:h-7">
                  All {friends.length}
                </TabsTrigger>
                <TabsTrigger value="online" className="h-9 gap-1.5 px-3 text-xs tabular-nums sm:h-7">
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-status-online" />
                  Online {onlineCount}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          {loading && friends.length === 0 ? (
            <div className="flex min-h-0 flex-col">
              <div className="mb-2 text-xs font-semibold text-muted-foreground">All friends — …</div>
              <FriendRowsSkeleton />
            </div>
          ) : (
            <FriendSection
              title={presenceFilter === "online" ? `Online friends — ${filteredFriends.length}` : `All friends — ${filteredFriends.length}`}
              count={filteredFriends.length}
              emptyLabel={debouncedFilter.trim()
                ? "No friends match that search."
                : presenceFilter === "online"
                  ? "No friends are online right now."
                  : "No friends yet"}
              emptyDescription={!debouncedFilter.trim() && presenceFilter === "all"
                ? "Add people by username to message them directly or invite them to servers."
                : undefined}
              emptyAction={debouncedFilter.trim()
                ? (
                  <Button type="button" variant="outline" size="sm" className="h-11 px-4 sm:h-9" onClick={() => setFilter("")}>
                    Clear search
                  </Button>
                )
                : presenceFilter === "online"
                  ? (
                    <Button type="button" variant="outline" size="sm" className="h-11 px-4 sm:h-9" onClick={() => setPresenceFilter("all")}>
                      Show all friends
                    </Button>
                  )
                  : onActiveTabChange
                    ? (
                      <Button type="button" size="sm" className="h-11 px-4 sm:h-9" data-testid={tid.friendsEmptyAdd} onClick={() => onActiveTabChange("new")}>
                        <UserPlus aria-hidden="true" className="size-4" />
                        Add a friend
                      </Button>
                    )
                    : undefined}
            >
              <ContextMenu
                onOpenChange={(open, details) => {
                  if (open && !contextFriendRef.current) details.cancel()
                  if (!open) handleSelectContextFriend(null)
                }}
              >
                <ContextMenuTrigger
                  onTouchStartCapture={() => handleSelectContextFriend(null)}
                  render={
                    <div
                      ref={friendsVirtualizer.containerRef}
                      className="relative w-full shrink-0"
                      style={{ height: friendsTotalSize }}
                    />
                  }
                >
                  {friendVirtualItems.map((virtualItem) => {
                    const f = filteredFriends[virtualItem.index]
                    if (!f) return null
                    return (
                      <div
                        key={f.id}
                        data-index={virtualItem.index}
                        ref={friendsVirtualizer.measureElement}
                        className="absolute top-0 left-0 w-full pb-1"
                        style={{ transform: `translateY(${virtualItem.start}px)` }}
                      >
                        <FriendRow
                          friend={f}
                          onDm={onDm}
                          onSelectContextFriend={handleSelectContextFriend}
                          onRequestRemove={handleRequestRemove}
                          onBlock={onBlock}
                        />
                      </div>
                    )
                  })}
                </ContextMenuTrigger>
                {contextFriend && !isSelfBotFriendship(contextFriend.id) && (
                  <ContextMenuContent className="w-44">
                    <ContextMenuItem onClick={() => handleRequestRemove(contextFriend)}><UserMinus className="size-4" /> Remove friend</ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem onClick={() => onBlock?.(contextFriend.userId ?? contextFriend.id)} className="text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive"><Ban className="size-4" /> Block</ContextMenuItem>
                  </ContextMenuContent>
                )}
              </ContextMenu>
            </FriendSection>
          )}

          {loading && blocked.length === 0 ? (
            <div className="mt-8 flex min-h-0 flex-col">
              <div className="mb-2 text-xs font-semibold text-muted-foreground">Blocked — …</div>
              <FriendRowsSkeleton withActions />
            </div>
          ) : blocked.length > 0 ? (
            <div className="mt-8">
              <div className="mb-2 text-xs font-semibold tabular-nums text-muted-foreground">Blocked — {blocked.length}</div>
              <div ref={blockedVirtualizer.containerRef} className="relative w-full shrink-0" style={{ height: blockedVirtualizer.getTotalSize() }}>
                {blockedVirtualItems.map((virtualItem) => {
                  const b = blocked[virtualItem.index]
                  if (!b) return null
                  return (
                    <div
                      key={b.id}
                      data-index={virtualItem.index}
                      ref={blockedVirtualizer.measureElement}
                      className="absolute top-0 left-0 w-full pb-1"
                      style={{ transform: `translateY(${virtualItem.start - blockedVirtualizer.options.scrollMargin}px)` }}
                    >
                      <BlockedFriendRow user={b} onUnblock={onUnblock} />
                    </div>
                  )
                })}
              </div>
            </div>
          ) : null}
        </TabsContent>

        <TabsContent value="new">
          <div className="mb-4">
            <div className="text-xs font-semibold text-muted-foreground">Add a friend</div>
            <div className="relative mt-2">
              <div className="relative">
                <AtSign className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  ref={setAddInputNode}
                  className="h-11 pl-9"
                  placeholder="Search by username"
                  value={addValue}
                  aria-invalid={notFound || searchFailed || undefined}
                  aria-describedby="friends-add-status"
                  onFocus={() => {
                    clearPendingResultTap()
                    addInputComposingRef.current = false
                    suppressImeCommitRef.current = "none"
                  }}
                  onCompositionStart={() => {
                    clearPendingResultTap()
                    addInputComposingRef.current = true
                    suppressImeCommitRef.current = "none"
                  }}
                  onCompositionEnd={() => {
                    addInputComposingRef.current = false
                    if (suppressImeCommitRef.current === "pending") {
                      suppressImeCommitRef.current = "saw-end"
                    } else if (suppressImeCommitRef.current === "saw-change") {
                      suppressImeCommitRef.current = "none"
                    }
                  }}
                  onChange={(e) => {
                    if (pendingResultTapRef.current) return
                    if (suppressImeCommitRef.current !== "none") {
                      suppressImeCommitRef.current = suppressImeCommitRef.current === "pending" && addInputComposingRef.current
                        ? "saw-change"
                        : "none"
                      return
                    }
                    setAddValue(e.target.value)
                    if (sendState.status !== "idle") setSendState({ status: "idle" })
                  }}
                  onKeyDown={(e) => {
                    clearPendingResultTap()
                    suppressImeCommitRef.current = "none"
                    if (e.key !== "Enter" || e.nativeEvent.isComposing || addInputComposingRef.current) return
                    e.preventDefault()

                    const only = searchResults.length === 1 ? searchResults[0]! : null
                    if (only && !relById.get(only)) sendRequest(readCommunityProfile(profilesByUserId.get(only), only))
                  }}
                />
              </div>
              <div id="friends-add-status" data-testid="friends-add-status" aria-live="polite" className="min-h-5 pt-1.5 text-xs">
                {notFound ? <FieldError>No one goes by “{typedTerm}”. Check the username and try again.</FieldError>
                  : searchFailed ? <><FieldError>Search didn’t work. Try again.</FieldError><Button variant="ghost" size="sm" disabled={searchQuery.isFetching} onClick={() => { void searchQuery.refetch() }}>Retry search</Button>{searchComplete && searchResults.length === 0 && <span className="text-muted-foreground">Previous search had no matches.</span>}</>
                  : searching ? <span className="inline-flex items-center gap-1.5 text-muted-foreground"><LoaderCircle aria-hidden className="size-3.5 animate-spin motion-reduce:animate-none" />Searching…</span>
                  : sendState.status === "sending" ? <span className="inline-flex items-center gap-1.5 text-muted-foreground"><LoaderCircle aria-hidden className="size-3.5 animate-spin motion-reduce:animate-none" />Sending a request to {sendState.name}…</span>
                  : sendState.status === "sent" ? <span className="inline-flex items-center gap-1.5 text-foreground"><Check aria-hidden className="size-3.5 text-(--tn-led-ok,var(--primary))" />Request sent to {sendState.name}.</span>
                  : sendState.status === "failed" ? <FieldError>Couldn’t send a request to {sendState.name}. Try again.</FieldError>
                  : null}
              </div>
              {searchResults.length > 0 && (
                <div className="mt-1 rounded-md border border-border bg-popover p-1 shadow-(--e2)">
                  {searchResults.map((userId) => {
                    const u = readCommunityProfile(profilesByUserId.get(userId), userId)
                    const rel = relById.get(userId)
                    const relLabel = rel === "friend" ? "Friends" : rel === "pending" ? "Pending" : rel === "blocked" ? "Blocked" : null
                    return (
                      <button
                        key={userId}
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onPointerDown={(e) => {
                          if (!rel && searchActionable && (e.pointerType !== "mouse" || e.button === 0)) {
                            armPendingResultTap(e.pointerId, e.currentTarget)
                          }
                        }}
                        onClick={() => { if (!rel) sendRequest(u) }}
                        disabled={!!rel || !searchActionable}
                        className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-left hover:bg-accent disabled:cursor-not-allowed disabled:hover:bg-transparent"
                      >
                        <Avatar label={u.avatar} seed={userId} size={28} />
                        <span className={`flex-1 min-w-0 truncate text-sm font-medium ${rel ? "text-muted-foreground" : ""}`}>
                          {u.name}
                          <span className="ml-1 text-xs font-normal tracking-wide text-muted-foreground">
                            #{u.discriminator}
                          </span>
                        </span>
                        {relLabel ? (
                          <span className="shrink-0 text-xs text-muted-foreground">{relLabel}</span>
                        ) : (
                          <UserPlus className="size-4 shrink-0 text-muted-foreground" />
                        )}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          </div>

          {loading && pending.length === 0 ? (
            <div className="flex min-h-0 flex-col">
              <div className="mb-2 text-xs font-semibold text-muted-foreground">Pending — …</div>
              <FriendRowsSkeleton withActions />
            </div>
          ) : (
            <>
              {incomingActions.items.length > 0 && (
                <div>
                  <div className="mb-2 text-xs font-semibold tabular-nums text-muted-foreground">Incoming — {incomingActions.items.length}</div>
                  <div ref={incomingVirtualizer.containerRef} className="relative w-full shrink-0" style={{ height: incomingTotalSize }}>
                    {incomingVirtualItems.map((virtualItem) => {
                      const item = incomingActions.items[virtualItem.index]
                      if (!item) return null
                      const p = item.row
                      const actionPending = item.status === "pending"
                      return (
                        <div
                          key={p.id}
                          data-index={virtualItem.index}
                          ref={incomingVirtualizer.measureElement}
                          className="absolute top-0 left-0 w-full pb-1"
                          style={{ transform: `translateY(${virtualItem.start}px)` }}
                        >
                          <div
                            aria-busy={actionPending || undefined}
                            className="rounded-md px-2 py-2 hover:bg-accent"
                          >
                            <div className="flex items-center gap-3">
                              <button
                                className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0"
                                onClick={(event) => onOpenProfile?.(p.name, event, undefined, p.userId)}
                              >
                                <Avatar label={p.avatar} seed={p.userId} size={32} />
                                <span className="min-w-0 flex-1 truncate text-sm font-medium">{p.name}</span>
                              </button>
                              <div className="flex gap-2">
                                <IconButton variant="secondary" size="icon" disabled={actionPending} onClick={() => { void incomingActions.act(item, "accept") }} className="size-11 rounded-full sm:size-8" tooltip="Accept" aria-label={`Accept ${p.name}'s friend request`}>
                                  {actionPending && item.action === "accept" ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" /> : <Check className={actionPending ? "size-4" : "size-4 text-status-online"} />}
                                </IconButton>
                                <IconButton variant="secondary" size="icon" disabled={actionPending} onClick={() => { void incomingActions.act(item, "reject") }} className="size-11 rounded-full text-destructive sm:size-8" tooltip="Reject" aria-label={`Reject ${p.name}'s friend request`}>
                                  {actionPending && item.action === "reject" ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" /> : <X className="size-4" />}
                                </IconButton>
                              </div>
                            </div>
                            {item.error && (
                              <div role="status" aria-live="polite" className="mt-1 flex items-center justify-end gap-2 text-xs text-destructive">
                                <span>{item.error}</span>
                                <Button variant="ghost" size="sm" className="min-h-11 min-w-11 font-medium underline sm:min-h-0 sm:min-w-0" onClick={() => { void incomingActions.retry(item) }}>Retry</Button>
                              </div>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              {outgoing.length > 0 && (
                <div className={incomingActions.items.length > 0 ? "mt-8" : ""}>
                  <div className="mb-2 text-xs font-semibold tabular-nums text-muted-foreground">Outgoing — {outgoing.length}</div>
                  <div ref={outgoingVirtualizer.containerRef} className="relative w-full shrink-0" style={{ height: outgoingVirtualizer.getTotalSize() }}>
                    {outgoingVirtualItems.map((virtualItem) => {
                      const p = outgoing[virtualItem.index]
                      if (!p) return null
                      return (
                        <div
                          key={p.id}
                          data-index={virtualItem.index}
                          ref={outgoingVirtualizer.measureElement}
                          className="absolute top-0 left-0 w-full pb-1"
                          style={{ transform: `translateY(${virtualItem.start - outgoingVirtualizer.options.scrollMargin}px)` }}
                        >
                          <OutgoingRequestRow request={p} onCancelRequest={onCancelRequest} />
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}
            </>
          )}
        </TabsContent>
        </div>
      </ScrollArea>
      <ConfirmDialog
        alert
        open={activeRemoveTarget !== null}
        onOpenChange={(next) => {
          if (!next && !removingRef.current) setPendingRemove(null)
        }}
        title={`Remove ${activeRemoveTarget?.name} from friends?`}
        description="You won't be able to DM each other unless you share a server or add each other again. Past messages will remain."
        confirmLabel="Remove friend"
        loadingLabel="Removing…"
        loading={removing}
        confirmTestId={tid.friendRemoveConfirm}
        actionClassName="min-h-11 sm:min-h-0"
        showLoadingSpinner
        onConfirm={() => void confirmRemove()}
      />
    </Tabs>
  )
}
