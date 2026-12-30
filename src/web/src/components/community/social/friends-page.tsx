"use client"

import { common_action_back } from "#paraglide/messages/common_action_back"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_action_more } from "#paraglide/messages/common_action_more"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { common_filter_all } from "#paraglide/messages/common_filter_all"
import { common_status_online } from "#paraglide/messages/common_status_online"
import { community_social_friends_add_heading } from "#paraglide/messages/community_social_friends_add_heading"
import { community_social_friends_all_loading } from "#paraglide/messages/community_social_friends_all_loading"
import { community_social_friends_block } from "#paraglide/messages/community_social_friends_block"
import { community_social_friends_blocked_count } from "#paraglide/messages/community_social_friends_blocked_count"
import { community_social_friends_blocked_loading } from "#paraglide/messages/community_social_friends_blocked_loading"
import { community_social_friends_filter_aria } from "#paraglide/messages/community_social_friends_filter_aria"
import { community_social_friends_incoming_count } from "#paraglide/messages/community_social_friends_incoming_count"
import { community_social_friends_outgoing_count } from "#paraglide/messages/community_social_friends_outgoing_count"
import { community_social_friends_pending_loading } from "#paraglide/messages/community_social_friends_pending_loading"
import { community_social_friends_previous_search_empty } from "#paraglide/messages/community_social_friends_previous_search_empty"
import { community_social_friends_remove } from "#paraglide/messages/community_social_friends_remove"
import { community_social_friends_remove_confirm_desc } from "#paraglide/messages/community_social_friends_remove_confirm_desc"
import { community_social_friends_request_failed } from "#paraglide/messages/community_social_friends_request_failed"
import { community_social_friends_request_sending } from "#paraglide/messages/community_social_friends_request_sending"
import { community_social_friends_request_sent_to } from "#paraglide/messages/community_social_friends_request_sent_to"
import { community_social_friends_requests_tab } from "#paraglide/messages/community_social_friends_requests_tab"
import { community_social_friends_retry_search } from "#paraglide/messages/community_social_friends_retry_search"
import { community_social_friends_search_error } from "#paraglide/messages/community_social_friends_search_error"
import { community_social_friends_search_not_found } from "#paraglide/messages/community_social_friends_search_not_found"
import { community_social_friends_search_placeholder } from "#paraglide/messages/community_social_friends_search_placeholder"
import { community_social_friends_searching } from "#paraglide/messages/community_social_friends_searching"
import { community_social_friends_tab } from "#paraglide/messages/community_social_friends_tab"
import { community_social_friends_unblock } from "#paraglide/messages/community_social_friends_unblock"
import { community_social_friends_username_placeholder } from "#paraglide/messages/community_social_friends_username_placeholder"
import { searchCommunityUsers } from "@/lib/community/social/user-search"
import { useCommunityPreviewProfiles } from "@/stores/community/profile-preview"

