"use client"
import { observeVisibilitySentinel } from "@/lib/observe-visibility-sentinel"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { createStore, useSelector } from "@tanstack/react-store"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useCallback, useEffect, useMemo, useRef } from "react"
import { elementScroll, useVirtualizer, type Rect, type Virtualizer } from "@tanstack/react-virtual"
import { Bot, Shield, UserMinus, Search, UserPlus, LogOut } from "@/components/icons/lucide";
import {
  ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator,
  ContextMenuSub, ContextMenuSubTrigger, ContextMenuSubContent,
  ContextMenuRadioGroup, ContextMenuRadioItem,
} from "@/components/ui/context-menu"
import { Skeleton } from "@/components/ui/skeleton"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Input } from "@/components/ui/input"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { toastApiError } from "@/lib/api/client"
import {
  COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
  useDeferredVirtualizerScrollElement,
} from "@/hooks/community/virtualizer-react-options"
import { hasStatus } from "../social/status-presets"
import { tid } from "@/lib/community/testids"
import type { Member } from "@/lib/community/models/people"
import type { OpenProfile } from "@/components/community/social/profile-types"
import type { MemberBotAccessContext, MemberManageContext } from "@/components/community/members/member-management-types"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import {
  canManageServer,
  canManageServerMember,
  isPresenceOffline,
  isPresenceOnline,
  isServerOwner,
  ROLES,
  type CommunityRole as Role,
} from "@alook/shared"
import { MemberIdentityRow } from "./member-identity-row"
import { VirtualRows } from "../messages/list/virtual-cursor-list"

type ManageConfirm = { kind: "leave" | "remove" | "remove-bot"; memberId: string }

const SETTABLE_ROLES: Role[] = ["admin", "member"]

// Initial row heights used by the virtualizer before ResizeObserver settles.
// Match (or slightly over-estimate) rendered heights so Frame 1 never overlaps
// rows: MemberRow has py-2 (16px) + 32px Avatar = 48px single-line, and ~51px
// with a secondary status/sub line. Group headers are shorter than rows.
const ROW_HEIGHT = 48
const ROW_HEIGHT_WITH_SECONDARY = 52
const HEADER_HEIGHT = 32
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

export function scrollMemberListElement<TScrollElement extends Element, TItemElement extends Element>(
  offset: number,
  options: { adjustments?: number; behavior?: ScrollBehavior },
  instance: Virtualizer<TScrollElement, TItemElement>,
): void {
  // On initial mount, Virtualizer._willUpdate calls _scrollToOffset(0) on a fresh
  // scroll container already at top (scrollOffset null/0). Skip that no-op scrollTo(0)
  // to avoid an ~18ms forced UpdateLayoutTree while the enclosing Sheet opens.
  if (offset === 0 && !options.adjustments && (instance.scrollOffset === null || instance.scrollOffset === 0)) {
    return
  }
  elementScroll(offset, options, instance)
}

type MemberListFlatItem =
  | { kind: "header"; label: string; count: number; key: string }
  | { kind: "row"; member: Member; key: string }

