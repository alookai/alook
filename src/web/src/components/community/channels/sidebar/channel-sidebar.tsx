"use client"

import {
  community_bots_local_triggers_delete_title,
} from "#paraglide/messages/community_bots_local_triggers_delete_title"
import { community_channels_add_channel } from "#paraglide/messages/community_channels_add_channel"
import { community_channels_bot_privacy } from "#paraglide/messages/community_channels_bot_privacy"
import { community_channels_create_category } from "#paraglide/messages/community_channels_create_category"
import { community_channels_create_channel } from "#paraglide/messages/community_channels_create_channel"
import { community_channels_delete_category } from "#paraglide/messages/community_channels_delete_category"
import { community_channels_delete_category_desc } from "#paraglide/messages/community_channels_delete_category_desc"
import { community_channels_delete_channel } from "#paraglide/messages/community_channels_delete_channel"
import { community_channels_delete_channel_desc } from "#paraglide/messages/community_channels_delete_channel_desc"
import { community_channels_delete_channel_title } from "#paraglide/messages/community_channels_delete_channel_title"
import { community_channels_empty_admin_desc } from "#paraglide/messages/community_channels_empty_admin_desc"
import { community_channels_empty_member_desc } from "#paraglide/messages/community_channels_empty_member_desc"
import { community_channels_invites } from "#paraglide/messages/community_channels_invites"
import { community_channels_leave_target_title } from "#paraglide/messages/community_channels_leave_target_title"
import {
  community_channels_loading_server_channels,
} from "#paraglide/messages/community_channels_loading_server_channels"
import { community_channels_no_channels } from "#paraglide/messages/community_channels_no_channels"
import { community_channels_overview } from "#paraglide/messages/community_channels_overview"
import { community_channels_trust } from "#paraglide/messages/community_channels_trust"
import { community_shell_rail_leave_server } from "#paraglide/messages/community_shell_rail_leave_server"
import { community_shell_rail_leave_server_desc } from "#paraglide/messages/community_shell_rail_leave_server_desc"
import {
  community_shell_rail_notification_settings,
} from "#paraglide/messages/community_shell_rail_notification_settings"
import { community_shell_rail_server_settings } from "#paraglide/messages/community_shell_rail_server_settings"
import { community_shell_server_no_channels } from "#paraglide/messages/community_shell_server_no_channels"
import { home_demo_invite_server_aria } from "#paraglide/messages/home_demo_invite_server_aria"
import { home_demo_members_title } from "#paraglide/messages/home_demo_members_title"
import { overlayLoad } from "@/lib/overlay-load"
import type { ContextMenu as ContextMenuPrimitive } from "@base-ui/react/context-menu"
import type { Menu as MenuPrimitive } from "@base-ui/react/menu"
import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useVirtualizer } from "@tanstack/react-virtual"
import { OfficialServerBadge } from "../../official-server-badge"
import type { ServerBadge } from "@alook/shared/community-resources"
import { channelHref } from "@/lib/community/navigation/community-route"
import { createElement, Fragment, memo, useCallback, useEffect, useMemo, useRef, type ComponentProps } from "react"
import { Hash, Link2, Settings, Users, Bell, Bot, ChevronDown, UserPlus, Plus, LogOut, Shield } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { EmptyState } from "../../empty-state"
import {
  trackEmptyStateCtaClick,
  useTrackEmptyStateShown,
} from "@/hooks/community/use-empty-state-telemetry"
import { CommunityDndProvider, useCommunityDndScrolling } from "../../community-dnd"
import { ChannelDndScope, ChannelDropContainer } from "./channel-dnd"
import { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem } from "@/components/ui/context-menu"
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { IconButton } from "@/components/ui/icon-button"
import { Skeleton } from "@/components/ui/skeleton"
import { useBrandCjkFont } from "@/hooks/use-brand-cjk-font"
import { useSkeletonGroupRef } from "@/hooks/use-skeleton-group"
import { ScrollArea, ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { SortableCategory } from "./sortable-category"
import { SortableChannel, PendingChannelRow } from "./sortable-channel"
import { projectChannelTreeDrop, type ChannelCategoryMove, type ChannelTree, type ChannelTreeDrop } from "./use-channel-tree"
import type { NavigationChannel } from "@/lib/community/models/navigation"
import type { SettingsSection } from "@/components/community/settings/settings-types"
import { preloadServerSettings } from "@/components/community/settings/server-settings-lazy"
import type { ChannelBotDefaultPermission, ChannelDefaultNotificationLevel, ChannelPostingPolicy, ChannelType, NotifLevel, ServerDefaultNotificationLevel } from "@alook/shared"
import { resolveChannelInheritedNotification } from "@/lib/community/channels/default-notification-options"
import { tid } from "@/lib/community/testids"
import type { ForumSidebarThread } from "@/hooks/community/use-forum-sidebar-threads"
import { ForumPostCountsStatus } from "../forum/forum-post-count"
import {
  FORUM_SIDEBAR_ROW_HEIGHT,
  ForumSidebarThreadRow,
  SidebarThreadBranch,
} from "./forum-sidebar-thread-row"
import {
  COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
  measureCommunityVirtualizerElementFromResizeObserver,
  observeCommunityVirtualizerRectFromResizeObserver,
} from "@/hooks/community/virtualizer-react-options"

const CHANNEL_SIDEBAR_VIRTUALIZE_THRESHOLD = 60

const loadShellOverlaysBundle = () => import("../../shell/shell-overlays-bundle")

const createChannelDialogLazy = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((m) => m.CreateChannelDialog),
)
const createCategoryDialogLazy = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((m) => m.CreateCategoryDialog),
)
const categorySettingsDialogLazy = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((m) => m.CategorySettingsDialog),
)
const inviteDialogLazy = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((m) => m.InviteDialog),
)
const channelAddMembersDialogLazy = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((m) => m.ChannelAddMembersDialog),
)