import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useVirtualizer } from "@tanstack/react-virtual"

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { captureCommunityLiveSnapshotToken, assertCommunityLiveSnapshotTokenCurrent } from "@/lib/community-db/sync"
import { isAbortError } from "@/lib/errors"
import { isImeConfirming } from "@/lib/ime"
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
  trackEmptyStateCtaClick,
  useTrackEmptyStateShown,
} from "@/hooks/community/use-empty-state-telemetry"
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
          <TooltipContent>{common_action_more()}</TooltipContent>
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
          <UserMinus className="size-4" /> {community_social_friends_remove()}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          onClick={() => onBlock?.(friend.userId ?? friend.id)}
        >
          <Ban className="size-4" /> {community_social_friends_block()}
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
      <Button
        variant="secondary"
        size="sm"
        onClick={() => onUnblock?.(user.userId ?? user.id)}
      >
        {community_social_friends_unblock()}
      </Button>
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
      <IconButton
        variant="secondary"
        size="icon-sm"
        onClick={() => onCancelRequest?.({ id: request.id })}
        className="rounded-full"
        tooltip="Cancel request"
        aria-label={common_action_cancel()}
      >
        <X className="size-4" />
      </IconButton>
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

  const friendsEmptyVariant = debouncedFilter.trim()
    ? "search_empty"
    : presenceFilter === "online"
      ? "online_empty"
      : "empty"
  useTrackEmptyStateShown(
    "friends",
    friendsEmptyVariant,
    (activeTab ?? "all") === "all" && !loading && filteredFriends.length === 0,
  )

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
  const ignoreBlurCommitRef = useRef(false)
  const touchTapRef = useRef<{ clear: () => void; defer: (value: string) => void } | null>(null)
  const clearTouchTap = useCallback(() => {
    touchTapRef.current?.clear()
    touchTapRef.current = null
  }, [])
  const setAddInputNode = useCallback((node: HTMLInputElement | null) => {
    addInputRef.current = node
    return () => { addInputRef.current = null; clearTouchTap() }
  }, [clearTouchTap])
  const armTouchTap = (pointerId: number, target: HTMLButtonElement) => {
    clearTouchTap()
    const controller = new AbortController()
    let deferred: string | null = null
    const cancel = () => { clearTouchTap(); if (deferred !== null) setAddValue(deferred) }
    let timer = setTimeout(cancel, 1000)
    const opts = { capture: true, signal: controller.signal }
    window.addEventListener("pointercancel", (e) => { if (e.pointerId === pointerId) cancel() }, opts)
    window.addEventListener("pointerup", (e) => {
      if (e.pointerId === pointerId) {
        if (!(e.target instanceof Node) || !target.contains(e.target)) cancel()
        else { clearTimeout(timer); timer = setTimeout(cancel, 300) }
      }
    }, opts)
    touchTapRef.current = { clear: () => { controller.abort(); clearTimeout(timer) }, defer: (v) => { deferred = v } }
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
    clearTouchTap()
    if (!isCurrentSearch() || searchTerm !== addValue.trim() || !searchQuery.data?.ids.includes(u.id)) return
    const username = `${u.name}#${u.discriminator}`
    const input = addInputRef.current
    const wasComposing = addInputComposingRef.current
    setAddValue("")
    setSearchTerm("")
    setSendState({ status: "sending", name: username })
    if (wasComposing || (input && document.activeElement === input)) {
      ignoreBlurCommitRef.current = true
      try { input?.blur() } finally { if (!wasComposing) ignoreBlurCommitRef.current = false }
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
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={onBack}
              className="shrink-0 text-muted-foreground hover:text-foreground sm:hidden"
              aria-label={common_action_back()}
            >
              <ChevronLeft className="size-5" />
            </Button>
          )}
          <TabsList>
            <TabsTrigger value="all" className="px-3.5">{community_social_friends_tab()}</TabsTrigger>
            <TabsTrigger value="new" className="px-3.5">
              <span className="inline-flex items-center gap-1.5">
                <span>{community_social_friends_requests_tab()}</span>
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
                placeholder={community_social_friends_search_placeholder()}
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
              <TabsList size="sm" aria-label={community_social_friends_filter_aria()}>
                <TabsTrigger value="all" className="px-3 tabular-nums">
                  {common_filter_all()} {friends.length}
                </TabsTrigger>
                <TabsTrigger value="online" className="gap-1.5 px-3 tabular-nums">
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-status-online" />
                  {common_status_online()} {onlineCount}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          {loading && friends.length === 0 ? (
            <div className="flex min-h-0 flex-col">
              <div className="mb-2 text-xs font-semibold text-muted-foreground">{community_social_friends_all_loading()}</div>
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
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-11 px-4 sm:h-9"
                    onClick={() => {
                      trackEmptyStateCtaClick("friends", "search_empty", "clear_search")
                      setFilter("")
                    }}
                  >
                    Clear search
                  </Button>
                )
                : presenceFilter === "online"
                  ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-11 px-4 sm:h-9"
                      onClick={() => {
                        trackEmptyStateCtaClick("friends", "online_empty", "show_all_friends")
                        setPresenceFilter("all")
                      }}
                    >
                      Show all friends
                    </Button>
                  )
                  : onActiveTabChange
                    ? (
                      <Button
                        type="button"
                        size="sm"
                        className="h-11 px-4 sm:h-9"
                        data-testid={tid.friendsEmptyAdd}
                        onClick={() => {
                          trackEmptyStateCtaClick("friends", "empty", "add_friend")
                          onActiveTabChange("new")
                        }}
                      >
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
                    <ContextMenuItem onClick={() => handleRequestRemove(contextFriend)}>
                      <UserMinus className="size-4" /> {community_social_friends_remove()}
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem
                      onClick={() => onBlock?.(contextFriend.userId ?? contextFriend.id)}
                      className="text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive"
                    >
                      <Ban className="size-4" /> {community_social_friends_block()}
                    </ContextMenuItem>
                  </ContextMenuContent>
                )}
              </ContextMenu>
            </FriendSection>
          )}

          {loading && blocked.length === 0 ? (
            <div className="mt-8 flex min-h-0 flex-col">
              <div className="mb-2 text-xs font-semibold text-muted-foreground">{community_social_friends_blocked_loading()}</div>
              <FriendRowsSkeleton withActions />
            </div>
          ) : blocked.length > 0 ? (
            <div className="mt-8">
              <div className="mb-2 text-xs font-semibold tabular-nums text-muted-foreground">
                {community_social_friends_blocked_count({ count: String(blocked.length) })}
              </div>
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
            <div className="text-xs font-semibold text-muted-foreground">{community_social_friends_add_heading()}</div>
            <div className="relative mt-2">
              <div className="relative">
                <AtSign className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  ref={setAddInputNode}
                  className="h-11 pl-9"
                  placeholder={community_social_friends_username_placeholder()}
                  value={addValue}
                  aria-invalid={notFound || searchFailed || undefined}
                  aria-describedby="friends-add-status"
                  onFocus={() => { clearTouchTap(); addInputComposingRef.current = false; ignoreBlurCommitRef.current = false }}
                  onCompositionStart={() => { clearTouchTap(); addInputComposingRef.current = true; ignoreBlurCommitRef.current = false }}
                  onCompositionEnd={() => { addInputComposingRef.current = false }}
                  onChange={(e) => {
                    if (touchTapRef.current) { touchTapRef.current.defer(e.target.value); return }
                    if (ignoreBlurCommitRef.current) return
                    setAddValue(e.target.value)
                    if (sendState.status !== "idle") setSendState({ status: "idle" })
                  }}
                  onKeyDown={(e) => {
                    clearTouchTap()
                    ignoreBlurCommitRef.current = false
                    addInputComposingRef.current = isImeConfirming(e)
                    if (e.key !== "Enter" || addInputComposingRef.current) return
                    e.preventDefault()

                    const only = searchResults.length === 1 ? searchResults[0]! : null
                    if (only && !relById.get(only)) sendRequest(readCommunityProfile(profilesByUserId.get(only), only))
                  }}
                />
              </div>
              <div id="friends-add-status" data-testid="friends-add-status" aria-live="polite" className="min-h-5 pt-1.5 text-xs">
                {notFound ? (
                  <FieldError>{community_social_friends_search_not_found({ term: typedTerm })}</FieldError>
                ) : searchFailed ? (
                  <>
                    <FieldError>{community_social_friends_search_error()}</FieldError>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={searchQuery.isFetching}
                      onClick={() => {
                        void searchQuery.refetch()
                      }}
                    >
                      {community_social_friends_retry_search()}
                    </Button>
                    {searchComplete && searchResults.length === 0 && (
                      <span className="text-muted-foreground">
                        {community_social_friends_previous_search_empty()}
                      </span>
                    )}
                  </>
                ) : searching ? (
                  <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                    <LoaderCircle aria-hidden className="size-3.5 animate-spin motion-reduce:animate-none" />
                    {community_social_friends_searching()}
                  </span>
                ) : sendState.status === "sending" ? (
                  <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                    <LoaderCircle aria-hidden className="size-3.5 animate-spin motion-reduce:animate-none" />
                    {community_social_friends_request_sending({ name: sendState.name ?? "" })}
                  </span>
                ) : sendState.status === "sent" ? (
                  <span className="inline-flex items-center gap-1.5 text-foreground">
                    <Check aria-hidden className="size-3.5 text-(--tn-led-ok,var(--primary))" />
                    {community_social_friends_request_sent_to({ name: sendState.name ?? "" })}
                  </span>
                ) : sendState.status === "failed" ? (
                  <FieldError>
                    {community_social_friends_request_failed({ name: sendState.name ?? "" })}
                  </FieldError>
                ) : null}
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
                          if (e.pointerType !== "mouse" && !rel && searchActionable) armTouchTap(e.pointerId, e.currentTarget)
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
              <div className="mb-2 text-xs font-semibold text-muted-foreground">{community_social_friends_pending_loading()}</div>
              <FriendRowsSkeleton withActions />
            </div>
          ) : (
            <>
              {incomingActions.items.length > 0 && (
                <div>
                  <div className="mb-2 text-xs font-semibold tabular-nums text-muted-foreground">
                    {community_social_friends_incoming_count({ count: String(incomingActions.items.length) })}
                  </div>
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
                              <div
                                role="alert"
                                className="mt-1 flex items-center justify-end gap-2 text-xs text-destructive"
                              >
                                <span>{item.error}</span>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="min-h-11 min-w-11 font-medium underline sm:min-h-0 sm:min-w-0"
                                  onClick={() => {
                                    void incomingActions.retry(item)
                                  }}
                                >
                                  {common_action_retry()}
                                </Button>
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
                  <div className="mb-2 text-xs font-semibold tabular-nums text-muted-foreground">
                    {community_social_friends_outgoing_count({ count: String(outgoing.length) })}
                  </div>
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
        description={community_social_friends_remove_confirm_desc()}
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
