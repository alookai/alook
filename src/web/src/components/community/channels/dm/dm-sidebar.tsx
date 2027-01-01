"use client"

import * as m from "#paraglide/messages"
import { agents_preview_my_bots } from "#paraglide/messages/agents_preview_my_bots"
import { common_label_pinned } from "#paraglide/messages/common_label_pinned"
import { community_bots_privacy_heading } from "#paraglide/messages/community_bots_privacy_heading"
import {
  community_channels_dm_collapse_chats,
} from "#paraglide/messages/community_channels_dm_collapse_chats"
import { community_channels_dm_contacts } from "#paraglide/messages/community_channels_dm_contacts"
import { community_channels_dm_empty_desc } from "#paraglide/messages/community_channels_dm_empty_desc"
import { community_channels_dm_empty_label } from "#paraglide/messages/community_channels_dm_empty_label"
import {
  community_channels_dm_expand_chats,
} from "#paraglide/messages/community_channels_dm_expand_chats"
import {
  community_channels_dm_friends_requests_aria,
} from "#paraglide/messages/community_channels_dm_friends_requests_aria"
import { community_channels_dm_load_error } from "#paraglide/messages/community_channels_dm_load_error"
import { community_channels_dm_new_bot } from "#paraglide/messages/community_channels_dm_new_bot"
import { community_channels_dm_new_chat } from "#paraglide/messages/community_channels_dm_new_chat"
import { community_channels_dm_new_contact } from "#paraglide/messages/community_channels_dm_new_contact"
import { community_channels_dm_new_friend } from "#paraglide/messages/community_channels_dm_new_friend"
import { community_channels_dm_new_group } from "#paraglide/messages/community_channels_dm_new_group"
import { community_channels_dm_pin_to_top } from "#paraglide/messages/community_channels_dm_pin_to_top"
import { community_channels_dm_setup_bot } from "#paraglide/messages/community_channels_dm_setup_bot"
import {
  community_channels_dm_unpin_from_top,
} from "#paraglide/messages/community_channels_dm_unpin_from_top"
import { community_schedule_heading } from "#paraglide/messages/community_schedule_heading"
import {
  community_social_friends_add_heading,
} from "#paraglide/messages/community_social_friends_add_heading"
import { community_social_friends_tab } from "#paraglide/messages/community_social_friends_tab"
import { home_preview_machines_heading } from "#paraglide/messages/home_preview_machines_heading"
import { EmptyState } from "../../empty-state"
import { CommunityNavigationLink } from "../../shell/community-navigation-link"
import { dmHref } from "@/lib/community/navigation/community-route"
import { memo, useCallback, useContext, useMemo, useRef, useState } from "react"
import { QueryClientContext } from "@tanstack/react-query"
import { useVirtualizer } from "@tanstack/react-virtual"
import type { BotCloneSummary } from "@alook/shared"
import { startThreadOpenTimer } from "@/lib/community/navigation/channel-switch-telemetry"
import { toastApiError } from "@/lib/api/client"
import { isAbortError } from "@/lib/errors"
import { useDeleteChannel } from "@/hooks/community/mutations/channels"
import { useCreateThread } from "@/hooks/community/mutations/messages"
import { prefetchDmSidechatThreads, useChannelThreadsSync } from "@/hooks/community/use-channel-panels"
import { consumeVoluntaryGroupDmExit, markVoluntaryGroupDmExit } from "@/hooks/community/use-group-dm-mutations"
import { useBreakpoint } from "@/hooks/use-mobile"
import { useLatestRef } from "@/hooks/use-latest-ref"
import {
  trackEmptyStateCtaClick,
  useTrackEmptyStateShown,
} from "@/hooks/community/use-empty-state-telemetry"
import {
  exitDeletedBotChatTarget,
  normalizeSidechatTopic,
  resolveBotClonePurpose,
} from "@/lib/community/channels/dm-cache"
import { readCommunityApplicationPathname } from "@/lib/community/navigation/application-location"
import {
  useDmAttentionScopes,
  useDmChildThreadRows,
  useRouteChannelProjection,
} from "@/lib/community-db/projections"
import type { ChannelRow } from "@/lib/community-db/schema"
import { PinOff, type LucideIcon } from "lucide-react";
import { Users, UserPlus, Ban, Monitor, Bot, Shield, CalendarDays, MessagesSquare, Pin, Plus, ChevronRight } from "@/components/icons/lucide";
import { OpenInNewTabMenuItem, useDesktopSlotId, useOptionalDesktopTabActions } from "@/contexts/community/desktop-tabs"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { useSkeletonRevealMotion } from "@/hooks/use-surface-continuity-motion"
import { ConversationResolutionErrorFrame } from "../conversation-resolution-error-frame"
import { Avatar } from "../../community-avatar"
import { GroupDmAvatar } from "../../group-dm-avatar"
import { ChannelRowFollowingBots } from "../channel-following-bots"
import { BotWorkingBadgeView } from "../../social/bot-working-badge"
import {
  DmSidebarBotTasksFolder,
  type BotSidechatRowItem,
} from "./dm-sidebar-bot-tasks"
import { BotTaskSpinner } from "./bot-task-spinner"
import { useBotWorkingBadgeState, useCachedOwnedBotModelMeta } from "@/hooks/community/use-bot-clones"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { IconButton } from "@/components/ui/icon-button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { DmRowsSkeleton } from "./dm-sidebar-skeleton"
import styles from "./dm-sidebar.module.css"
import { tid } from "@/lib/community/testids"
import type { DM } from "@/lib/community/models/people"
import { selectUnreadPresentation } from "@/lib/community/navigation/unread-presentation"
import { compactRequestCount } from "@/lib/community/social/friend-requests"
import {
  COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
  measureCommunityVirtualizerElement,
  observeCommunityVirtualizerRectFromResizeObserver,
  useVirtualizerOrderMeasure,
} from "@/hooks/community/virtualizer-react-options"