function preloadChannelSidebarDialogs(): void {
  void inviteDialogLazy.preload().catch(() => undefined)
}

type ChannelPolicyOpts = { postingPolicy?: ChannelPostingPolicy; botDefaultPermission?: ChannelBotDefaultPermission; defaultNotificationLevel?: ChannelDefaultNotificationLevel | null }

function pickChannelPolicyOpts({ postingPolicy, botDefaultPermission, defaultNotificationLevel }: ChannelPolicyOpts): ChannelPolicyOpts | undefined {
  if (!postingPolicy && !botDefaultPermission && defaultNotificationLevel === undefined) return undefined
  return { ...(postingPolicy ? { postingPolicy } : {}), ...(botDefaultPermission ? { botDefaultPermission } : {}), ...(defaultNotificationLevel !== undefined ? { defaultNotificationLevel } : {}) }
}

function resolveEffectiveMute(opts: {
  id: string; parentId?: string; fallbackMuted?: boolean
  channelDefaultLevel?: ChannelDefaultNotificationLevel | null; parentDefaultLevel?: ChannelDefaultNotificationLevel | null
  mutedChannels?: Readonly<Record<string, boolean>>; userServerNotifLevel?: NotifLevel
  serverDefaultNotificationLevel?: ServerDefaultNotificationLevel; serverMuted?: boolean
}): boolean {
  if (opts.mutedChannels && opts.id in opts.mutedChannels) return Boolean(opts.mutedChannels[opts.id])
  if (opts.parentId && opts.mutedChannels && opts.parentId in opts.mutedChannels) return Boolean(opts.mutedChannels[opts.parentId])
  if (opts.channelDefaultLevel !== undefined || opts.parentDefaultLevel !== undefined || opts.userServerNotifLevel !== undefined) {
    return resolveChannelInheritedNotification({ userServerLevel: opts.userServerNotifLevel, channelDefaultLevel: opts.channelDefaultLevel, parentDefaultLevel: opts.parentDefaultLevel, serverDefaultLevel: opts.serverDefaultNotificationLevel }).value === "nothing" || Boolean(opts.fallbackMuted)
  }
  return Boolean(opts.serverMuted || opts.fallbackMuted)
}

type SidebarVirtualEntry =
  | { kind: "category-header"; key: string; id: string; name: string; open: boolean; isPrivate: boolean; pending: boolean; hasChannels: boolean; canCreate: boolean }
  | { kind: "empty-category"; key: string; categoryId: string; canCreate: boolean }
  | { kind: "channel"; key: string; channel: NavigationChannel; categoryId: string; isPrivate: boolean }
  | { kind: "pending-channel"; key: string; channel: NavigationChannel }
  | { kind: "forum-threads"; key: string; parentId: string; parentMuted?: boolean; parentDefaultLevel?: ChannelDefaultNotificationLevel | null; threads: ForumSidebarThread[] }
  | { kind: "drop-end"; key: string; categoryId: string; before: boolean; lastRowId?: string }

type Dialog =
  | { kind: "create-channel"; categoryId: string }
  | ({ kind: "edit-channel"; id: string; categoryId: string; name: string; type: ChannelType } & ChannelPolicyOpts)
  | { kind: "create-category" }
  | { kind: "category-settings"; categoryId: string }
  | { kind: "manage-members"; channelId: string; channelName: string }
  | { kind: "delete-channel"; channelId: string; channelName: string }
  | { kind: "delete-category"; categoryId: string; categoryName: string }
  | { kind: "leave-server" }
  | null

export type ChannelSidebarProps = {
  tree: ChannelTree
  serverName: string
  official?: boolean
  badge?: ServerBadge | null
  activeChannel: string
  setActiveChannel: (id: string) => void
  noHeader?: boolean
  onOpenSettings?: (section?: SettingsSection) => void
  onOpenNotifications?: () => void
  onLeaveServer?: () => void
  isAdmin?: boolean
  canInvite?: boolean
  canCreatePrivateChannel?: boolean
  reorderPending?: boolean
  currentUserId?: string
  onBlockedCreate?: () => void
  mutedChannels?: Record<string, boolean>
  serverMuted?: boolean
  userServerNotifLevel?: NotifLevel
  serverDefaultNotificationLevel?: ServerDefaultNotificationLevel
  onCreateChannel?: (categoryId: string, name: string, type: ChannelType, opts?: ChannelPolicyOpts) => Promise<string | null> | void
  onCreateCategory?: (name: string, opts?: { private?: boolean }) => Promise<string | null> | void
  onDeleteChannel?: (channelId: string) => void
  onDeleteCategory?: (categoryId: string) => void
  onUpdateCategory?: (categoryId: string, opts: { name?: string }) => void
  onRenameChannel?: (channelId: string, name: string, opts?: ChannelPolicyOpts) => void
  onReorderCategories?: (categoryIds: string[]) => void
  onReorderChannels?: (channelIds: string[], move?: ChannelCategoryMove) => void
  serverId?: string
  invitePopoverOpen?: boolean
  onInvitePopoverOpenChange?: (open: boolean) => void
  forumThreadsByParent?: Record<string, ForumSidebarThread[]>
  activeThreadId?: string | null
  onSelectForumThread?: (parentId: string, id: string) => void
  onTogglePinThread?: (thread: ForumSidebarThread) => void
  onLeaveThread?: (thread: ForumSidebarThread) => void
}

