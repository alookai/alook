"use client"
import * as msg from "#paraglide/messages"
import { community_bots_privacy_bot_label } from "#paraglide/messages/community_bots_privacy_bot_label"
import { community_members_bot_permissions } from "#paraglide/messages/community_members_bot_permissions"
import { community_members_channel_permission } from "#paraglide/messages/community_members_channel_permission"
import { community_members_channel_posting_aria } from "#paraglide/messages/community_members_channel_posting_aria"
import { community_members_leave } from "#paraglide/messages/community_members_leave"
import { community_members_loading_more_aria } from "#paraglide/messages/community_members_loading_more_aria"
import { community_members_owner_badge } from "#paraglide/messages/community_members_owner_badge"
import { community_members_perm_can_post } from "#paraglide/messages/community_members_perm_can_post"
import { community_members_perm_can_write } from "#paraglide/messages/community_members_perm_can_write"
import { community_members_perm_no_access } from "#paraglide/messages/community_members_perm_no_access"
import { community_members_perm_read_only } from "#paraglide/messages/community_members_perm_read_only"
import { community_members_perm_reset_default } from "#paraglide/messages/community_members_perm_reset_default"
import { community_members_remove_confirm_desc } from "#paraglide/messages/community_members_remove_confirm_desc"
import { community_members_remove_member } from "#paraglide/messages/community_members_remove_member"
import { community_members_role_menu } from "#paraglide/messages/community_members_role_menu"
import { community_members_search_placeholder } from "#paraglide/messages/community_members_search_placeholder"
import { download_state_loading } from "#paraglide/messages/download_state_loading"
import { observeVisibilitySentinel } from "@/lib/observe-visibility-sentinel"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { createStore, useSelector } from "@tanstack/react-store"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useCallback, useEffect, useMemo, useRef } from "react"
import { useVirtualizer, type Rect, type Virtualizer } from "@tanstack/react-virtual"
import { Bot, BotOff, Lock, Pencil, Shield, UserMinus, Search, UserPlus, LogOut } from "@/components/icons/lucide";
import {
  ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator,
  ContextMenuSub, ContextMenuSubTrigger, ContextMenuSubContent,
  ContextMenuRadioGroup, ContextMenuRadioItem,
} from "@/components/ui/context-menu"
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel,
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { cn } from "@/lib/utils"
import { CHANNEL_BOT_PERMISSION_OPTIONS } from "@/lib/community/channels/bot-permission-options"
import { Skeleton } from "@/components/ui/skeleton"
import { useSkeletonGroupRef } from "@/hooks/use-skeleton-group"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Input } from "@/components/ui/input"
import { Tabs, TabsCount, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { getErrorMessage, toastApiError } from "@/lib/api/client"
import {
  COMMUNITY_VIRTUALIZER_REACT_OPTIONS, scrollCommunityVirtualizerElement, useDeferredVirtualizerScrollElement,
} from "@/hooks/community/virtualizer-react-options"
import { hasStatus } from "../social/status-presets"
import { tid } from "@/lib/community/testids"
import type { Member } from "@/lib/community/models/people"
import type { OpenProfile } from "@/components/community/social/profile-types"
import type { MemberManageContext } from "@/components/community/members/member-management-types"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import type { ReadOnlyPostersConfig } from "@/hooks/community/use-channel-posters"
import {
  canManageServer, canManageServerMember, isPresenceOffline, isPresenceOnline, isServerOwner, ROLES,
  type ChannelBotDefaultPermission, type ChannelPermission, type CommunityRole as Role,
} from "@alook/shared"
import { MemberIdentityRow } from "./member-identity-row"
import { HiddenBotBadge, type HiddenBotScope } from "./hidden-bot-badge"
import { VirtualRows } from "../messages/list/virtual-cursor-list"

type ManageConfirm = { kind: "leave" | "remove"; memberId: string }
type ReadOnlyMemberTab = "can_post" | "read_only" | "no_access"

const SETTABLE_ROLES: Role[] = ["admin", "member"]

// Initial row heights used by the virtualizer before ResizeObserver settles.
// Match (or slightly over-estimate) rendered heights so Frame 1 never overlaps
// rows: MemberRow has py-2 (16px) + 32px Avatar = 48px single-line, and ~51px
// with a secondary status/sub line. Group headers are shorter than rows.
const ROW_HEIGHT = 48
const ROW_HEIGHT_WITH_SECONDARY = 52
const FIRST_HEADER_HEIGHT = 28
const HEADER_HEIGHT = 44
const MEMBER_LIST_INITIAL_RECT: Rect = { width: 380, height: 720 }

export function observeMemberListRect<TScrollElement extends Element, TItemElement extends Element>(
  instance: Virtualizer<TScrollElement, TItemElement>,
  cb: (rect: Rect) => void,
) {
  const element = instance.scrollElement
  if (!element) return
  if (typeof ResizeObserver !== "function") {
    cb(instance.options.initialRect ?? MEMBER_LIST_INITIAL_RECT)
    return
  }
  // Avoid synchronous clientWidth/clientHeight reads inside useLayoutEffect while
  // the enclosing Sheet/Drawer mounts; ResizeObserver delivers the real viewport
  // box asynchronously after browser layout with zero forced reflow.
  const observer = new ResizeObserver((entries) => {
    const entry = entries[0]
    if (!entry) return
    const box = entry.borderBoxSize?.[0]
    const width = box ? Math.round(box.inlineSize) : Math.round(entry.contentRect.width)
    const height = box ? Math.round(box.blockSize) : Math.round(entry.contentRect.height)
    if (width > 0 && height > 0) cb({ width, height })
  })
  observer.observe(element, { box: "border-box" })
  return () => observer.disconnect()
}

export function measureMemberListElement<TScrollElement extends Element, TItemElement extends Element>(
  element: TItemElement,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<TScrollElement, TItemElement>,
): number {
  const box = entry?.borderBoxSize?.[0]
  if (box) {
    const measured = Math.round(box.blockSize)
    if (measured > 0) return measured
  }
  // Skip synchronous offsetHeight on initial ref attach (entry === undefined) so
  // mounting MemberList inside an opening Sheet never triggers a forced full-tree
  // style/layout flush; ResizeObserver reconciles exact heights after paint.
  const index = Number(element.getAttribute(instance.options.indexAttribute))
  return Number.isFinite(index) ? instance.options.estimateSize(index) : ROW_HEIGHT
}

type MemberListFlatItem =
  | { kind: "header"; label: string; count: number; key: string; first: boolean }
  | { kind: "row"; member: Member; key: string }

export function estimateMemberListItemSize(item: MemberListFlatItem | undefined): number {
  if (!item) return ROW_HEIGHT
  if (item.kind === "header") return item.first ? FIRST_HEADER_HEIGHT : HEADER_HEIGHT
  const { member } = item
  return hasStatus(member.statusEmoji, member.statusText) || Boolean(member.sub)
    ? ROW_HEIGHT_WITH_SECONDARY
    : ROW_HEIGHT
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function groupMembers(members: Member[]): { label: string; list: Member[] }[] {
  const owner = members.filter((m) => isServerOwner(m.role))
  const admin = members.filter((m) => m.role === ROLES.ADMIN)
  const rest = members.filter((m) => m.role === ROLES.MEMBER)
  const online = rest.filter((m) => isPresenceOnline(m.status))
  const offline = rest.filter((m) => isPresenceOffline(m.status))
  return [
    { label: community_members_owner_badge(), list: owner },
    { label: msg.community_members_admins_group(), list: admin },
    { label: msg.common_status_online(), list: online },
    { label: msg.community_shell_daemon_update_status_offline(), list: offline },
  ].filter((g) => g.list.length > 0)
}

// Same disambiguation convention as the @-mention popover (`rankMentionItems`
// in mention-extension.ts) — a member's name is flagged only when it collides
// (case-insensitively) with another member's name in the same list, so a
// caller can show the `#0042` discriminator solely for ambiguous rows.
// Exported for unit testing without rendering the virtualized list.
export function computeDuplicateNames(members: Member[]): Set<string> {
  const counts = new Map<string, number>()
  for (const m of members) {
    const key = m.name.toLowerCase()
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const dupes = new Set<string>()
  for (const [key, count] of counts) if (count >= 2) dupes.add(key)
  return dupes
}

function flattenGroups(members: Member[]): MemberListFlatItem[] {
  const items: MemberListFlatItem[] = []
  for (const group of groupMembers(members)) {
    items.push({
      kind: "header",
      label: group.label,
      count: group.list.length,
      key: `header:${group.label}`,
      first: items.length === 0,
    })
    for (const m of group.list) {
      items.push({ kind: "row", member: m, key: `row:${m.id}` })
    }
  }
  return items
}

export function MemberList({
  scopeId = "members",
  members,
  loading,
  hasMore,
  loadingMore,
  onLoadMore,
  onSearch,
  onAddMember,
  manageContext,
  readOnlyPosters,
  myRole,
  currentUserId,
  hiddenBotIds,
  hiddenBotScope,
  onOpenProfile,
  onSetRole,
  onKick,
  known = true,
  actionsEnabled = true,
  failed,
  error,
  retrying,
  onRetry,
}: {
  scopeId?: string
  members: Member[]
  loading?: boolean
  known?: boolean
  actionsEnabled?: boolean
  failed?: boolean
  error?: unknown
  retrying?: boolean
  onRetry?: () => void
  hasMore?: boolean
  loadingMore?: boolean
  onLoadMore?: () => void
  onSearch?: (q: string) => void
  onAddMember?: () => void
  // When set, rows are a private channel/post roster or a thread's participants:
  // the right-click menu offers "Leave" on the viewer's own row and "Remove" on
  // other explicit members (creator only), instead of the server-scoped
  // Role/Kick menu. Presence of this prop switches the row menu.
  manageContext?: MemberManageContext
  readOnlyPosters?: ReadOnlyPostersConfig
  myRole?: Role
  currentUserId?: string
  hiddenBotIds?: ReadonlySet<string>
  hiddenBotScope?: HiddenBotScope
  onOpenProfile?: OpenProfile
  onSetRole?: (memberId: string, role: Role) => void
  onKick?: (memberId: string, assert?: ActiveViewGuard) => Promise<unknown> | void
}) {
  const source = useCommunityViewSource("member-list:" + scopeId)
  const client = useQueryClient()
  const commandKey = ["community", "member-list-command", scopeId]
  const ui = useMemo(() => ({ scope: [scopeId, source.signal], store: createStore({ kickTargetId: null as string | null, manageConfirm: null as ManageConfirm | null, query: "", readOnlyTab: "can_post" as ReadOnlyMemberTab }) }), [scopeId, source.signal]).store
  const kickTargetId = useSelector(ui, (state) => state.kickTargetId)
  const manageConfirm = useSelector(ui, (state) => state.manageConfirm)
  const query = useSelector(ui, (state) => state.query)
  const readOnlyTab = useSelector(ui, (state) => state.readOnlyTab)
  const setKickTargetId = useCallback((kickTargetId: string | null) => ui.setState((state) => ({ ...state, kickTargetId })), [ui])
  const setManageConfirm = useCallback((manageConfirm: ManageConfirm | null) => ui.setState((state) => ({ ...state, manageConfirm })), [ui])
  const setQuery = (query: string) => ui.setState((state) => ({ ...state, query }))
  const setReadOnlyTab = useCallback((readOnlyTab: ReadOnlyMemberTab) => ui.setState((state) => ({ ...state, readOnlyTab })), [ui])
  const kickTarget = members.find((member) => member.id === kickTargetId)
  const manageTarget = members.find((member) => member.id === manageConfirm?.memberId)
  type Intent = { kind: "kick" | "leave" | "remove"; memberId: string; userId: string; work: (id: string, assert?: ActiveViewGuard) => Promise<unknown> | void; assert: ReturnType<typeof source.capture> }
  const command = useMutation({
    mutationKey: commandKey,
    gcTime: 0,
    mutationFn: async (intent: Intent) => {
      intent.assert()
      await intent.work(intent.kind === "kick" ? intent.memberId : intent.userId, intent.assert)
      intent.assert()
      ui.setState((state) => intent.kind === "kick"
        ? state.kickTargetId === intent.memberId ? { ...state, kickTargetId: null } : state
        : state.manageConfirm?.memberId === intent.memberId && state.manageConfirm.kind === intent.kind ? { ...state, manageConfirm: null } : state)
    },
    onError: (error, intent) =>
      toastApiError(
        error,
        intent.kind === "kick"
          ? msg.community_members_list_remove_member_failed()
          : intent.kind === "leave"
            ? msg.community_members_list_leave_failed()
            : msg.community_members_list_remove_failed(),
        intent.assert,
      ),
  })
  const kicking = command.isPending && command.variables?.kind === "kick" && command.variables.assert.signal === source.signal
  const actioning = command.isPending && command.variables?.kind !== "kick" && command.variables?.assert.signal === source.signal
  const canManage = actionsEnabled && canManageServer(myRole)
  const hoverCapable = useHoverCapable()
  const showBotPermissions = Boolean(readOnlyPosters?.canManage && readOnlyPosters?.onSetBotDefaultPermission)
  const botDefaultPermission: ChannelBotDefaultPermission = readOnlyPosters?.botDefaultPermission ?? "write"
  const botPermissionsDisabled = !actionsEnabled || Boolean(readOnlyPosters?.botDefaultPermissionPending)
  const pending = useCallback(() => client.getMutationCache().findAll({ mutationKey: ["community", "member-list-command", scopeId], exact: true, status: "pending" }).some((mutation) => (mutation.state.variables as Intent).assert.signal === source.signal), [client, scopeId, source.signal])
  useEffect(() => {
    if (pending()) return
    if (kickTargetId && !kickTarget) setKickTargetId(null)
    if (manageConfirm && !manageTarget) setManageConfirm(null)
  }, [kickTargetId, kickTarget, manageConfirm, manageTarget, command.status, pending, setKickTargetId, setManageConfirm])

  useEffect(() => {
    if (!onSearch) return
    if (!source.tryCapture()) return
    onSearch(query)
  }, [query, onSearch, source.signal, source])

  const { canPostMembers, readOnlyMembers, noAccessMembers, showPermissionTabs, showNoAccessTab } = useMemo(() => {
    if (!readOnlyPosters) {
      return {
        canPostMembers: members,
        readOnlyMembers: [] as Member[],
        noAccessMembers: [] as Member[],
        showPermissionTabs: false,
        showNoAccessTab: false,
      }
    }
    const isUnified = readOnlyPosters.readOnlyUserIds !== undefined || readOnlyPosters.noAccessUserIds !== undefined
    const isReadOnlyMode = readOnlyPosters.isReadOnlyChannel ?? !isUnified
    const canPost: Member[] = []
    const readOnly: Member[] = []
    const noAccess: Member[] = []
    for (const member of members) {
      if (isUnified) {
        if (readOnlyPosters.noAccessUserIds?.has(member.userId)) {
          noAccess.push(member)
        } else if (readOnlyPosters.readOnlyUserIds?.has(member.userId)) {
          readOnly.push(member)
        } else if (
          isReadOnlyMode
          && !(member.kind !== "bot" && canManageServer(member.role))
          && !readOnlyPosters.allowedUserIds.has(member.userId)
        ) {
          readOnly.push(member)
        } else {
          canPost.push(member)
        }
      } else if (canManageServer(member.role) || readOnlyPosters.allowedUserIds.has(member.userId)) {
        canPost.push(member)
      } else {
        readOnly.push(member)
      }
    }
    const hasNoAccessTab = Boolean(
      readOnlyPosters.canManage
      && (readOnlyPosters.botDefaultPermission === "none" || noAccess.length > 0),
    )
    const hasTabs =
      isReadOnlyMode
      || readOnlyPosters.botDefaultPermission === "read"
      || readOnly.length > 0
      || hasNoAccessTab
    return {
      canPostMembers: canPost,
      readOnlyMembers: readOnly,
      noAccessMembers: noAccess,
      showPermissionTabs: hasTabs,
      showNoAccessTab: hasNoAccessTab,
    }
  }, [members, readOnlyPosters])

  const effectiveTab: ReadOnlyMemberTab =
    readOnlyTab === "no_access" && !showNoAccessTab ? "can_post" : readOnlyTab

  const visibleMembers = showPermissionTabs
    ? effectiveTab === "can_post"
      ? canPostMembers
      : effectiveTab === "read_only"
        ? readOnlyMembers
        : noAccessMembers
    : readOnlyPosters
      ? canPostMembers
      : members
  const items = useMemo(() => flattenGroups(visibleMembers), [visibleMembers])
  const duplicateNames = useMemo(() => computeDuplicateNames(visibleMembers), [visibleMembers])
  const scrollRef = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)
  const getScrollElement = useDeferredVirtualizerScrollElement(scrollRef)
  const getItemKey = useCallback((index: number) => items[index]?.key ?? index, [items])
  const estimateSize = useCallback((index: number) => estimateMemberListItemSize(items[index]), [items])

  // TanStack Virtual returns unstable function refs — React Compiler skips memoization.
  // eslint-disable-next-line react-hooks/incompatible-library -- library limitation
  const rowVirtualizer = useVirtualizer({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    count: items.length,
    getScrollElement,
    // React also keys these rows by `item.key`. Keep TanStack Virtual on the
    // same identity axis so an insert/re-group does not leave a reused DOM
    // node registered under its old numeric index in direct-DOM mode.
    getItemKey,
    estimateSize,
    initialRect: MEMBER_LIST_INITIAL_RECT,
    observeElementRect: observeMemberListRect,
    measureElement: measureMemberListElement,
    scrollToFn: scrollCommunityVirtualizerElement,
    paddingStart: 16,
    paddingEnd: 16,
    overscan: 8,
  })

  useEffect(() => {
    if (!onLoadMore || !hasMore || loadingMore) return
    const sentinel = sentinelRef.current, root = scrollRef.current
    if (sentinel && root) return observeVisibilitySentinel(root, sentinel, onLoadMore)
  }, [onLoadMore, hasMore, loadingMore])

  if (loading && members.length === 0 && !query) {
    return (
      <MemberListSkeleton
        showSearch={Boolean(onSearch)}
        showBotPermissions={showBotPermissions}
        showAddMember={Boolean(onAddMember)}
      />
    )
  }

  return (
    <>
      <ConfirmDialog
        open={!!kickTargetId}
        onOpenChange={(o) => { if (!o && !kicking) setKickTargetId(null) }}
        title={msg.community_members_remove_from_server_title({
          name: kickTarget?.name ?? msg.community_members_this_member(),
        })}
        description={community_members_remove_confirm_desc()}
        confirmLabel={msg.common_action_remove()}
        loadingLabel={msg.community_members_removing()}
        loading={kicking}
        confirmVariant="destructive"
        onConfirm={() => {
          if (!actionsEnabled || !kickTarget || !onKick || pending()) return
          command.mutate({ kind: "kick", memberId: kickTarget.id, userId: kickTarget.userId, work: onKick, assert: source.capture() })
        }}
      />
      {manageConfirm && (
        <ConfirmDialog
          open
          onOpenChange={(o) => { if (!o && !actioning) setManageConfirm(null) }}
          title={
            manageConfirm.kind === "leave"
              ? manageContext?.unitKind === "group"
                ? msg.community_channels_leave_target_title({ name: manageContext.unitLabel ?? "" })
                : manageContext?.unitKind === "thread"
                  ? msg.community_channels_leave_thread_title({ name: manageContext.unitLabel ?? "" })
                  : msg.community_channels_leave_channel_title({ name: manageContext?.unitLabel ?? "" })
              : msg.community_members_remove_confirm_title({
                  name: manageTarget?.name ?? msg.community_members_this_member(),
                })
          }
          description={
            manageContext?.unitKind === "thread"
              ? manageConfirm.kind === "leave"
                ? msg.community_members_leave_thread_desc()
                : msg.community_members_remove_thread_desc()
              : manageConfirm.kind === "leave"
                ? msg.community_channels_leave_group_desc()
                : msg.community_members_remove_access_desc()
          }
          confirmLabel={
            manageConfirm.kind === "leave" ? community_members_leave() : msg.common_action_remove()
          }
          loadingLabel={
            manageConfirm.kind === "leave"
              ? msg.community_bots_memberships_leaving()
              : msg.community_members_removing()
          }
          loading={actioning}
          confirmVariant="destructive"
          onConfirm={() => {
            if (!manageContext || manageContext.actionable === false || !manageTarget || pending()) return
            const work = manageConfirm.kind === "leave" ? manageContext.onLeave : manageContext.onRemove
            command.mutate({ kind: manageConfirm.kind, memberId: manageTarget.id, userId: manageTarget.userId, work, assert: source.capture() })
          }}
        />
      )}
      <aside className="flex h-full flex-col alook-rounded-inherit bg-background">
        {failed && (
          <div role="alert" className="flex shrink-0 items-center gap-2 px-4 py-3 text-sm text-muted-foreground">
            <span>
              {getErrorMessage(
                error,
                known ? msg.community_members_list_refresh_failed() : msg.community_members_list_load_failed(),
              )}
            </span>
            <Button variant="ghost" size="sm" disabled={!onRetry || retrying} onClick={onRetry}>
              {retrying ? msg.common_state_retrying() : msg.common_action_retry()}
            </Button>
          </div>
        )}
        {(onSearch || showBotPermissions || onAddMember) && (
          <div className="flex shrink-0 items-center gap-2 px-4 pt-3 pb-2">
            {onSearch && (
              <div className="relative flex-1">
                <Search className="absolute left-2 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-9 pl-8"
                  placeholder={community_members_search_placeholder()}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
            )}
            {showBotPermissions && (
              <DropdownMenu>
                {(() => {
                  const triggerButton = (
                    <Button
                      variant="ghost"
                      size="icon"
                      type="button"
                      disabled={botPermissionsDisabled}
                      aria-label={community_members_bot_permissions()}
                      data-testid={tid.memberListBotPermissionsTrigger}
                      data-bot-permission={botDefaultPermission}
                      className={cn(
                        "grid size-9 shrink-0 place-items-center rounded-md border border-border text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none data-popup-open:bg-accent data-popup-open:text-foreground",
                        botDefaultPermission === "none" && "bg-accent/60 text-foreground",
                      )}
                    />
                  )
                  const triggerIcon = botDefaultPermission === "none"
                    ? <BotOff className="size-4" />
                    : <Bot className="size-4" />
                  if (!hoverCapable) {
                    return (
                      <DropdownMenuTrigger disabled={botPermissionsDisabled} render={triggerButton}>
                        {triggerIcon}
                      </DropdownMenuTrigger>
                    )
                  }
                  return (
                    <Tooltip>
                      <DropdownMenuTrigger
                        disabled={botPermissionsDisabled}
                        render={<TooltipTrigger render={triggerButton} />}
                      >
                        {triggerIcon}
                      </DropdownMenuTrigger>
                      <TooltipContent>{community_members_bot_permissions()}</TooltipContent>
                    </Tooltip>
                  )
                })()}
                <DropdownMenuContent align="end" className="w-72">
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>{community_members_bot_permissions()}</DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      value={botDefaultPermission}
                      onValueChange={(value) => {
                        if (botPermissionsDisabled) return
                        const next = value as ChannelBotDefaultPermission
                        if (next !== botDefaultPermission) {
                          readOnlyPosters?.onSetBotDefaultPermission?.(next)
                        }
                      }}
                    >
                      {CHANNEL_BOT_PERMISSION_OPTIONS.map((option) => (
                        <DropdownMenuRadioItem
                          key={option.value}
                          value={option.value}
                          data-testid={tid.memberListBotPermissionOption(option.value)}
                          closeOnClick
                        >
                          <span className="flex min-w-0 flex-1 flex-col">
                            <span className="text-sm">{option.label}</span>
                            <span className="text-xs text-muted-foreground">{option.desc}</span>
                          </span>
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {onAddMember && (
              <IconButton variant="ghost" size="icon"
                type="button"
                onClick={onAddMember}
                className="grid size-9 shrink-0 place-items-center rounded-md border border-border text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                tooltip={msg.community_channels_add_members()}
              >
                <UserPlus className="size-4" />
              </IconButton>
            )}
          </div>
        )}
        {showPermissionTabs && (
          <div className="shrink-0 px-4 py-2">
            <Tabs
              value={effectiveTab}
              onValueChange={(value) => setReadOnlyTab(value as ReadOnlyMemberTab)}
              className="gap-0"
            >
              <TabsList
                scrollable
                size="sm"
                aria-label={community_members_channel_posting_aria()}
              >
                <TabsTrigger
                  value="can_post"
                  data-testid={tid.memberListTabCanPost}
                  className="justify-center tabular-nums"
                >
                  <span>{community_members_perm_can_post()}</span>
                  <TabsCount>{canPostMembers.length}</TabsCount>
                </TabsTrigger>
                <TabsTrigger
                  value="read_only"
                  data-testid={tid.memberListTabReadOnly}
                  className="justify-center tabular-nums"
                >
                  <span>{community_members_perm_read_only()}</span>
                  <TabsCount>{readOnlyMembers.length}</TabsCount>
                </TabsTrigger>
                {showNoAccessTab && (
                  <TabsTrigger
                    value="no_access"
                    data-testid={tid.memberListTabNoAccess}
                    className="justify-center tabular-nums"
                  >
                    <span>{community_members_perm_no_access()}</span>
                    <TabsCount>{noAccessMembers.length}</TabsCount>
                  </TabsTrigger>
                )}
              </TabsList>
            </Tabs>
          </div>
        )}
        <ScrollArea className="min-h-0 flex-1" viewportClassName="scroll-fade-y scroll-fade-4" viewportRef={scrollRef}>
          <div className="px-4">
            {showPermissionTabs && items.length === 0 ? (
              <div className="py-8 text-center text-xs text-muted-foreground">
                {effectiveTab === "no_access"
                  ? msg.community_members_empty_no_access()
                  : effectiveTab === "read_only"
                    ? msg.community_members_empty_read_only()
                    : msg.community_members_empty_can_post()}
              </div>
            ) : null}
            <VirtualRows
              items={items}
              virtualizer={rowVirtualizer}
              rowRole="listitem"
              renderItem={(item) => item.kind === "header" ? (
                <h3
                  data-slot="member-list-group-header"
                  className={cn(
                    "px-1 pb-0.5 text-xs font-medium tabular-nums text-muted-foreground",
                    !item.first && "pt-4",
                  )}
                >
                  {item.label} — {item.count}
                </h3>
              ) : (
                <MemberRow
                  mem={item.member}
                  canManage={canManage}
                  actionsEnabled={actionsEnabled}
                  myRole={myRole}
                  currentUserId={currentUserId}
                  isHiddenOwnBot={Boolean(hiddenBotIds?.has(item.member.userId))}
                  hiddenBotScope={hiddenBotScope}
                  showDiscriminator={duplicateNames.has(item.member.name.toLowerCase())}
                  onOpenProfile={onOpenProfile}
                  onSetRole={onSetRole}
                  onKick={onKick ? (mem) => setKickTargetId(mem.id) : undefined}
                  onRequestManage={(kind, mem) => setManageConfirm({ kind, memberId: mem.id })}
                  manageContext={manageContext}
                  readOnlyPosters={readOnlyPosters}
                />
              )}
            />
            {hasMore && (
              <div ref={sentinelRef} className="py-2">
                {loadingMore && (
                  <div
                    role="status"
                    aria-label={community_members_loading_more_aria()}
                    aria-busy="true"
                    className="space-y-1"
                  >
                    <span className="sr-only">{download_state_loading()}</span>
                    {[0, 1].map((i) => (
                      <div key={i} aria-hidden="true" className="flex items-center gap-2.5 rounded-md px-1.5 py-1.5">
                        <Skeleton className="size-8 shrink-0 rounded-full" />
                        <Skeleton className={i === 0 ? "h-3.5 w-3/5 rounded" : "h-3.5 w-2/5 rounded"} />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </ScrollArea>
      </aside>
    </>
  )
}

// True when the row has at least one right-click action (role change / kick).
// Enforces the server role hierarchy: non-managers, self, owners, and peer admins
// (when the viewer is not the owner) skip the ContextMenu wrapper rather than
// exposing actions the server will reject.
export function hasMemberMenu(
  canManage: boolean,
  role: Role,
  actor?: { role?: Role; userId?: string },
  targetUserId?: string,
) {
  if (!canManage) return false
  if (actor) {
    return canManageServerMember({
      actorRole: actor.role ?? ROLES.OWNER,
      targetRole: role,
      actorUserId: actor.userId,
      targetUserId,
    })
  }
  return role !== "owner"
}

function MemberRow({
  mem,
  canManage,
  actionsEnabled,
  myRole,
  currentUserId,
  isHiddenOwnBot = false,
  hiddenBotScope,
  showDiscriminator,
  onOpenProfile,
  onSetRole,
  onKick,
  onRequestManage,
  manageContext,
  readOnlyPosters,
}: {
  mem: Member
  canManage: boolean
  actionsEnabled: boolean
  myRole?: Role
  currentUserId?: string
  isHiddenOwnBot?: boolean
  hiddenBotScope?: HiddenBotScope
  // True when another member currently in the list shares this name
  // (case-insensitive) — mirrors the @-mention popover's disambiguation
  // rule (see `rankMentionItems`) so the two surfaces agree on when a
  // `#0042` discriminator is worth showing.
  showDiscriminator: boolean
  onOpenProfile?: OpenProfile
  onSetRole?: (memberId: string, role: Role) => void
  // Opens the server-kick confirm — receives the member so the caller can key
  // the DELETE on the member row id (not the display name).
  onKick?: (mem: Member) => void
  // Opens the Leave/Remove confirm for a private channel/post/thread row.
  onRequestManage: (kind: "leave" | "remove", mem: Member) => void
  manageContext?: MemberManageContext
  readOnlyPosters?: ReadOnlyPostersConfig
}) {
  const isHumanAdmin = mem.kind !== "bot" && canManageServer(mem.role)
  const canManageMemberPermission = Boolean(readOnlyPosters?.canManage && actionsEnabled && !isHumanAdmin)
  const isReadOnlyChannel = readOnlyPosters?.isReadOnlyChannel ?? (readOnlyPosters !== undefined && readOnlyPosters.onSetPermission === undefined)
  const isAllowedPoster = Boolean(readOnlyPosters?.allowedUserIds.has(mem.userId))
  const effectivePermission: ChannelPermission = readOnlyPosters?.noAccessUserIds?.has(mem.userId)
    ? "none"
    : readOnlyPosters?.readOnlyUserIds?.has(mem.userId)
      ? "read"
      : isReadOnlyChannel && !isHumanAdmin && !isAllowedPoster
        ? "read"
        : "write"
  const activeOverride = readOnlyPosters?.overridesByUserId?.get(mem.userId)
  const posterPending = Boolean(readOnlyPosters?.pendingUserIds?.has(mem.userId))
  const showQuickPosterToggle = Boolean(canManageMemberPermission && isReadOnlyChannel && readOnlyPosters?.onTogglePoster)
  const showPermissionSubmenu = Boolean(canManageMemberPermission && readOnlyPosters?.onSetPermission)
  const posterToggleItem = (showQuickPosterToggle || showPermissionSubmenu) ? (
    <>
      {showQuickPosterToggle && (
        <ContextMenuItem
          data-testid={tid.memberPosterToggleMenuItem(mem.userId)}
          disabled={posterPending}
          onClick={() => readOnlyPosters?.onTogglePoster?.(mem, effectivePermission !== "write")}
        >
          {effectivePermission === "write" ? (
            <>
              <Lock className="size-4" /> {msg.community_members_perm_set_read_only()}
            </>
          ) : (
            <>
              <Pencil className="size-4" /> {msg.community_members_perm_allow_posting()}
            </>
          )}
        </ContextMenuItem>
      )}
      {showPermissionSubmenu && (
        <ContextMenuSub>
          <ContextMenuSubTrigger
            data-testid={tid.memberPermissionMenuTrigger(mem.userId)}
            disabled={posterPending}
          >
            <Lock className="size-4" />
            {community_members_channel_permission()}
          </ContextMenuSubTrigger>
          <ContextMenuSubContent>
            <ContextMenuRadioGroup
              value={effectivePermission}
              onValueChange={(value) => {
                const next = value as ChannelPermission
                if (next !== effectivePermission || activeOverride !== next) {
                  readOnlyPosters?.onSetPermission?.(mem, next)
                }
              }}
            >
              <ContextMenuRadioItem
                value="write"
                data-testid={tid.memberPermissionOption(mem.userId, "write")}
                closeOnClick
              >
                {community_members_perm_can_write()}
              </ContextMenuRadioItem>
              <ContextMenuRadioItem
                value="read"
                data-testid={tid.memberPermissionOption(mem.userId, "read")}
                closeOnClick
              >
                {community_members_perm_read_only()}
              </ContextMenuRadioItem>
              <ContextMenuRadioItem
                value="none"
                data-testid={tid.memberPermissionOption(mem.userId, "none")}
                closeOnClick
              >
                {community_members_perm_no_access()}
              </ContextMenuRadioItem>
            </ContextMenuRadioGroup>
            {activeOverride !== undefined && readOnlyPosters?.onResetPermission && (
              <>
                <ContextMenuSeparator />
                <ContextMenuItem
                  data-testid={tid.memberPermissionReset(mem.userId)}
                  disabled={posterPending}
                  onClick={() => readOnlyPosters.onResetPermission?.(mem)}
                >
                  {community_members_perm_reset_default()}
                </ContextMenuItem>
              </>
            )}
          </ContextMenuSubContent>
        </ContextMenuSub>
      )}
    </>
  ) : null
  const button = (
    <button
      type="button"
      data-testid={tid.memberRow(mem.userId)}
      onClick={(e) => onOpenProfile?.(mem.name, e, undefined, mem.userId)}
      className="flex w-full items-center gap-3 rounded-md px-2 py-2 select-none outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <MemberIdentityRow
        name={mem.name}
        discriminator={showDiscriminator ? mem.discriminator : undefined}
        avatarLabel={mem.avatar}
        avatarSeed={mem.userId}
        presence={mem.status}
        dim={isPresenceOffline(mem.status)}
        secondary={hasStatus(mem.statusEmoji, mem.statusText) ? `${mem.statusEmoji} ${mem.statusText}` : (mem.sub || undefined)}
      />
      {mem.isCreator && (
        <Badge variant="secondary" className="h-4.5 px-1.5 py-0 text-muted-foreground">
          {community_members_owner_badge()}
        </Badge>
      )}
      {isHiddenOwnBot ? (
        <HiddenBotBadge userId={mem.userId} scope={hiddenBotScope} />
      ) : mem.kind === "bot" ? (
        <Badge variant="secondary" className="h-4.5 px-1.5 py-0 text-muted-foreground">
          {community_bots_privacy_bot_label()}
        </Badge>
      ) : null}
    </button>
  )

  // Private channel/post roster or thread participant row: Leave (self) /
  // Remove (unit creator on other explicit members). Replaces the server-scoped
  // Role/Kick menu — eviction here is unit membership/participation, not a
  // server kick. Remove is creator-only (admins have no content privilege); the
  // creator's own row is locked (no Leave, never removable).
  if (manageContext) {
    const isSelf = mem.userId === manageContext.viewerUserId
    // Self may leave unless they're the creator (owners keep the unit).
    const canLeave = manageContext.actionable !== false && isSelf && !mem.isCreator
    // Creator may remove other EXPLICIT members, but never the creator row.
    // `source` is undefined for thread participants (all real rows) → treat as
    // removable; for channel/post only explicit rows are removable.
    const canRemove =
      !isSelf &&
      manageContext.actionable !== false &&
      manageContext.viewerIsCreator &&
      !mem.isCreator &&
      (mem.source === undefined || mem.source === "explicit" || mem.source === "added")
    if (!canLeave && !canRemove && !posterToggleItem) return button
    return (
      <ContextMenu>
        <ContextMenuTrigger render={button} />
        <ContextMenuContent className="w-48">
          <div className="truncate px-2 py-1 text-xs font-semibold text-muted-foreground">{mem.name}</div>
          {posterToggleItem}
          {posterToggleItem && (canLeave || canRemove) && <ContextMenuSeparator />}
          {canLeave ? (
            <ContextMenuItem onClick={() => onRequestManage("leave", mem)} className="text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive">
              <LogOut className="size-4" /> {community_members_leave()}
            </ContextMenuItem>
          ) : canRemove ? (
            <ContextMenuItem onClick={() => onRequestManage("remove", mem)} className="text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive">
              <UserMinus className="size-4" /> {community_members_remove_member({ name: mem.name })}
            </ContextMenuItem>
          ) : null}
        </ContextMenuContent>
      </ContextMenu>
    )
  }

  const hasServerMenu = hasMemberMenu(canManage && !!(onSetRole || onKick), mem.role, { role: myRole, userId: currentUserId }, mem.userId)
  if (!hasServerMenu && !posterToggleItem) return button
  return (
    <ContextMenu>
      <ContextMenuTrigger render={button} />
      <ContextMenuContent className="w-48">
        <div className="truncate px-2 py-1 text-xs font-semibold text-muted-foreground">{mem.name}</div>
        {posterToggleItem}
        {posterToggleItem && hasServerMenu && <ContextMenuSeparator />}
        {hasServerMenu && (
          <>
            <ContextMenuSub>
              <ContextMenuSubTrigger disabled={!onSetRole}>
                <Shield className="size-4" />
                {community_members_role_menu()}
              </ContextMenuSubTrigger>
              <ContextMenuSubContent>
                <ContextMenuRadioGroup
                  value={mem.role}
                  onValueChange={(value) => {
                    const r = value as Role
                    onSetRole?.(mem.id, r)
                  }}
                >
                  {SETTABLE_ROLES.map((r) => (
                    <ContextMenuRadioItem key={r} value={r} closeOnClick>
                      {capitalize(r)}
                    </ContextMenuRadioItem>
                  ))}
                </ContextMenuRadioGroup>
              </ContextMenuSubContent>
            </ContextMenuSub>
            <ContextMenuSeparator />
            <ContextMenuItem disabled={!onKick} onClick={() => onKick?.(mem)} className="text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive">
              <UserMinus className="size-4" /> {community_members_remove_member({ name: mem.name })}
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}

function MemberListSkeleton({
  showSearch,
  showBotPermissions = false,
  showAddMember,
}: {
  showSearch: boolean
  showBotPermissions?: boolean
  showAddMember: boolean
}) {
  const groups: { width: number; rows: number }[] = [
    { width: 60, rows: 1 },
    { width: 60, rows: 2 },
    { width: 60, rows: 6 },
  ]
  const skeletonGroupRef = useSkeletonGroupRef<HTMLElement>()
  return (
    <aside ref={skeletonGroupRef} data-skeleton-group="" className="flex h-full flex-col alook-rounded-inherit bg-background">
      {(showSearch || showBotPermissions || showAddMember) && (
        <div className="flex shrink-0 items-center gap-2 px-4 pt-3 pb-2">
          {showSearch && <Skeleton className="h-9 flex-1 rounded-md" />}
          {showBotPermissions && <Skeleton className="size-9 shrink-0 rounded-md" />}
          {showAddMember && <Skeleton className="size-9 shrink-0 rounded-md" />}
        </div>
      )}
      <ScrollArea className="min-h-0 flex-1" viewportClassName="scroll-fade-y scroll-fade-4">
        <div className="px-4 py-4">
          {groups.map((g, i) => (
            <div key={i} className="mb-4">
              <Skeleton className="mb-2 ml-1 h-3 rounded" style={{ width: g.width }} />
              <div className="space-y-1">
                {Array.from({ length: g.rows }).map((_, j) => (
                  <div key={j} className="flex items-center gap-3 rounded-md px-2 py-2">
                    <Skeleton className="size-8 shrink-0 rounded-full" />
                    <Skeleton className="h-3.5 w-3/5 rounded" />
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </ScrollArea>
    </aside>
  )
}