const DM_ROW_ESTIMATE = 48

function DmBotSidechatFolderWithActions({
  dmChannelId,
  botId,
  tasks,
  expanded,
  fallbackModelProvider,
  fallbackModelLabel,
  activeSidechatId,
  onOpenSidechat,
  onPickDm,
  onDeleteDialogOpenChange,
}: {
  dmChannelId: string
  botId: string
  tasks: readonly BotSidechatRowItem[]
  expanded: boolean
  fallbackModelProvider: string | null
  fallbackModelLabel: string | null
  activeSidechatId: string | null
  onOpenSidechat: (id: string) => void
  onPickDm: (id: string) => void
  onDeleteDialogOpenChange: (open: boolean) => void
}) {
  const { isFetching } = useChannelThreadsSync(dmChannelId, expanded)
  const deleteChannel = useDeleteChannel()
  const routeFrame = useContext(CommunityRouteContext)
  const detectedBreakpoint = useBreakpoint()
  const breakpoint = routeFrame?.breakpoint ?? detectedBreakpoint
  const desktopSlot = useDesktopSlotId()
  const focusedDesktop = desktopSlot !== null && breakpoint === "desktop"
  const tabActions = useOptionalDesktopTabActions()
  const activeSidechatIdRef = useLatestRef(activeSidechatId)
  const tabActionsRef = useLatestRef(tabActions)
  const handleDeleteSidechat = useCallback(async (taskId: string) => {
    const wasActive = activeSidechatIdRef.current === taskId
    const startingPath = readCommunityApplicationPathname()
    const startingSlot = desktopSlot
    if (wasActive) markVoluntaryGroupDmExit(taskId)
    try {
      await deleteChannel.mutateAsync({ serverId: null, channelId: taskId, parentChannelId: dmChannelId })
    } catch (error) {
      if (wasActive) consumeVoluntaryGroupDmExit(taskId)
      if (!isAbortError(error)) toastApiError(error, m.community_channels_dm_delete_chat_failed())
      throw error
    }
    if (!wasActive) return
    exitDeletedBotChatTarget({
      channelId: taskId,
      focusedDesktop,
      startingPath,
      startingSlot,
      tabActions: tabActionsRef.current,
      liveActiveDmId: activeSidechatIdRef.current,
      onFallbackNavigate: () => onPickDm(dmChannelId),
    })
  }, [activeSidechatIdRef, deleteChannel, desktopSlot, dmChannelId, focusedDesktop, onPickDm, tabActionsRef])
  return (
    <DmSidebarBotTasksFolder
      botId={botId}
      tasks={tasks}
      expanded={expanded}
      loading={isFetching}
      fallbackModelProvider={fallbackModelProvider}
      fallbackModelLabel={fallbackModelLabel}
      activeSidechatId={activeSidechatId}
      onOpenSidechat={onOpenSidechat}
      onDeleteSidechat={handleDeleteSidechat}
      onDeleteDialogOpenChange={onDeleteDialogOpenChange}
    />
  )
}