function ChannelSidebarContent({
  tree, serverName, official, badge, activeChannel, setActiveChannel, noHeader,
  onOpenSettings, onOpenNotifications, onLeaveServer,
  isAdmin = true, canInvite = true, canCreatePrivateChannel = true, reorderPending = false, currentUserId, onBlockedCreate, mutedChannels, serverMuted, userServerNotifLevel, serverDefaultNotificationLevel,
  onCreateChannel, onCreateCategory, onDeleteChannel, onDeleteCategory,
  onUpdateCategory, onRenameChannel, onReorderCategories, onReorderChannels,
  serverId, invitePopoverOpen, onInvitePopoverOpenChange,
  forumThreadsByParent = {}, activeThreadId, onSelectForumThread, onTogglePinThread, onLeaveThread,
}: ChannelSidebarProps) {
  const { collapsed, catOrder, order, catNames, catPrivate, catPending, toggleCat } = tree
  useBrandCjkFont([serverName, ...Object.values(catNames)])
  const scrollRef = useRef<HTMLDivElement>(null)
  useCommunityDndScrolling(scrollRef, "community/channel-tree")
  const menuActionsRef = useRef<ContextMenuPrimitive.Root.Actions | null>(null)
  const headerMenuActionsRef = useRef<MenuPrimitive.Root.Actions | null>(null)
  const hasHeaderMenu = Boolean(onOpenNotifications || onOpenSettings || isAdmin || onLeaveServer)
  useEffect(() => {
    if (!hasHeaderMenu) {
      headerMenuActionsRef.current?.close()
      headerMenuActionsRef.current?.unmount()
    }
  }, [hasHeaderMenu])
  useEffect(() => {
    if (!isAdmin) {
      menuActionsRef.current?.close()
      menuActionsRef.current?.unmount()
    }
  }, [isAdmin])
  const canReorder = isAdmin && !reorderPending
  const onDragEnd = useCallback((event: ChannelTreeDrop) => {
    const commit = projectChannelTreeDrop(tree, event)
    if (!commit || !canReorder) return
    if ("categoryIds" in commit) onReorderCategories?.(commit.categoryIds)
    else onReorderChannels?.(commit.channelIds, commit.move)
  }, [canReorder, onReorderCategories, onReorderChannels, tree])
  const [dialog, setDialog] = useAtom(useCreateAtom<Dialog>(null))
  const closeDialog = useCallback(() => setDialog(null), [setDialog])
  const inviteOpen = Boolean(onInvitePopoverOpenChange && invitePopoverOpen)
  const hasActiveSidebarThread = useMemo(() => (
    !!activeThreadId && Object.values(forumThreadsByParent)
      .some((threads) => threads.some((thread) => thread.id === activeThreadId))
  ), [activeThreadId, forumThreadsByParent])

  const noneCatId = useMemo(
    () => Object.keys(catNames).find((id) => catNames[id] === "") ?? "",
    [catNames],
  )
  const namedCategoryIds = useMemo(
    () => catOrder.filter((id) => catNames[id] !== ""),
    [catNames, catOrder],
  )

  // Who may create a channel where:
  //   - uncategorized (empty categoryId) / public category → admins only
  //   - private category → governed by server privateChannelCreatePolicy
  const canCreateInCategory = useCallback(
    (categoryId: string) => Boolean(onCreateChannel) && (catPrivate[categoryId] ? canCreatePrivateChannel : isAdmin),
    [canCreatePrivateChannel, catPrivate, isAdmin, onCreateChannel],
  )
  const requestCreateChannel = useCallback((categoryId: string) => {
    if (!canCreateInCategory(categoryId)) { onBlockedCreate?.(); return }
    setDialog({ kind: "create-channel", categoryId })
  }, [canCreateInCategory, onBlockedCreate, setDialog])

  const createChannel = useCallback(async (categoryId: string, ch: { name: string; type: ChannelType } & ChannelPolicyOpts) => {
    const id = await onCreateChannel?.(categoryId, ch.name, ch.type, pickChannelPolicyOpts(ch))
    if (id) setActiveChannel(id)
  }, [onCreateChannel, setActiveChannel])

  const handleEditChannel = useCallback((ch: NavigationChannel, categoryId = "") => {
    setDialog({
      kind: "edit-channel",
      id: ch.id,
      categoryId,
      name: ch.name,
      type: ch.type ?? "text",
      postingPolicy: ch.postingPolicy,
      botDefaultPermission: ch.botDefaultPermission,
      defaultNotificationLevel: ch.defaultNotificationLevel,
    })
  }, [setDialog])
  const handleRequestDeleteChannel = useCallback((ch: NavigationChannel) => {
    setDialog({ kind: "delete-channel", channelId: ch.id, channelName: ch.name })
  }, [setDialog])
  const handleManageChannelMembers = useCallback((ch: NavigationChannel) => {
    setDialog({ kind: "manage-members", channelId: ch.id, channelName: ch.name })
  }, [setDialog])
  const handleCategorySettings = useCallback((categoryId: string) => {
    setDialog({ kind: "category-settings", categoryId })
  }, [setDialog])
  const handleRequestDeleteCategory = useCallback((categoryId: string, categoryName: string) => {
    setDialog({ kind: "delete-category", categoryId, categoryName })
  }, [setDialog])

  const flatEntries = useMemo<SidebarVirtualEntry[]>(() => {
    const entries: SidebarVirtualEntry[] = []
    if (noneCatId) {
      const noneChannels = order[noneCatId] ?? []
      for (const ch of noneChannels) {
        if (ch.pending) {
          entries.push({ kind: "pending-channel", key: `pending:${ch.id}`, channel: ch })
        } else {
          entries.push({ kind: "channel", key: `ch:${ch.id}`, channel: ch, categoryId: noneCatId, isPrivate: false })
          const threads = forumThreadsByParent[ch.id]
          if (threads && threads.length > 0) {
            entries.push({ kind: "forum-threads", key: `threads:${ch.id}`, parentId: ch.id, parentMuted: ch.muted, parentDefaultLevel: ch.defaultNotificationLevel, threads })
          }
        }
      }
      entries.push({
        kind: "drop-end",
        key: `drop-end:${noneCatId}`,
        categoryId: noneCatId,
        before: noneChannels.length === 0,
        lastRowId: noneChannels.filter((channel) => !channel.pending).at(-1)?.id,
      })
    }
    for (const id of namedCategoryIds) {
      const channels = order[id] ?? []
      const open = channels.length === 0 || !collapsed.has(id)
      const canCreate = !catPending[id] && canCreateInCategory(id)
      entries.push({
        kind: "category-header",
        key: `cat:${id}`,
        id,
        name: catNames[id] ?? id,
        open,
        isPrivate: !!catPrivate[id],
        pending: !!catPending[id],
        hasChannels: channels.length > 0,
        canCreate,
      })
      if (open) {
        if (channels.length === 0) {
          entries.push({
            kind: "empty-category",
            key: `empty-cat:${id}`,
            categoryId: id,
            canCreate,
          })
        } else {
          for (const ch of channels) {
            if (ch.pending) {
              entries.push({ kind: "pending-channel", key: `pending:${ch.id}`, channel: ch })
            } else {
              entries.push({ kind: "channel", key: `ch:${ch.id}`, channel: ch, categoryId: id, isPrivate: !!catPrivate[id] })
              const threads = forumThreadsByParent[ch.id]
              if (threads && threads.length > 0) {
                entries.push({ kind: "forum-threads", key: `threads:${ch.id}`, parentId: ch.id, parentMuted: ch.muted, parentDefaultLevel: ch.defaultNotificationLevel, threads })
              }
            }
          }
        }
        entries.push({
          kind: "drop-end",
          key: `drop-end:${id}`,
          categoryId: id,
          before: false,
          lastRowId: channels.filter((channel) => !channel.pending).at(-1)?.id,
        })
      }
    }
    return entries
  }, [canCreateInCategory, catNames, catPending, catPrivate, collapsed, forumThreadsByParent, namedCategoryIds, noneCatId, order])

  const shouldVirtualize = flatEntries.length > CHANNEL_SIDEBAR_VIRTUALIZE_THRESHOLD
  // eslint-disable-next-line react-hooks/incompatible-library -- supported TanStack Virtual imperative adapter
  const sidebarVirtualizer = useVirtualizer({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    enabled: shouldVirtualize,
    count: shouldVirtualize ? flatEntries.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => {
      const entry = flatEntries[index]
      if (!entry) return 36
      if (entry.kind === "category-header") return 32
      if (entry.kind === "empty-category") return 44
      if (entry.kind === "forum-threads") return entry.threads.length * FORUM_SIDEBAR_ROW_HEIGHT
      if (entry.kind === "drop-end") return 16
      return 36
    },
    overscan: 10,
    initialRect: { width: 240, height: 600 },
    measureElement: measureCommunityVirtualizerElementFromResizeObserver,
    observeElementRect: observeCommunityVirtualizerRectFromResizeObserver,
  })
  const virtualEntries = shouldVirtualize ? sidebarVirtualizer.getVirtualItems() : []

  const renderForumThreads = (parentId: string, threads: ForumSidebarThread[], parentMuted?: boolean, parentDefaultLevel?: ChannelDefaultNotificationLevel | null) => {
    if (threads.length === 0) return null
    return (
      <SidebarThreadBranch count={threads.length}>
        {threads.map((thread) => (
          <ForumSidebarThreadRow
            key={thread.id}
            parentId={parentId}
            thread={thread}
            href={serverId ? channelHref(serverId, thread.id) : undefined}
            active={thread.id === activeThreadId}
            muted={resolveEffectiveMute({ id: thread.id, parentId, fallbackMuted: parentMuted, parentDefaultLevel, mutedChannels, userServerNotifLevel, serverDefaultNotificationLevel, serverMuted })}
            onSelectForumThread={onSelectForumThread}
            onTogglePinThread={onTogglePinThread}
            onLeaveThread={onLeaveThread}
          />
        ))}
      </SidebarThreadBranch>
    )
  }

  const totalChannelCount = useMemo(
    () => Object.values(order).reduce((sum, list) => sum + list.length, 0),
    [order],
  )
  const isServerCompletelyEmpty = totalChannelCount === 0 && namedCategoryIds.length === 0
  useTrackEmptyStateShown("text_channel", "no_channels", isServerCompletelyEmpty)
  const renderEmptyCategoryInterior = (categoryId: string, canCreate: boolean) => (
    canCreate ? (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-slot="empty-category-add-channel"
        onClick={() => requestCreateChannel(categoryId)}
        className="min-h-11 w-full justify-start gap-2 px-2 text-xs font-normal text-muted-foreground hover:bg-accent hover:text-foreground sm:min-h-8"
      >
        <Plus aria-hidden="true" className="size-3.5 shrink-0" />
        {community_channels_add_channel()}
      </Button>
    ) : (
      <p data-slot="empty-category-label" className="px-2 py-1.5 text-xs text-muted-foreground">
        {community_channels_no_channels()}
      </p>
    )
  )

  const channelTree = (
    <ChannelDndScope tree={tree} onDrop={onDragEnd} enabled={canReorder}>
      {isServerCompletelyEmpty ? (
        <div className="flex flex-1 flex-col">
          <EmptyState
            compact
            icon={Hash}
            label={community_shell_server_no_channels()}
            description={
              isAdmin && onCreateChannel
                ? community_channels_empty_admin_desc()
                : community_channels_empty_member_desc()
            }
            actionClassName="sm:hidden"
            action={
              isAdmin && onCreateChannel ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 gap-1.5"
                  onClick={() => {
                    trackEmptyStateCtaClick("text_channel", "no_channels", "create_channel")
                    requestCreateChannel(noneCatId)
                  }}
                >
                  <Plus aria-hidden="true" className="size-4" />
                  <span>{community_channels_create_channel()}</span>
                </Button>
              ) : undefined
            }
          />
          {noneCatId ? <ChannelDropContainer id={noneCatId} before lastRowId={undefined} /> : null}
        </div>
      ) : shouldVirtualize ? (
        <div ref={sidebarVirtualizer.containerRef} className="relative w-full shrink-0" style={{ height: sidebarVirtualizer.getTotalSize() }}>
          {virtualEntries.map((virtualItem) => {
            const entry = flatEntries[virtualItem.index]
            if (!entry) return null
            return (
              <div
                key={entry.key}
                data-index={virtualItem.index}
                ref={sidebarVirtualizer.measureElement}
                className="absolute top-0 left-0 w-full"
                style={{ transform: `translateY(${virtualItem.start}px)` }}
              >
                {entry.kind === "category-header" ? (
                  <SortableCategory
                    id={entry.id}
                    name={entry.name}
                    open={entry.open}
                    onToggle={toggleCat}
                    onAddChannel={entry.canCreate ? requestCreateChannel : undefined}
                    onSettings={!entry.pending && isAdmin ? handleCategorySettings : undefined}
                    onRequestDelete={!entry.pending && isAdmin ? handleRequestDeleteCategory : undefined}
                    isPrivate={entry.isPrivate}
                    canReorder={canReorder && !entry.pending}
                    pending={entry.pending}
                    hasChannels={entry.hasChannels}
                    className="mb-1 pt-2"
                  />
                ) : entry.kind === "empty-category" ? (
                  <div className="pb-1">
                    {renderEmptyCategoryInterior(entry.categoryId, entry.canCreate)}
                  </div>
                ) : entry.kind === "pending-channel" ? (
                  <div className="pb-1">
                    <PendingChannelRow ch={entry.channel} />
                  </div>
                ) : entry.kind === "channel" ? (() => {
                  const ch = entry.channel
                  const canManageChannel = entry.categoryId === noneCatId
                    ? isAdmin
                    : isAdmin || (entry.isPrivate && ch.creatorId === currentUserId)
                  const resolvedMuted = resolveEffectiveMute({ id: ch.id, fallbackMuted: ch.muted, channelDefaultLevel: ch.defaultNotificationLevel, mutedChannels, userServerNotifLevel, serverDefaultNotificationLevel, serverMuted })
                  return (
                    <div className="pb-1">
                      <SortableChannel
                        ch={ch}
                        categoryId={entry.categoryId}
                        muted={resolvedMuted}
                        href={serverId ? channelHref(serverId, ch.id) : undefined}
                        active={ch.id === activeChannel && !hasActiveSidebarThread}
                        canReorder={canReorder}
                        onClick={setActiveChannel}
                        onEdit={canManageChannel ? handleEditChannel : undefined}
                        onRequestDelete={canManageChannel ? handleRequestDeleteChannel : undefined}
                        onManageMembers={(entry.isPrivate && canManageChannel) ? handleManageChannelMembers : undefined}
                      />
                    </div>
                  )
                })() : entry.kind === "forum-threads" ? (
                  renderForumThreads(entry.parentId, entry.threads, entry.parentMuted, entry.parentDefaultLevel)
                ) : (
                  <div className="pb-3">
                    <ChannelDropContainer id={entry.categoryId} before={entry.before} lastRowId={entry.lastRowId} />
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ) : (
        <>
          {/* uncategorized channels (empty-name category) render bare at the top — no header */}
          {noneCatId && (
            <div className={order[noneCatId].length > 0 ? "mb-4" : ""}>
              <div className="space-y-1">
                {order[noneCatId].map((ch) => {
                  if (ch.pending) return <PendingChannelRow key={ch.id} ch={ch} />
                  const resolvedMuted = resolveEffectiveMute({ id: ch.id, fallbackMuted: ch.muted, channelDefaultLevel: ch.defaultNotificationLevel, mutedChannels, userServerNotifLevel, serverDefaultNotificationLevel, serverMuted })
                  const threads = forumThreadsByParent[ch.id]
                  return (
                    <Fragment key={ch.id}>
                      <SortableChannel
                        ch={ch}
                        categoryId={noneCatId}
                        muted={resolvedMuted}
                        href={serverId ? channelHref(serverId, ch.id) : undefined}
                        active={ch.id === activeChannel && !hasActiveSidebarThread}
                        canReorder={canReorder}
                        onClick={setActiveChannel}
                        onEdit={isAdmin ? handleEditChannel : undefined}
                        onRequestDelete={isAdmin ? handleRequestDeleteChannel : undefined}
                      />
                      {threads && threads.length > 0 ? renderForumThreads(ch.id, threads, ch.muted, ch.defaultNotificationLevel) : null}
                    </Fragment>
                  )
                })}
              </div>
              <ChannelDropContainer id={noneCatId} before={order[noneCatId].length === 0} lastRowId={order[noneCatId].filter((channel) => !channel.pending).at(-1)?.id} />
            </div>
          )}

          {namedCategoryIds.map((id) => {
            const channels = order[id] ?? []
            const canCreate = !catPending[id] && canCreateInCategory(id)
            return (
            <SortableCategory
              key={id}
              id={id}
              name={catNames[id] ?? id}
              open={channels.length === 0 || !collapsed.has(id)}
              onToggle={toggleCat}
              onAddChannel={canCreate ? requestCreateChannel : undefined}
              onSettings={!catPending[id] && isAdmin ? handleCategorySettings : undefined}
              onRequestDelete={!catPending[id] && isAdmin ? handleRequestDeleteCategory : undefined}
              isPrivate={catPrivate[id]}
              canReorder={canReorder && !catPending[id]}
              pending={catPending[id]}
              hasChannels={channels.length > 0}
            >
              <div className="mt-1">
                {channels.length === 0 ? (
                  renderEmptyCategoryInterior(id, canCreate)
                ) : (
                <div className="space-y-1">
                {channels.map((ch) => {
                  if (ch.pending) return <PendingChannelRow key={ch.id} ch={ch} />
                  // Manage/edit rights:
                  //   - admins everywhere
                  //   - private category: the channel creator too
                  // Public-category channels are admin-managed only.
                  const canManageChannel = isAdmin || (!!catPrivate[id] && ch.creatorId === currentUserId)
                  const resolvedMuted = resolveEffectiveMute({ id: ch.id, fallbackMuted: ch.muted, channelDefaultLevel: ch.defaultNotificationLevel, mutedChannels, userServerNotifLevel, serverDefaultNotificationLevel, serverMuted })
                  const threads = forumThreadsByParent[ch.id]
                  return (
                    <Fragment key={ch.id}>
                      <SortableChannel
                        ch={ch}
                        categoryId={id}
                        muted={resolvedMuted}
                        href={serverId ? channelHref(serverId, ch.id) : undefined}
                        active={ch.id === activeChannel && !hasActiveSidebarThread}
                        canReorder={canReorder}
                        onClick={setActiveChannel}
                        onEdit={canManageChannel ? handleEditChannel : undefined}
                        onRequestDelete={canManageChannel ? handleRequestDeleteChannel : undefined}
                        onManageMembers={(catPrivate[id] && canManageChannel) ? handleManageChannelMembers : undefined}
                      />
                      {threads && threads.length > 0 ? renderForumThreads(ch.id, threads, ch.muted, ch.defaultNotificationLevel) : null}
                    </Fragment>
                  )
                })}
                </div>
                )}
                <ChannelDropContainer id={id} lastRowId={channels.filter((channel) => !channel.pending).at(-1)?.id} />
              </div>
            </SortableCategory>
            )
          })}
        </>
      )}
    </ChannelDndScope>
  )

  return (
    <aside data-alook="channel-sidebar" className="@container/sidebar-list flex min-h-0 min-w-0 flex-1 flex-col alook-rounded-inherit">
      {!noHeader && (
        <header className="relative flex h-12 items-center gap-1 border-b border-border/40 px-2">
          <OfficialServerBadge
            badge={badge}
            official={official}
            className="absolute left-1 top-0.5 z-1"
          />
          <DropdownMenu disabled={!hasHeaderMenu} actionsRef={headerMenuActionsRef}>
            <DropdownMenuTrigger
              disabled={!hasHeaderMenu}
              onPointerEnter={onOpenSettings || onOpenNotifications ? preloadServerSettings : undefined}
              onFocus={onOpenSettings || onOpenNotifications ? preloadServerSettings : undefined}
              onTouchStart={onOpenSettings || onOpenNotifications ? preloadServerSettings : undefined}
              className="flex h-11 min-w-0 max-w-full items-center gap-2 rounded-md px-2 enabled:hover:bg-accent disabled:cursor-not-allowed focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:h-auto sm:py-1"
            >
              <span data-slot="community-sidebar-server-name" className="min-w-0 truncate py-0.5 -my-0.5 pr-1 font-brand text-[1.75rem] leading-tight font-bold">{serverName || "\u00a0"}</span>
              <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
            </DropdownMenuTrigger>
            {hasHeaderMenu && (
              <DropdownMenuContent align="start" className="w-52">
                {onOpenSettings && isAdmin && (
                  <>
                    <DropdownMenuItem
                      onPointerEnter={preloadServerSettings}
                      onFocus={preloadServerSettings}
                      onTouchStart={preloadServerSettings}
                      onClick={() => onOpenSettings("overview")}
                      data-testid={tid.serverSettingsOpen}
                    >
                      <Settings className="size-4" /> {community_channels_overview()}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onPointerEnter={preloadServerSettings}
                      onFocus={preloadServerSettings}
                      onTouchStart={preloadServerSettings}
                      onClick={() => onOpenSettings("trust")}
                    >
                      <Shield className="size-4" /> {community_channels_trust()}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onPointerEnter={preloadServerSettings}
                      onFocus={preloadServerSettings}
                      onTouchStart={preloadServerSettings}
                      onClick={() => onOpenSettings("members")}
                    >
                      <Users className="size-4" /> {home_demo_members_title()}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onPointerEnter={preloadServerSettings}
                      onFocus={preloadServerSettings}
                      onTouchStart={preloadServerSettings}
                      onClick={() => onOpenSettings("invites")}
                    >
                      <Link2 className="size-4" /> {community_channels_invites()}
                    </DropdownMenuItem>
                  </>
                )}
                {(onOpenNotifications || onOpenSettings) && (
                  <>
                    {onOpenSettings && isAdmin && <DropdownMenuSeparator />}
                    {onOpenNotifications ? (
                      <DropdownMenuItem onPointerEnter={preloadServerSettings} onFocus={preloadServerSettings} onTouchStart={preloadServerSettings} onClick={onOpenNotifications} data-testid={tid.serverNotificationsOpen}>
                        <Bell className="size-4" /> {community_shell_rail_notification_settings()}
                      </DropdownMenuItem>
                    ) : onOpenSettings && !isAdmin ? (
                      <DropdownMenuItem onPointerEnter={preloadServerSettings} onFocus={preloadServerSettings} onTouchStart={preloadServerSettings} onClick={() => onOpenSettings("notifications")} data-testid={tid.serverSettingsOpen}>
                        <Settings className="size-4" /> {community_shell_rail_server_settings()}
                      </DropdownMenuItem>
                    ) : null}
                    {onOpenSettings && (
                      <DropdownMenuItem onPointerEnter={preloadServerSettings} onFocus={preloadServerSettings} onTouchStart={preloadServerSettings} onClick={() => onOpenSettings("bot-privacy")}>
                        <Bot className="size-4" /> {community_channels_bot_privacy()}
                      </DropdownMenuItem>
                    )}
                  </>
                )}
                {isAdmin && (
                  <>
                    {(onOpenNotifications || onOpenSettings) && <DropdownMenuSeparator />}
                    <DropdownMenuItem onClick={() => requestCreateChannel(noneCatId)}>
                      <Plus className="size-4" /> {community_channels_create_channel()}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => setDialog({ kind: "create-category" })}>
                      <Plus className="size-4" /> {community_channels_create_category()}
                    </DropdownMenuItem>
                  </>
                )}
                {onLeaveServer && (
                  <>
                    {(onOpenNotifications || onOpenSettings || isAdmin) && <DropdownMenuSeparator />}
                    <DropdownMenuItem
                      onClick={() => setDialog({ kind: "leave-server" })}
                      data-testid={tid.serverLeave}
                      className="text-destructive data-highlighted:bg-destructive/10 data-highlighted:text-destructive"
                    >
                      <LogOut className="size-4" /> {community_shell_rail_leave_server()}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            )}
          </DropdownMenu>
          {serverId && canInvite && (
            <div className="ml-auto shrink-0">
              <IconButton variant="ghost" size="icon"
                onPointerEnter={preloadChannelSidebarDialogs}
                onFocus={preloadChannelSidebarDialogs}
                onClick={() => onInvitePopoverOpenChange?.(true)}
                disabled={!onInvitePopoverOpenChange}
                className="grid size-11 shrink-0 place-items-center rounded-md text-muted-foreground sm:size-7 enabled:hover:bg-accent enabled:hover:text-foreground disabled:cursor-not-allowed focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                tooltip={home_demo_invite_server_aria()}
              >
                <UserPlus className="size-4" />
              </IconButton>
              {onInvitePopoverOpenChange && createElement(inviteDialogLazy.Component, {
                loadControl: overlayLoad(() => onInvitePopoverOpenChange(false), inviteOpen),
                open: !!invitePopoverOpen,
                onOpenChange: onInvitePopoverOpenChange,
                serverId,
                serverName,
              })}
            </div>
          )}
        </header>
      )}
      <ForumPostCountsStatus />
      <ScrollAreaRoot className="flex min-h-0 flex-1 flex-col">
        <div
          data-slot="channel-sidebar-fade-layer"
          className="flex min-h-0 min-w-0 flex-1 flex-col alook-rounded-inherit"
        >
          <ContextMenu disabled={!isAdmin} actionsRef={menuActionsRef}>
            <ContextMenuTrigger
              onTouchStart={(event) => { if (isAdmin) event.preventBaseUIHandler() }}
              render={(
                <ScrollAreaViewport
                  ref={scrollRef}
                  data-testid={tid.channelSidebarScroll}
                  className="min-h-0 flex-1 overflow-x-clip overflow-y-auto overscroll-contain px-2 py-4"
                />
              )}
            >
              <ScrollAreaContent className="flex min-h-full flex-col">{channelTree}</ScrollAreaContent>
            </ContextMenuTrigger>
            {isAdmin && (
              <ContextMenuContent className="w-48">
                <ContextMenuItem onClick={() => requestCreateChannel(noneCatId)}>
                  {community_channels_create_channel()}
                </ContextMenuItem>
                <ContextMenuItem onClick={() => setDialog({ kind: "create-category" })}>
                  {community_channels_create_category()}
                </ContextMenuItem>
              </ContextMenuContent>
            )}
          </ContextMenu>
        </div>
        <ScrollBar orientation="vertical" />
      </ScrollAreaRoot>

      {dialog?.kind === "create-channel" && createElement(createChannelDialogLazy.Component, {
        loadControl: overlayLoad(closeDialog),
        category: catNames[dialog.categoryId] ?? "",
        serverDefaultNotificationLevel,
        canEditPostingPolicy: isAdmin,
        onClose: closeDialog,
        onCreate: (ch) => { void createChannel(dialog.categoryId, ch) },
      })}
      {dialog?.kind === "edit-channel" && createElement(createChannelDialogLazy.Component, {
        loadControl: overlayLoad(closeDialog),
        category: catNames[dialog.categoryId] ?? "",
        serverDefaultNotificationLevel,
        initial: { name: dialog.name, type: dialog.type, postingPolicy: dialog.postingPolicy, botDefaultPermission: dialog.botDefaultPermission, defaultNotificationLevel: dialog.defaultNotificationLevel },
        canEditPostingPolicy: isAdmin,
        onClose: closeDialog,
        onCreate: (ch) => {
          const { name } = ch
          const opts = pickChannelPolicyOpts(ch)
          onRenameChannel?.(dialog.id, name, opts)
        },
      })}
      {dialog?.kind === "create-category" && createElement(createCategoryDialogLazy.Component, {
        loadControl: overlayLoad(closeDialog),
        onClose: closeDialog,
        onCreate: (name, opts) => { void onCreateCategory?.(name, opts) },
        canTogglePrivate: isAdmin,
      })}
      {dialog?.kind === "category-settings" && createElement(categorySettingsDialogLazy.Component, {
        loadControl: overlayLoad(closeDialog),
        name: catNames[dialog.categoryId] ?? "",
        isPrivate: !!catPrivate[dialog.categoryId],
        onClose: closeDialog,
        onSave: (nextName) => {
          onUpdateCategory?.(dialog.categoryId, { name: nextName })
        },
      })}
      {dialog?.kind === "manage-members" && serverId && createElement(channelAddMembersDialogLazy.Component, {
        loadControl: overlayLoad(closeDialog),
        serverId,
        channelId: dialog.channelId,
        channelName: dialog.channelName,
        onInviteToServer: canInvite && onInvitePopoverOpenChange
          ? () => {
              closeDialog()
              onInvitePopoverOpenChange(true)
            }
          : undefined,
        onClose: closeDialog,
      })}
      {dialog?.kind === "delete-channel" && (
        <ConfirmDialog
          open
          onOpenChange={(open) => { if (!open) setDialog(null) }}
          title={community_channels_delete_channel_title({ name: dialog.channelName })}
          description={community_channels_delete_channel_desc()}
          confirmLabel={community_channels_delete_channel()}
          onConfirm={() => {
            const targetId = dialog.channelId
            setDialog(null)
            onDeleteChannel?.(targetId)
          }}
        />
      )}
      {dialog?.kind === "delete-category" && (
        <ConfirmDialog
          open
          onOpenChange={(open) => { if (!open) setDialog(null) }}
          title={community_bots_local_triggers_delete_title({ name: dialog.categoryName })}
          description={community_channels_delete_category_desc()}
          confirmLabel={community_channels_delete_category()}
          onConfirm={() => {
            const targetId = dialog.categoryId
            setDialog(null)
            onDeleteCategory?.(targetId)
          }}
        />
      )}
      {dialog?.kind === "leave-server" && (
        <ConfirmDialog
          open
          onOpenChange={(open) => { if (!open) setDialog(null) }}
          title={community_channels_leave_target_title({ name: serverName })}
          description={community_shell_rail_leave_server_desc()}
          confirmLabel={community_shell_rail_leave_server()}
          confirmVariant="destructive"
          onConfirm={() => {
            setDialog(null)
            onLeaveServer?.()
          }}
        />
      )}
    </aside>
  )
}

export const ChannelSidebar = memo(function ChannelSidebar(props: ComponentProps<typeof ChannelSidebarContent>) {
  return <CommunityDndProvider><ChannelSidebarContent {...props} /></CommunityDndProvider>
})

export function ChannelSidebarSkeleton({
  noHeader,
  showInviteAction = false,
  targetServerId,
}: {
  noHeader?: boolean
  showInviteAction?: boolean
  targetServerId?: string
}) {
  const skeletonGroupRef = useSkeletonGroupRef<HTMLElement>()
  return (
    <aside
      ref={skeletonGroupRef}
      data-skeleton-group=""
      data-testid={targetServerId ? tid.channelSidebarPending(targetServerId) : undefined}
      data-pending-server-id={targetServerId}
      aria-label={targetServerId ? community_channels_loading_server_channels() : undefined}
      aria-busy={targetServerId ? true : undefined}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {!noHeader && (
        <header className="flex h-12 items-center gap-1 border-b border-border/40 px-2">
          <Skeleton className="ml-2 h-7 w-32 rounded" />
          {showInviteAction && <Skeleton className="ml-auto size-7 shrink-0 rounded-md" />}
        </header>
      )}
      <ScrollArea className="flex min-h-0 flex-1 flex-col" viewportClassName="min-h-0 flex-1 scroll-fade-y scroll-fade-4 px-2 py-4">
        <div className="mb-4 space-y-1">
          <Skeleton className="h-7 w-full rounded-md" />
          <Skeleton className="h-7 w-11/12 rounded-md" />
        </div>
        {[40, 32].map((w, i) => (
          <div key={i} className="mb-4">
            <div className="mb-2 flex items-center gap-1 px-1">
              <Skeleton className="h-3 rounded" style={{ width: w }} />
            </div>
            <div className="space-y-1">
              <Skeleton className="h-7 w-full rounded-md" />
              <Skeleton className="h-7 w-10/12 rounded-md" />
              <Skeleton className="h-7 w-11/12 rounded-md" />
              <Skeleton className="h-7 w-9/12 rounded-md" />
            </div>
          </div>
        ))}
      </ScrollArea>
    </aside>
  )
}