export function estimateMemberListItemSize(item: MemberListFlatItem | undefined): number {
  if (!item) return ROW_HEIGHT
  if (item.kind === "header") return HEADER_HEIGHT
  const { member } = item
  return hasStatus(member.statusEmoji, member.statusText) || Boolean(member.sub)
    ? ROW_HEIGHT_WITH_SECONDARY
    : ROW_HEIGHT
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function isChannelBotRow(member: Member): boolean {
  return member.kind === "bot" || member.source === "explicit"
}

function groupMembers(members: Member[], separateBots = false): { label: string; list: Member[] }[] {
  const bots = separateBots ? members.filter(isChannelBotRow) : []
  const humans = separateBots ? members.filter((m) => !isChannelBotRow(m)) : members
  const owner = humans.filter((m) => isServerOwner(m.role))
  const admin = humans.filter((m) => m.role === ROLES.ADMIN)
  const rest = humans.filter((m) => m.role === ROLES.MEMBER)
  const online = rest.filter((m) => isPresenceOnline(m.status))
  const offline = rest.filter((m) => isPresenceOffline(m.status))
  return [
    { label: "Bots", list: bots },
    { label: "Owner", list: owner },
    { label: "Admin", list: admin },
    { label: "Online", list: online },
    { label: "Offline", list: offline },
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

function flattenGroups(members: Member[], separateBots = false): MemberListFlatItem[] {
  const items: MemberListFlatItem[] = []
  for (const group of groupMembers(members, separateBots)) {
    items.push({
      kind: "header",
      label: group.label,
      count: group.list.length,
      key: `header:${group.label}`,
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
  botAccess,
  myRole,
  currentUserId,
  onOpenProfile,
  onSetRole,
  onKick,
  known = true,
  actionsEnabled = true,
  failed,
  retrying,
  onRetry,
}: {
  scopeId?: string
  members: Member[]
  loading?: boolean
  known?: boolean
  actionsEnabled?: boolean
  failed?: boolean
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
  botAccess?: MemberBotAccessContext
  myRole?: Role
  currentUserId?: string
  onOpenProfile?: OpenProfile
  onSetRole?: (memberId: string, role: Role) => void
  onKick?: (memberId: string, assert?: ActiveViewGuard) => Promise<unknown> | void
}) {
  const source = useCommunityViewSource("member-list:" + scopeId)
  const client = useQueryClient()
  const commandKey = ["community", "member-list-command", scopeId]
  const ui = useMemo(() => ({ scope: [scopeId, source.signal], store: createStore({ kickTargetId: null as string | null, manageConfirm: null as ManageConfirm | null, query: "" }) }), [scopeId, source.signal]).store
  const kickTargetId = useSelector(ui, (state) => state.kickTargetId)
  const manageConfirm = useSelector(ui, (state) => state.manageConfirm)
  const query = useSelector(ui, (state) => state.query)
  const setKickTargetId = useCallback((kickTargetId: string | null) => ui.setState((state) => ({ ...state, kickTargetId })), [ui])
  const setManageConfirm = useCallback((manageConfirm: ManageConfirm | null) => ui.setState((state) => ({ ...state, manageConfirm })), [ui])
  const setQuery = (query: string) => ui.setState((state) => ({ ...state, query }))
  const kickTarget = members.find((member) => member.id === kickTargetId)
  const manageTarget = members.find((member) => member.id === manageConfirm?.memberId)
  type Intent = { kind: "kick" | "leave" | "remove" | "remove-bot"; memberId: string; userId: string; work: (id: string, assert?: ActiveViewGuard) => Promise<unknown> | void; assert: ReturnType<typeof source.capture> }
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
    onError: (error, intent) => toastApiError(error, intent.kind === "kick" ? "Failed to kick member" : intent.kind === "leave" ? "Failed to leave" : "Failed to remove", intent.assert),
  })
  const kicking = command.isPending && command.variables?.kind === "kick" && command.variables.assert.signal === source.signal
  const actioning = command.isPending && command.variables?.kind !== "kick" && command.variables?.assert.signal === source.signal
  const canManage = actionsEnabled && canManageServer(myRole)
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

  const items = useMemo(() => flattenGroups(members, Boolean(botAccess)), [botAccess, members])
  const addedBotCount = useMemo(() => (botAccess ? members.filter(isChannelBotRow).length : 0), [botAccess, members])
  const duplicateNames = useMemo(() => computeDuplicateNames(members), [members])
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
    scrollToFn: scrollMemberListElement,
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
    return <MemberListSkeleton showSearch={Boolean(onSearch)} showAddMember={Boolean(onAddMember)} />
  }

  return (
    <>
      <ConfirmDialog
        open={!!kickTargetId}
        onOpenChange={(o) => { if (!o && !kicking) setKickTargetId(null) }}
        title={`Remove ${kickTarget?.name ?? "this member"} from this server?`}
        description="They will be removed from this server but can rejoin with an invite."
        confirmLabel="Remove"
        loadingLabel="Removing…"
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
              ? `Leave /${manageContext?.unitLabel ?? ""}?`
              : manageConfirm.kind === "remove-bot"
                ? `Remove ${manageTarget?.name ?? "this bot"} from /${botAccess?.unitLabel ?? ""}?`
                : `Remove ${manageTarget?.name ?? "this member"}?`
          }
          description={
            manageConfirm.kind === "remove-bot"
              ? "This bot will become read-only in this channel and stop following it."
              : manageContext?.unitKind === "thread"
                ? manageConfirm.kind === "leave"
                  ? "You'll stop getting notified about new replies. You can still read this thread or reply anytime."
                  : "They'll stop getting notified about new replies, but can still read this thread."
                : manageConfirm.kind === "leave"
                  ? "You'll lose access until you're added back."
                  : "They'll lose access until they're added back."
          }
          confirmLabel={manageConfirm.kind === "leave" ? "Leave" : "Remove"}
          loadingLabel={manageConfirm.kind === "leave" ? "Leaving…" : "Removing…"}
          loading={actioning}
          confirmVariant="destructive"
          onConfirm={() => {
            if (!manageTarget || pending()) return
            if (manageConfirm.kind === "remove-bot") {
              if (!botAccess || botAccess.actionable === false) return
              command.mutate({ kind: "remove-bot", memberId: manageTarget.id, userId: manageTarget.userId, work: botAccess.onRemoveBot, assert: source.capture() })
              return
            }
            if (!manageContext || manageContext.actionable === false) return
            const work = manageConfirm.kind === "leave" ? manageContext.onLeave : manageContext.onRemove
            command.mutate({ kind: manageConfirm.kind, memberId: manageTarget.id, userId: manageTarget.userId, work, assert: source.capture() })
          }}
        />
      )}
      <aside className="flex h-full flex-col bg-background">
        {failed && (
          <div role="alert" className="flex shrink-0 items-center gap-2 px-4 py-3 text-sm text-muted-foreground">
            <span>Could not {known ? "refresh" : "load"} members.</span>
            <Button variant="ghost" size="sm" disabled={!onRetry || retrying} onClick={onRetry}>{retrying ? "Retrying…" : "Retry"}</Button>
          </div>
        )}
        {(onSearch || onAddMember) && (
          <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3">
            {onSearch && (
              <div className="relative flex-1">
                <Search className="absolute left-2 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-9 pl-8"
                  placeholder="Search members"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
            )}
            {onAddMember && (
              <IconButton variant="ghost" size="icon"
                type="button"
                onClick={onAddMember}
                className="grid size-9 shrink-0 place-items-center rounded-md border border-border text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                tooltip="Add members"
              >
                <UserPlus className="size-4" />
              </IconButton>
            )}
          </div>
        )}
        {botAccess && (
          <div
            data-testid={tid.channelMembersBotAccessSummary}
            className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/30 px-4 py-2.5"
          >
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Bot className="size-3.5 shrink-0 text-muted-foreground" />
                <span>Bots ({addedBotCount})</span>
              </div>
              <p className="text-xs text-muted-foreground">
                {botAccess.policy === "admins_only"
                  ? "Admins only can add bots."
                  : "Members can add their own bots."}
              </p>
            </div>
            {botAccess.canAddBot && botAccess.onAddBot && (
              <Button
                variant="outline"
                size="xs"
                type="button"
                data-testid={tid.channelMembersAddBotButton}
                disabled={botAccess.actionable === false}
                onClick={botAccess.onAddBot}
              >
                <UserPlus className="size-3" />
                Add bot
              </Button>
            )}
          </div>
        )}
        <ScrollArea className="min-h-0 flex-1" viewportClassName="scroll-fade-y scroll-fade-4" viewportRef={scrollRef}>
          <div className="px-4">
            <VirtualRows
              items={items}
              virtualizer={rowVirtualizer}
              rowRole="listitem"
              renderItem={(item) => item.kind === "header" ? (
                <h3 className="mb-2 px-1 text-xs font-medium tabular-nums text-muted-foreground">
                  {item.label} — {item.count}
                </h3>
              ) : (
                <MemberRow
                  mem={item.member}
                  canManage={canManage}
                  myRole={myRole}
                  currentUserId={currentUserId}
                  showDiscriminator={duplicateNames.has(item.member.name.toLowerCase())}
                  onOpenProfile={onOpenProfile}
                  onSetRole={onSetRole}
                  onKick={onKick ? (mem) => setKickTargetId(mem.id) : undefined}
                  onRequestManage={(kind, mem) => setManageConfirm({ kind, memberId: mem.id })}
                  manageContext={manageContext}
                  botAccess={botAccess}
                />
              )}
            />
            {hasMore && (
              <div ref={sentinelRef} className="py-2">
                {loadingMore && (
                  <div role="status" aria-label="Loading more members" aria-busy="true" className="space-y-1">
                    <span className="sr-only">Loading…</span>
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
  myRole,
  currentUserId,
  showDiscriminator,
  onOpenProfile,
  onSetRole,
  onKick,
  onRequestManage,
  manageContext,
  botAccess,
}: {
  mem: Member
  canManage: boolean
  myRole?: Role
  currentUserId?: string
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
  // Opens the Leave/Remove confirm for a private channel/post/thread row or restricted public bot row.
  onRequestManage: (kind: "leave" | "remove" | "remove-bot", mem: Member) => void
  manageContext?: MemberManageContext
  botAccess?: MemberBotAccessContext
}) {
  const isRemovableChannelBot = Boolean(
    botAccess
    && botAccess.actionable !== false
    && isChannelBotRow(mem)
    && (botAccess.viewerIsAdmin || mem.ownedByViewer === true),
  )
  const button = isRemovableChannelBot ? (
    <div className="flex w-full items-center gap-1 rounded-md hover:bg-accent">
      <button
        data-testid={tid.memberRow(mem.userId)}
        onClick={(e) => onOpenProfile?.(mem.name, e, undefined, mem.userId)}
        className="flex min-w-0 flex-1 items-center gap-3 px-2 py-2 text-left select-none"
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
        {mem.kind === "bot" && (
          <Badge variant="secondary" className="h-4.5 px-1.5 py-0 text-muted-foreground">Bot</Badge>
        )}
      </button>
      <IconButton
        variant="ghost"
        size="icon-xs"
        type="button"
        data-testid={tid.channelMembersRemoveBotButton(mem.userId)}
        tooltip="Remove bot from channel"
        onClick={() => onRequestManage("remove-bot", mem)}
        className="mr-1 shrink-0 text-muted-foreground hover:text-destructive"
      >
        <UserMinus className="size-3.5" />
      </IconButton>
    </div>
  ) : (
    <button
      data-testid={tid.memberRow(mem.userId)}
      onClick={(e) => onOpenProfile?.(mem.name, e, undefined, mem.userId)}
      className="flex w-full items-center gap-3 rounded-md px-2 py-2 select-none hover:bg-accent"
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
        <Badge variant="secondary" className="h-4.5 px-1.5 py-0 text-muted-foreground">Owner</Badge>
      )}
      {mem.kind === "bot" && (
        <Badge variant="secondary" className="h-4.5 px-1.5 py-0 text-muted-foreground">Bot</Badge>
      )}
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
    if (!canLeave && !canRemove) return button
    return (
      <ContextMenu>
        <ContextMenuTrigger render={button} />
        <ContextMenuContent className="w-48">
          <div className="truncate px-2 py-1 text-xs font-semibold text-muted-foreground">{mem.name}</div>
          {canLeave ? (
            <ContextMenuItem onClick={() => onRequestManage("leave", mem)} className="text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive">
              <LogOut className="size-4" /> Leave
            </ContextMenuItem>
          ) : (
            <ContextMenuItem onClick={() => onRequestManage("remove", mem)} className="text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive">
              <UserMinus className="size-4" /> Remove {mem.name}
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      </ContextMenu>
    )
  }

  if (!hasMemberMenu(canManage && !!(onSetRole || onKick), mem.role, { role: myRole, userId: currentUserId }, mem.userId)) return button
  return (
    <ContextMenu>
      <ContextMenuTrigger render={button} />
      <ContextMenuContent className="w-48">
        <div className="truncate px-2 py-1 text-xs font-semibold text-muted-foreground">{mem.name}</div>
        <ContextMenuSub>
          <ContextMenuSubTrigger disabled={!onSetRole}>
            <Shield className="size-4" />
            Role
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
          <UserMinus className="size-4" /> Kick {mem.name}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

function MemberListSkeleton({
  showSearch,
  showAddMember,
}: {
  showSearch: boolean
  showAddMember: boolean
}) {
  const groups: { width: number; rows: number }[] = [
    { width: 60, rows: 1 },
    { width: 60, rows: 2 },
    { width: 60, rows: 6 },
  ]
  return (
    <aside className="flex h-full flex-col bg-background">
      {(showSearch || showAddMember) && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3">
          {showSearch && <Skeleton className="h-9 flex-1 rounded-md" />}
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