function NewBotChatMenuItem({ dmId, botId, onOpenSidechat }: {
  dmId: string; botId: string; onOpenSidechat: (id: string) => void
}) {
  const createThread = useCreateThread()
  return (
    <ContextMenuItem
      data-testid={tid.dmBotSidechatNew(botId)}
      disabled={createThread.isPending}
      onClick={() => {
        if (createThread.isPending) return
        void createThread.mutateAsync({
          serverId: null,
          channelId: dmId,
          name: community_channels_dm_new_chat(),
        })
          .then((created) => onOpenSidechat(created.id))
          .catch((error) => {
            if (!isAbortError(error)) toastApiError(error, m.community_channels_dm_create_chat_failed())
          })
      }}
    >
      {createThread.isPending ? <BotTaskSpinner /> : <Plus className="size-4" />}
      <span>{community_channels_dm_new_chat()}</span>
    </ContextMenuItem>
  )
}

function mergeDmSidechatTasks(
  liveTasks: readonly BotCloneSummary[], childThreads: readonly ChannelRow[] | undefined, unreadChildIds?: ReadonlySet<string>,
): BotSidechatRowItem[] {
  const persisted = new Map((childThreads ?? []).map((r) => [r.id, r] as const))
  const live = liveTasks.map((task): BotSidechatRowItem => {
    const thread = persisted.get(task.id)
    persisted.delete(task.id)
    const purpose = resolveBotClonePurpose(task, thread?.name)
    return { ...task, purpose, unread: Boolean(unreadChildIds?.has(task.id)) }
  })
  const byRecent = (a: ChannelRow, b: ChannelRow) =>
    (b.lastMessageAt ?? b.createdAt).localeCompare(a.lastMessageAt ?? a.createdAt) || b.id.localeCompare(a.id)
  return [...live, ...[...persisted.values()].sort(byRecent).map((t): BotSidechatRowItem => ({
    id: t.id,
    purpose: normalizeSidechatTopic(t.name) || community_channels_dm_new_chat(),
    status: "idle",
    createdAt: t.lastMessageAt ?? t.createdAt, historical: true, unread: Boolean(unreadChildIds?.has(t.id)),
  }))]
}

const DmSidebarRow = memo(function DmSidebarRow({
  dm, active, activeDm, activeRouteParentChannelId, childThreads, unreadChildIds, isBlocked,
  showInsetDivider, hideInsetDivider,
  onPickDm, onOpenSidechat, onTogglePinDm,
}: {
  dm: DM; active: boolean; activeDm: string | null; activeRouteParentChannelId: string | null
  childThreads?: readonly ChannelRow[]; unreadChildIds?: ReadonlySet<string>; isBlocked: boolean
  showInsetDivider?: boolean; hideInsetDivider?: boolean
  onPickDm: (id: string) => void; onOpenSidechat: (id: string) => void; onTogglePinDm?: (dm: DM) => void
}) {
  const queryClient = useContext(QueryClientContext)
  const isGroup = dm.kind === "group_dm"
  const isPinned = Boolean(dm.pinnedAt)
  const [menuActivated, setMenuActivated] = useState(false)
  const activateMenu = useCallback(() => { if (!menuActivated) setMenuActivated(true) }, [menuActivated])
  const handleActivate = useCallback(() => onPickDm(dm.id), [dm.id, onPickDm])
  const handleTogglePin = useCallback(() => onTogglePinDm?.(dm), [dm, onTogglePinDm])
  const previewText = dm.preview || ""
  const botPeerUserId = !isGroup && !isBlocked && dm.peerKind === "bot" ? dm.userId : null
  const botBadgeState = useBotWorkingBadgeState(botPeerUserId)
  const showBotWorkingBadge = Boolean(botPeerUserId) && botBadgeState.isWorking
  const isOwnedBot = Boolean(botPeerUserId) && botBadgeState.ownedByViewer
  const activeIsChildOfThisDm = Boolean(
    isOwnedBot && activeDm && activeDm !== dm.id
    && (activeRouteParentChannelId === dm.id || botBadgeState.tasks.some((task) => task.id === activeDm)),
  )
  const canExpandTasks = isOwnedBot && (
    botBadgeState.tasks.length > 0 || Boolean(childThreads?.length) || Boolean(unreadChildIds?.size)
    || activeIsChildOfThisDm || Boolean(dm.hasSidechats)
  )
  const [tasksExpanded, setTasksExpanded] = useState(false)
  const [collapsedForActiveId, setCollapsedForActiveId] = useState<string | null>(null)
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  if (!canExpandTasks && !deleteDialogOpen && tasksExpanded) setTasksExpanded(false)
  const isTasksExpanded = canExpandTasks && (tasksExpanded || (activeIsChildOfThisDm && collapsedForActiveId !== activeDm))
  const canPrefetchSidechats = Boolean(
    queryClient
    && canExpandTasks
    && !isTasksExpanded
    && (dm.hasSidechats || botBadgeState.tasks.length > 0 || Boolean(unreadChildIds?.size)),
  )
  const warmSidechats = useCallback(() => {
    if (canPrefetchSidechats) prefetchDmSidechatThreads(queryClient!, dm.id)
  }, [canPrefetchSidechats, dm.id, queryClient])
  const collapsedChildUnread = isOwnedBot && !isTasksExpanded
    && Boolean(unreadChildIds && [...unreadChildIds].some((id) => id !== activeDm))
  const unread = selectUnreadPresentation({
    accountUnread: dm.unread === true || collapsedChildUnread,
    active: active && !collapsedChildUnread,
    suppressed: !isGroup && isBlocked,
  })

  const rowHeader = (
    <div
      className={cn(styles.row, "group/dm-row relative flex w-full items-center")}
      onPointerEnter={canPrefetchSidechats ? warmSidechats : undefined}
      onFocus={canPrefetchSidechats ? warmSidechats : undefined}
      onTouchStart={canPrefetchSidechats ? warmSidechats : undefined}
    >
      <CommunityNavigationLink
        data-testid={tid.dmRow(dm.id)}
        data-pinned={isPinned ? "true" : undefined}
        href={dmHref(dm.id)}
        active={active}
        onActivate={handleActivate}
        className={cn(
          "flex w-full items-center rounded-md px-2 py-2 transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
          active
            ? "bg-sidebar-accent text-foreground"
            : "text-muted-foreground hover:bg-sidebar-accent/60 group-hover/dm-row:bg-sidebar-accent/60 hover:text-foreground group-hover/dm-row:text-foreground",
        )}
      >
        {isGroup ? (
          <GroupDmAvatar members={dm.memberPreviews ?? []} size={32} />
        ) : (
          <Avatar label={dm.avatar} seed={dm.userId} size={32} presence={isBlocked ? undefined : dm.status} ringColor="var(--sidebar)" />
        )}
        <div className="ml-3 min-w-0 flex-1 text-left">
          <div className="flex items-center">
            <span className="min-w-0 truncate -my-0.5 py-0.5 text-sm leading-tight text-foreground">{dm.name}</span>
          </div>
          {showBotWorkingBadge && dm.userId ? (
            <div data-slot="dm-sidebar-subtitle" className={cn(styles.subtitle, "flex items-center leading-3.75")}>
              <BotWorkingBadgeView
                botId={dm.userId}
                authorName={dm.name}
                isWorking={botBadgeState.isWorking}
                statusEmoji={botBadgeState.statusEmoji}
                statusLabel={botBadgeState.statusLabel}
                tasks={botBadgeState.tasks}
                ownedByViewer={botBadgeState.ownedByViewer}
                interactive={false}
                compact={true}
                className="max-w-full"
              />
            </div>
          ) : previewText ? (
            <div data-slot="dm-sidebar-subtitle" className={cn(styles.subtitle, "-my-0.5 truncate py-0.5 leading-3.75 text-muted-foreground/70")}>{previewText}</div>
          ) : null}
        </div>
        <span data-slot="dm-sidebar-trailing" className={styles.trailing}>
          <ChannelRowFollowingBots
            channelId={dm.id}
            active={active}
            showAvatars={isGroup}
            className="gap-0.5"
            indicatorClassName={styles.workingSlot}
          />
          {!isGroup && isBlocked && (
            <span data-slot="dm-sidebar-blocked-indicator" className={styles.slot}>
              <Ban className="size-4 text-destructive" />
            </span>
          )}
          {unread.showDot && (
            <span data-slot="dm-sidebar-unread-indicator" className={styles.unreadSlot}>
              <span className="size-2 shrink-0 rounded-full bg-primary" />
            </span>
          )}
          {isPinned && (
            <span data-slot="dm-sidebar-pinned-indicator" className={styles.slot}>
              <Pin
                data-testid={tid.dmPinnedBadge(dm.id)}
                aria-label={common_label_pinned()}
                className="size-3.5 shrink-0 text-primary"
              />
            </span>
          )}
          {canExpandTasks && dm.userId && (
            <span
              aria-hidden="true"
              data-slot="dm-sidebar-tasks-toggle-spacer"
              className={styles.chevronSpacer}
            />
          )}
        </span>
      </CommunityNavigationLink>
      {canExpandTasks && dm.userId && (
        <span className="pointer-events-none absolute inset-y-0 right-2 z-10 flex items-center sm:right-1.5">
          <IconButton
            type="button" variant="ghost" size="icon-sm"
            data-slot="dm-bot-tasks-toggle" data-testid={tid.dmBotTasksToggle(dm.userId)}
            tooltip={
              isTasksExpanded
                ? community_channels_dm_collapse_chats()
                : community_channels_dm_expand_chats()
            }
            aria-expanded={isTasksExpanded}
            aria-controls={isTasksExpanded ? tid.dmBotTasksFolder(dm.userId) : undefined}
            className={cn(
              styles.chevronButton,
              "pointer-events-auto rounded-md px-0 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
            )}
            onClick={(event) => {
              event.stopPropagation()
              setTasksExpanded(!isTasksExpanded)
              setCollapsedForActiveId(isTasksExpanded && activeIsChildOfThisDm ? activeDm : null)
            }}
          >
            <ChevronRight
              className={cn("size-3.5 transition-transform duration-150 motion-reduce:transition-none", isTasksExpanded && "rotate-90")}
            />
          </IconButton>
        </span>
      )}
    </div>
  )

  const botModelMeta = useCachedOwnedBotModelMeta(isTasksExpanded ? dm.userId : null, botBadgeState.botRuntime)
  const sidechatTasks = useMemo(
    () => (isTasksExpanded ? mergeDmSidechatTasks(botBadgeState.tasks, childThreads, unreadChildIds) : []),
    [botBadgeState.tasks, childThreads, isTasksExpanded, unreadChildIds],
  )
  const activeSidechatId = activeDm && activeDm !== dm.id ? activeDm : null
  const tasksFolder = (isTasksExpanded || deleteDialogOpen) && dm.userId ? (
    queryClient ? (
      <DmBotSidechatFolderWithActions
        dmChannelId={dm.id}
        botId={dm.userId}
        tasks={sidechatTasks}
        expanded={isTasksExpanded}
        fallbackModelProvider={botModelMeta.modelProvider}
        fallbackModelLabel={botModelMeta.modelLabel}
        activeSidechatId={activeSidechatId}
        onOpenSidechat={onOpenSidechat}
        onPickDm={onPickDm}
        onDeleteDialogOpenChange={setDeleteDialogOpen}
      />
    ) : (
      <DmSidebarBotTasksFolder
        botId={dm.userId}
        tasks={sidechatTasks}
        expanded={isTasksExpanded}
        fallbackModelProvider={botModelMeta.modelProvider}
        fallbackModelLabel={botModelMeta.modelLabel}
        activeSidechatId={activeSidechatId}
        onOpenSidechat={onOpenSidechat}
      />
    )
  ) : null

  const hideDivider = hideInsetDivider || (active && !isTasksExpanded)
  const itemProps = {
    "data-slot": "dm-sidebar-item",
    "data-inset-divider": showInsetDivider ? "true" : undefined,
    "data-hide-divider": showInsetDivider && hideDivider ? "true" : undefined,
    className: cn(styles.item, "relative flex w-full flex-col"),
  }
  const openInTab = useOptionalDesktopTabActions()?.openInTab
  const canOpenInTab = Boolean(openInTab)
  const canCreateChat = Boolean(isOwnedBot && dm.userId && queryClient)
  if (!onTogglePinDm && !canOpenInTab && !canCreateChat) {
    return (
      <div {...itemProps}>
        {rowHeader}
        {tasksFolder}
      </div>
    )
  }

  return (
    <div {...itemProps}>
      <ContextMenu>
        <ContextMenuTrigger
          onPointerEnter={activateMenu}
          onFocusCapture={activateMenu}
          onContextMenuCapture={activateMenu}
          onPointerDownCapture={activateMenu}
          onTouchStartCapture={activateMenu}
          onKeyDownCapture={activateMenu}
          render={<div className="w-full" />}
        >
          {rowHeader}
        </ContextMenuTrigger>
        {menuActivated && (
          <ContextMenuContent className="w-44">
            {canCreateChat && dm.userId && (
              <NewBotChatMenuItem dmId={dm.id} botId={dm.userId} onOpenSidechat={onOpenSidechat} />
            )}
            <OpenInNewTabMenuItem href={dmHref(dm.id)} />
            {onTogglePinDm && (
              <ContextMenuItem onClick={handleTogglePin}>
                {isPinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
                <span>
                  {isPinned
                    ? community_channels_dm_unpin_from_top()
                    : community_channels_dm_pin_to_top()}
                </span>
              </ContextMenuItem>
            )}
          </ContextMenuContent>
        )}
      </ContextMenu>
      {tasksFolder}
    </div>
  )
})

export const DmSidebar = memo(function DmSidebar({
  dms, activeDm, blockedUserIds, loading, onPickDm, onTogglePinDm, onCreateGroupDm, onNewFriend, onNewBot, onShowFriends, onShowMachines, onShowBots, onShowPrivacy, onShowSchedule,
  friendsActive, machinesActive, botsActive, privacyActive, scheduleActive,
  friendRequestCount = 0,
  loadError,
}: {
  dms: DM[]
  activeDm: string | null
  blockedUserIds?: Set<string>
  loading?: boolean
  loadError?: { retrying: boolean; onRetry: () => void; error?: unknown }
  onPickDm: (id: string) => void
  onTogglePinDm?: (dm: DM) => void
  onCreateGroupDm?: () => void
  onNewFriend?: () => void
  onNewBot?: () => void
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
  const activeRouteChannel = useRouteChannelProjection(activeDm)
  const activeRouteParentChannelId = activeRouteChannel?.serverId === null && activeRouteChannel.type === "thread"
    ? (activeRouteChannel.parentChannelId ?? null) : null
  const dmChildThreads = useDmChildThreadRows(dms.length > 0)
  const dmAttentionScopes = useDmAttentionScopes(dms.length > 0)
  const { childThreadsByParent, unreadChildIdsByParent } = useMemo(() => {
    const threads = new Map<string, ChannelRow[]>(), unreads = new Map<string, Set<string>>()
    for (const row of dmChildThreads) {
      if (row.archived || !row.parentChannelId) continue
      const list = threads.get(row.parentChannelId) ?? []
      list.push(row); threads.set(row.parentChannelId, list)
    }
    for (const s of dmAttentionScopes) {
      if (!s.parentChannelId || !(s.ordinaryUnread || s.passiveUnread || s.attentionCount > 0)) continue
      const set = unreads.get(s.parentChannelId) ?? new Set<string>()
      set.add(s.channelId); unreads.set(s.parentChannelId, set)
    }
    return { childThreadsByParent: threads, unreadChildIdsByParent: unreads }
  }, [dmAttentionScopes, dmChildThreads])
  const handleOpenSidechat = useCallback((id: string) => {
    startThreadOpenTimer(id, { preserve: "create" })
    onPickDm(id)
  }, [onPickDm])
  useSkeletonRevealMotion({ ref: listContentRef, loading: Boolean(loading && dms.length === 0) })
  useTrackEmptyStateShown("dm_sidebar", "empty", !loadError && !loading && dms.length === 0)
  const isFriendsActive = friendsActive ?? (activeDm === null && !machinesActive && !botsActive && !privacyActive && !scheduleActive)
  const requestCount = compactRequestCount(friendRequestCount)
  const friendsLabel = community_social_friends_tab()
  const shortcuts: Array<{
    href: string; label: string; Icon: LucideIcon; active?: boolean; onActivate: () => void
    testId?: string; ariaLabel?: string; badge?: string | null
  }> = [
    {
      href: "/c/me/friends",
      label: friendsLabel,
      Icon: Users,
      active: isFriendsActive,
      onActivate: onShowFriends,
      ariaLabel: requestCount
        ? community_channels_dm_friends_requests_aria({ count: requestCount })
        : friendsLabel,
      badge: requestCount,
    },
    ...(onShowMachines ? [{
      href: "/c/me/machines",
      label: home_preview_machines_heading(),
      Icon: Monitor,
      active: machinesActive,
      onActivate: onShowMachines,
    }] : []),
    ...(onShowBots ? [{
      href: "/c/me/bots",
      label: agents_preview_my_bots(),
      Icon: Bot,
      active: botsActive,
      onActivate: onShowBots,
    }] : []),
    ...(onShowSchedule ? [{
      href: "/c/me/schedule",
      label: community_schedule_heading(),
      Icon: CalendarDays,
      active: scheduleActive,
      onActivate: onShowSchedule,
      testId: tid.scheduleShortcut,
    }] : []),
    ...(onShowPrivacy ? [{
      href: "/c/me/privacy",
      label: community_bots_privacy_heading(),
      Icon: Shield,
      active: privacyActive,
      onActivate: onShowPrivacy,
    }] : []),
  ]
  const activeShortcut = shortcuts.findIndex((shortcut) => shortcut.active)
  const dmOrderKey = useMemo(
    () => dms.map((d) => `${d.id}:${d.pinnedAt ? "1" : "0"}`).join(","),
    [dms],
  )
  const getItemKey = useCallback((index: number) => dms[index]?.id ?? index, [dms])
  // eslint-disable-next-line react-hooks/incompatible-library -- supported TanStack Virtual imperative adapter
  const virtualizer = useVirtualizer({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    enabled: dms.length > 0,
    count: dms.length,
    getScrollElement: () => viewportRef.current,
    getItemKey,
    estimateSize: () => DM_ROW_ESTIMATE,
    overscan: 10,
    initialRect: { width: 240, height: 600 },
    measureElement: measureCommunityVirtualizerElement,
    observeElementRect: observeCommunityVirtualizerRectFromResizeObserver,
  })
  useVirtualizerOrderMeasure(virtualizer, dmOrderKey)
  const virtualItems = virtualizer.getVirtualItems()
  return (
    <aside className="@container/sidebar-list flex min-h-0 min-w-0 flex-1 flex-col alook-rounded-inherit">
      <div data-slot="dm-sidebar-shortcuts" className="shrink-0 px-2 pt-4">
        <div className="relative isolate flex flex-col gap-1">
          <span
            aria-hidden
            data-slot="dm-sidebar-shortcut-indicator"
            className={cn(styles.shortcutIndicator, "pointer-events-none absolute inset-x-0 top-0 -z-10 h-9 rounded-md bg-sidebar-accent")}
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
        {(onCreateGroupDm || onNewFriend || onNewBot) && (
          <div
            data-slot="dm-sidebar-contacts-header"
            className="mt-4 flex items-center justify-between gap-2 px-2 pt-1 pb-1.5 text-xs font-semibold text-muted-foreground/80 select-none"
          >
            <span className="min-w-0 truncate">{community_channels_dm_contacts()}</span>
            <DropdownMenu>
              <Tooltip>
                <DropdownMenuTrigger
                  render={
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="secondary"
                          size="icon-xs"
                          aria-label={community_channels_dm_new_contact()}
                          data-testid={tid.groupDmCreateOpen}
                          className="size-7 shrink-0 rounded-md border-border text-secondary-foreground sm:size-6"
                        />
                      }
                    />
                  }
                >
                  <Plus className="size-3.5" />
                </DropdownMenuTrigger>
                <TooltipContent>{community_channels_dm_new_contact()}</TooltipContent>
              </Tooltip>
              <DropdownMenuContent
                align="end"
                side="bottom"
                sideOffset={6}
                data-testid={tid.dmSidebarContactsMenu}
                className="w-44"
              >
                <DropdownMenuItem
                  data-testid={tid.contactsMenuNewFriend}
                  onClick={onNewFriend ?? onShowFriends}
                >
                  <UserPlus className="size-4" />
                  <span>{community_channels_dm_new_friend()}</span>
                </DropdownMenuItem>
                {(onNewBot || onShowBots) && (
                  <DropdownMenuItem
                    data-testid={tid.contactsMenuNewBot}
                    onClick={onNewBot ?? onShowBots}
                  >
                    <Bot className="size-4" />
                    <span>{community_channels_dm_new_bot()}</span>
                  </DropdownMenuItem>
                )}
                {onCreateGroupDm && (
                  <DropdownMenuItem
                    data-testid={tid.contactsMenuNewGroup}
                    onClick={onCreateGroupDm}
                  >
                    <Users className="size-4" />
                    <span>{community_channels_dm_new_group()}</span>
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>
      <ScrollAreaRoot className="flex min-h-0 flex-1 flex-col rounded-t-none">
        <ScrollAreaViewport ref={viewportRef} data-slot="dm-sidebar-list" className="min-h-0 flex-1 overflow-x-clip overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4 px-2 pb-4">
          <ScrollAreaContent ref={listContentRef} className="flex min-h-full flex-col">
            {loadError ? (
              <ConversationResolutionErrorFrame
                as="div"
                title={community_channels_dm_load_error()}
                source="dm_sidebar"
                {...loadError}
              />
            ) : loading && dms.length === 0 ? (
              <DmRowsSkeleton />
            ) : dms.length === 0 ? (
              <EmptyState
                compact
                icon={MessagesSquare}
                label={community_channels_dm_empty_label()}
                description={community_channels_dm_empty_desc()}
                action={(onShowBots || onNewBot || onNewFriend) ? (
                  <>
                    {(onShowBots || onNewBot) && (
                      <Button
                        type="button"
                        variant="secondary"
                        data-testid={tid.dmEmptyStartBot}
                        className="px-3"
                        onClick={() => {
                          trackEmptyStateCtaClick("dm_sidebar", "empty", "setup_bot")
                          const handler = botsActive
                            ? (onNewBot ?? onShowBots)
                            : (onShowBots ?? onNewBot)
                          handler?.()
                        }}
                      >
                        <Bot aria-hidden="true" className="size-3.5" />
                        <span>{community_channels_dm_setup_bot()}</span>
                      </Button>
                    )}
                    {onNewFriend && (
                      <Button
                        type="button"
                        variant="outline"
                        data-testid={tid.dmEmptyAddFriend}
                        className="px-3"
                        onClick={() => {
                          trackEmptyStateCtaClick("dm_sidebar", "empty", "add_friend")
                          onNewFriend()
                        }}
                      >
                        <UserPlus aria-hidden="true" className="size-3.5" />
                        <span>{community_social_friends_add_heading()}</span>
                      </Button>
                    )}
                  </>
                ) : undefined}
              />
            ) : (
              <div ref={virtualizer.containerRef} className="relative w-full shrink-0" style={{ height: virtualizer.getTotalSize() }}>
                {virtualItems.map((virtualItem) => {
                  const d = dms[virtualItem.index]
                  if (!d) return null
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
                        activeDm={activeDm}
                        activeRouteParentChannelId={activeRouteParentChannelId}
                        childThreads={childThreadsByParent.get(d.id)}
                        unreadChildIds={unreadChildIdsByParent.get(d.id)}
                        isBlocked={d.kind !== "group_dm" && (blockedUserIds?.has(d.userId) ?? false)}
                        showInsetDivider={virtualItem.index < dms.length - 1}
                        hideInsetDivider={dms[virtualItem.index + 1]?.id === activeDm}
                        onPickDm={onPickDm}
                        onOpenSidechat={handleOpenSidechat}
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

export { DmSidebarSkeleton } from "./dm-sidebar-skeleton"
