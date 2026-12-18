"use client"

import { overlayLoad } from "@/lib/overlay-load"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { getServerDirectoryWindow } from "@/lib/community/channels/server-directory-window"
import { readCommunityServerRailServers } from "@/lib/community-db/server-rail"
import { useAtom, useCreateAtom, useSelector } from "@tanstack/react-store";
import { getCommunityRuntime } from "@/stores/community/runtime"

import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { useCommunityApplicationLocation } from "@/hooks/community/use-community-application-location"
import { useCommunityHistoryRouter as useRouter } from "@/lib/community/navigation/navigation"
import { useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { toastApiError } from "@/lib/api/client"
import { markSwitch } from "@/lib/perf/switch-mark"
import { UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { SettingsDialogSkeleton } from "../settings/settings-dialog-skeleton"
import { useUnsavedCloseGuard } from "@/hooks/use-unsaved-close-guard"
import { useCommunityRouteFrame } from "./community-route-context"
import {
  channelHref,
  communityServerId,
  serverModalMarkerCleanupHref,
  resolveCommunityModulePlan,
  normalizeCommunityHref,
} from "@/lib/community/navigation/community-route"
import { useBreakpoint } from "@/hooks/use-mobile"
import { ForumPostCountsProvider } from "@/components/community/channels/forum/forum-post-count"
import { ServerFollowingBotsProvider } from "@/components/community/channels/channel-following-bots"
import { ChannelSidebarRevealBoundary } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { useServerSettingsEditor } from "@/components/community/settings/server-settings-editor"
import { acquireIconCropSource, type IconCropSource } from "@/lib/community/media/image-crop"

const loadShellOverlaysBundle = () => import("./shell-overlays-bundle")

const ServerSettings = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((m) => m.ServerSettings),
  undefined,
  { label: "settings" },
).Component
const ImageCropDialog = createPreloadableLazy(
  () => loadShellOverlaysBundle().then((m) => m.ImageCropDialog),
).Component
import type { SettingsSection } from "@/components/community/settings/settings-types"
import { supportsSidebarThreads } from "@/lib/community/channels/forum-sidebar"
import {
  canManageServer,
  evaluateServerCapability,
  isServerOwner,
  notifLevelDisplay,
  type ChannelBotDefaultPermission,
  type ChannelDefaultNotificationLevel,
  type ChannelPostingPolicy,
  type ChannelType,
  type NotifLevel,
  type ServerDefaultNotificationLevel,
  type ServerPolicyScope,
} from "@alook/shared"
import { useCurrentUser } from "@/contexts/community/current-user"
import {
  useServer,
  useServers,
  useViewerServerRole,
  serverProjectedQueryFn,
} from "@/hooks/community/use-servers"
import { useServerMembers } from "@/hooks/community/use-server-members"
import {
  claimOwnerServerDeleteNavigation,
  consumeVoluntaryLeave,
  isOwnerServerDeleteRouteProtected,
  runAuthoritativeServerEject,
} from "@/lib/community/channels/eject-server"
import { useServerLeaveAction } from "@/hooks/community/use-server-leave-action"
import { useSidebarThreadLeaveAction } from "@/hooks/community/use-sidebar-thread-leave-action"
import {
  clearLastChannel,
  getLastChannel,
  pickServerLandingHref,
} from "@/lib/community/navigation/last-channel"
import { communityKeys } from "@/lib/query-keys"
import { usePresence } from "@/hooks/community/use-server-panels"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import {
  resolveForumSidebarRouteCandidate,
  useForumSidebarThreads,
  type ForumSidebarThread,
} from "@/hooks/community/use-forum-sidebar-threads"
import { useCommunityWsStore } from "@/stores/community/ws"
import {
  resolveServerNotificationDisplayLevel,
  useNotificationSettings,
} from "@/hooks/community/use-notification-settings"
import {
  useCreateChannel,
  useRenameChannel,
  useDeleteChannel,
  useCreateCategory,
  useUpdateCategory,
  useDeleteCategory,
  useReorderCategories,
  useReorderChannels,
  useDeleteServer,
  useUpdateServer,
  useTransferServerOwnership,
  useUploadServerIcon,
  useSetServerNotifLevel,
  useSetMemberRole,
  useKickMember,
  useBanMember,
  useUnbanMember,
  useRevokeInvite,
  usePinThread,
} from "@/hooks/community/mutations"
import {
  useOptionalCommunityDbRegistry,
  useRouteChannelProjection,
} from "@/lib/community-db/projections"

type ServerSidebarProps = {
  serverId: string
  href: string
  routeCommitted: boolean
  pathname: string
  searchParams: ReturnType<typeof useCommunityApplicationLocation>["searchParams"]
  navigation: ReturnType<typeof useCommunityRouteFrame>["navigation"]
  ownerDeleteRouteScope: ReturnType<typeof useCommunityRouteFrame>["ownerDeleteRouteScope"]
}

const MemoServerSidebar = memo(ServerSidebar)

export function ServerSidebarSlot({ serverId, href, routeCommitted = true }: { serverId: string; href?: string; routeCommitted?: boolean }) {
  const { frame, navigation, ownerDeleteRouteScope, breakpoint } = useCommunityRouteFrame()
  const { pathname, searchParams } = useCommunityApplicationLocation()
  const target = normalizeCommunityHref(href ?? frame.href)
  const effectiveRouteCommitted = routeCommitted
    && frame.scope.kind === "server"
    && frame.scope.serverId === serverId
    && ownerDeleteRouteScope?.serverId === serverId
  const targetMatchesServer = target.scope.kind === "server" && target.scope.serverId === serverId
  const targetProps = useMemo<ServerSidebarProps | null>(
    () => (targetMatchesServer
      ? {
          serverId,
          href: target.href,
          routeCommitted: effectiveRouteCommitted,
          pathname,
          searchParams,
          navigation,
          ownerDeleteRouteScope,
        }
      : null),
    [
      effectiveRouteCommitted,
      navigation,
      ownerDeleteRouteScope,
      pathname,
      searchParams,
      serverId,
      target.href,
      targetMatchesServer,
    ],
  )
  const deferredProps = useDeferredValue(targetProps)
  // On desktop server switches, keep ServerSidebar on the previous server for
  // frame 0 so the main channel surface paints inside the click frame, then
  // swap ServerSidebar on the immediate concurrent transition commit.
  const displayed = breakpoint === "desktop"
    && targetProps !== null
    && deferredProps !== null
    && deferredProps.serverId !== targetProps.serverId
    ? deferredProps
    : targetProps
  if (!displayed) return null
  return <MemoServerSidebar {...displayed} />
}

function ServerSidebar({
  serverId,
  href,
  routeCommitted,
  pathname,
  searchParams,
  navigation,
  ownerDeleteRouteScope,
}: ServerSidebarProps) {
  const modulePlan = resolveCommunityModulePlan(href)
  const routeChannelId = modulePlan.main.kind === "server-conversation" ? modulePlan.main.leafId : null
  const queryClient = useQueryClient()
  const ownerDeleteRouteToken = routeCommitted && ownerDeleteRouteScope?.serverId === serverId ? ownerDeleteRouteScope.token : undefined
  const ownerDeleteRouteProtected = useSelector(getCommunityRuntime(queryClient).serverEject, (state) => state.transactions.has(serverId) || Boolean(ownerDeleteRouteToken && state.tombstones.get(ownerDeleteRouteToken) === serverId))
  const hasChannel = !!routeChannelId
  const breakpoint = useBreakpoint()

  const router = useRouter()
  const communityDb = useOptionalCommunityDbRegistry()
  const cancelPendingNavigation = useCallback(() => {
    getCommunityRuntime(queryClient).ui.get().uiHandlers.cancelPendingNavigation?.()
  }, [queryClient])
  const currentUser = useCurrentUser()
  const serverAccessRevoked = useCommunityWsStore(
    (state) => state.revokedServerIds.has(serverId),
  )
  const {
    server: currentServer,
    data: authoritativeServer,
    isError: serverReadFailed,
    isFetching: serverReadPending,
    refetch: retryServerRead,
  } = useServer(ownerDeleteRouteProtected || serverAccessRevoked ? null : serverId)
  const sidebarCategories = useMemo(
    () => currentServer?.categories ?? [],
    [currentServer],
  )
  const sidebarHintOnly = !routeCommitted || Boolean(currentServer && !authoritativeServer)
  const role = useViewerServerRole(serverId, currentUser.id)
  const isAdmin = routeCommitted && canManageServer(role)
  const isOwner = routeCommitted && isServerOwner(role)
  const serverPolicy = useMemo(() => ({
    invitePolicy: currentServer?.invitePolicy ?? "everyone",
    privateChannelCreatePolicy: currentServer?.privateChannelCreatePolicy ?? "everyone",
  }), [currentServer?.invitePolicy, currentServer?.privateChannelCreatePolicy])
  const canInvite = useMemo(() => {
    if (role === undefined) return true
    return evaluateServerCapability(
      { userId: currentUser.id, role },
      "server.create_invite",
      { policy: serverPolicy },
    )
  }, [currentUser.id, role, serverPolicy])
  const canCreatePrivateChannel = useMemo(() => {
    if (role === undefined) return true
    return evaluateServerCapability(
      { userId: currentUser.id, role },
      "server.create_private_channel",
      { policy: serverPolicy },
    )
  }, [currentUser.id, role, serverPolicy])
  usePresence(routeCommitted && currentServer ? serverId : null)
  const notifs = useNotificationSettings(false)
  const notifLevel = resolveServerNotificationDisplayLevel(
    notifs.server[serverId],
    currentServer?.defaultNotificationLevel,
  )
  const channelNotif = notifs.channel
  const currentChannelId = routeChannelId
  const currentChannelMeta = useRouteChannelProjection(routeChannelId)
  const activeForumThreadId = useMemo(() => {
    if (!currentChannelId || !currentChannelMeta?.parentChannelId) return null
    const parent = sidebarCategories
      .flatMap((category) => category.channels)
      .find((channel) => channel.id === currentChannelMeta.parentChannelId)
    return supportsSidebarThreads(parent?.type) ? currentChannelId : null
  }, [currentChannelId, currentChannelMeta?.parentChannelId, sidebarCategories])
  const sidebarRouteCandidate = useMemo(() => {
    const topLevelChannels = sidebarCategories.length > 0
      ? sidebarCategories.flatMap((category) => category.channels)
      : null
    const parent = currentChannelId === routeChannelId && currentChannelMeta?.parentChannelId
      ? topLevelChannels?.find((channel) => channel.id === currentChannelMeta.parentChannelId)
      : null
    return resolveForumSidebarRouteCandidate(
      routeChannelId,
      topLevelChannels?.map((channel) => channel.id) ?? null,
      supportsSidebarThreads(parent?.type),
    )
  }, [currentChannelId, currentChannelMeta?.parentChannelId, routeChannelId, sidebarCategories])
  const forumSidebar = useForumSidebarThreads(
    serverId,
    sidebarRouteCandidate,
    !!currentServer?.categories,
  )
  const forumThreadsByParent = useMemo(() => {
    const grouped: Record<string, ForumSidebarThread[]> = {}
    for (const thread of forumSidebar.threads) {
      const siblings = grouped[thread.parentChannelId] ?? []
      siblings.push(thread)
      grouped[thread.parentChannelId] = siblings
    }
    return grouped
  }, [forumSidebar.threads])

  const serversList = useServers()

  const createChannelMut = useCreateChannel()
  const renameChannelMut = useRenameChannel()
  const deleteChannelMut = useDeleteChannel()
  const createCategoryMut = useCreateCategory()
  const updateCategoryMut = useUpdateCategory()
  const deleteCategoryMut = useDeleteCategory()
  const reorderCategoriesMut = useReorderCategories()
  const reorderChannelsMut = useReorderChannels()

  // Eject when the URL is scoped to a server the viewer isn't in. Covers
  // four triggers with one effect:
  //   1. Viewer clicked "Leave" (rail button pre-marks the id via
  //      markVoluntaryLeave — we stay silent, the button owns the toast).
  //   2. Viewer was kicked from another tab (WS member.leave invalidates
  //      `servers()` when userId === viewer, list drops the row).
  //   3. Owner deleted the server (WS server.delete invalidates same).
  //   4. Viewer pasted a URL for a server they were never in (list
  //      finishes loading, id is missing from the start).
  //
  // Only a settled SUCCESSFUL snapshot can prove absence. `isFetched` is also
  // true after a first 5xx, while a failed background refetch may retain
  // last-good data; treating either as authoritative ejects valid URLs on a
  // transient read failure. The ref prevents a re-fire during navigation.
  const ejectedServerIdRef = useRef<string | null>(null)
  useEffect(() => {
    if (ejectedServerIdRef.current !== null && ejectedServerIdRef.current !== serverId) {
      ejectedServerIdRef.current = null
    }
    if (!routeCommitted || ejectedServerIdRef.current === serverId) return
    if (navigation.navigationPending
      && communityServerId(navigation.pendingHref ?? "") !== serverId) return
    if (typeof window !== "undefined"
      && communityServerId(window.location.pathname) !== serverId) return
    if (runAuthoritativeServerEject({
      serverId,
      servers: serversList.servers,
      // A target-specific 403/404 is already definitive even if revoking the
      // target advanced the access epoch and retired an in-flight list read.
      // A restored list is renderable but its absence is not an access
      // verdict. Only a live list confirmed for this QueryClient + auth
      // generation may drive the generic eject path.
      isSuccess: serverAccessRevoked
        || (serversList.isSuccess && serversList.isLiveAuthoritative),
      isFetching: serverAccessRevoked ? false : serversList.isFetching,
      ownerDeleteRouteProtected: isOwnerServerDeleteRouteProtected(queryClient, serverId),
      consumeVoluntaryLeave: (id) => consumeVoluntaryLeave(queryClient, id),
      clearLastChannel,
      toast,
      accountId: currentUser.id,
      routeHref: pathname,
      replace: (destination) => {
        cancelPendingNavigation()
        router.replace(destination)
      },
    })) {
      ejectedServerIdRef.current = serverId
    }
  }, [routeCommitted, cancelPendingNavigation, currentUser.id, navigation.navigationPending, navigation.pendingHref, pathname, serverAccessRevoked, serverId, serversList.isLiveAuthoritative, serversList.isSuccess, serversList.isFetching, serversList.servers, router, searchParams, queryClient])

  const hasServerRole = routeCommitted && (role !== undefined || isAdmin)
  const [settingsDialog, setSettingsDialog] = useAtom(
    useCreateAtom<{ serverId: string; open: boolean; section: SettingsSection }>({
      serverId,
      open: false,
      section: "overview",
    }),
  )
  const [inviteDialogServerId, setInviteDialogServerId] = useAtom(useCreateAtom<string | null>(null))
  const serverSettingsOpen = settingsDialog.serverId === serverId && settingsDialog.open
  const settingsSection: SettingsSection = settingsDialog.serverId === serverId ? settingsDialog.section : "overview"
  const invitePopoverOpen = inviteDialogServerId === serverId
  const settingsAdmitted = !!currentServer && !sidebarHintOnly && hasServerRole && serverSettingsOpen

  const admittedDialogs = useRef({ serverId, settings: false, invite: false })
  useEffect(() => {
    const sameServer = admittedDialogs.current.serverId === serverId
    const invite = !sidebarHintOnly && !!currentServer && invitePopoverOpen
    if (!sameServer) {
      setSettingsDialog((current) => (current.serverId !== serverId && current.open ? { serverId, open: false, section: "overview" } : current))
      setInviteDialogServerId((current) => (current !== null && current !== serverId ? null : current))
    } else {
      if (admittedDialogs.current.settings && !settingsAdmitted) {
        setSettingsDialog((current) => (current.serverId === serverId ? { ...current, open: false } : current))
      }
      if (admittedDialogs.current.invite && !invite) {
        setInviteDialogServerId((current) => (current === serverId ? null : current))
      }
    }
    admittedDialogs.current = { serverId, settings: settingsAdmitted, invite }
  }, [serverId, sidebarHintOnly, currentServer, settingsAdmitted, invitePopoverOpen, setSettingsDialog, setInviteDialogServerId])

  // Open the dialog the instant we see the flag — this only touches local
  // state, so it can't race with the sibling default-channel page's own
  // redirect below. (Splitting this from the URL cleanup fixes a bug where
  // waiting to open the dialog until *after* the redirect meant the flag —
  // and the URL query string carrying it — was already gone by then, so the
  // dialog silently never opened.)
  useEffect(() => {
    if (!routeCommitted || communityServerId(pathname) !== serverId) return
    if (searchParams.get("notifications") === "1") {
      setSettingsDialog({ serverId, open: true, section: "notifications" })
    } else if (searchParams.get("settings") === "1") {
      setSettingsDialog({ serverId, open: true, section: "overview" })
    }
    if (searchParams.get("invite") === "1") setInviteDialogServerId(serverId)
  }, [routeCommitted, pathname, serverId, searchParams, setInviteDialogServerId, setSettingsDialog])

  useEffect(() => {
    // These flags land on the bare `/c/channels/:serverId` URL
    // (e.g. right-click a rail server → "Server settings"/"Invite to
    // Server"), which is also the URL the sibling default-channel page
    // redirects away from once it knows the server's first channel on
    // desktop. With a warm detail query, the child and parent effects can
    // replace in the same commit, so desktop waits until the channel route
    // wins. Mobile intentionally remains on the server root and must consume
    // the one-shot marker there instead of waiting for a redirect that never
    // runs.
    if (!routeCommitted || ownerDeleteRouteProtected || communityServerId(pathname) !== serverId) return
    const search = searchParams.toString()
    const currentHref = `${pathname}${search ? `?${search}` : ""}`
    const cleanupHref = serverModalMarkerCleanupHref(currentHref, {
      breakpoint,
      hasChannel,
      hasServerChannels: Boolean(
        currentServer?.categories.some((category) => category.channels.length > 0),
      ),
    })
    if (!cleanupHref) return

    cancelPendingNavigation()
    router.replace(cleanupHref)
  }, [
    breakpoint,
    serverId,
    cancelPendingNavigation,
    searchParams,
    pathname,
    router,
    hasChannel,
    currentServer,
    ownerDeleteRouteProtected,
    routeCommitted,
  ])

  const categories = useMemo(() => forumSidebar.sidebar.server?.categories ?? [], [forumSidebar.sidebar.server?.categories])
  const sidebarDataReady = Boolean(forumSidebar.sidebar.server)
  const channelTreeScopeKey = `server:${serverId}`

  const setActiveChannel = useCallback((id: string) => {
    // Only navigate — do NOT eagerly set the store's currentChannelId here.
    // The currently-mounted ChannelView is still keyed to the old channelId;
    // flipping the store now triggers its reset effect (messagesLoading=true)
    // while the URL still points at the OLD channel, so the loading skeleton
    // renders using the old channel's type for one frame. Letting the newly-
    // mounted ChannelView sync the store in its own useEffect keeps skeleton
    // type consistent with the target channel.
    //
    // The visible-row observer is the only optimistic/read writer. Navigation
    // itself must leave account unread state untouched.
    markSwitch("channel", id)
    cancelPendingNavigation()
    getCommunityRuntime(queryClient).ui.get().uiHandlers.navigatePath?.(channelHref(serverId, id))
  }, [cancelPendingNavigation, queryClient, serverId])

  const setActiveForumThread = useCallback((_parentId: string, id: string) => {
    markSwitch("channel", id)
    cancelPendingNavigation()
    getCommunityRuntime(queryClient).ui.get().uiHandlers.navigatePath?.(
      channelHref(serverId, id),
    )
  }, [cancelPendingNavigation, queryClient, serverId])

  const onSidebarOpenSettings = useCallback((section?: SettingsSection) => {
    setSettingsDialog({ serverId, open: true, section: section ?? (isAdmin ? "overview" : "notifications") })
  }, [isAdmin, serverId, setSettingsDialog])

  const onSidebarOpenNotifications = useCallback(() => {
    setSettingsDialog({ serverId, open: true, section: "notifications" })
  }, [serverId, setSettingsDialog])

  const setInvitePopoverOpen = useCallback((open: boolean) => {
    setInviteDialogServerId(open ? serverId : null)
  }, [serverId, setInviteDialogServerId])

  const setSettingsSection = useCallback((section: SettingsSection) => {
    setSettingsDialog((current) => ({
      serverId,
      open: current.serverId === serverId ? current.open : false,
      section,
    }))
  }, [serverId, setSettingsDialog])

  const onSidebarLeaveServer = useServerLeaveAction({
    serverId,
    navigation,
    queryClient,
    communityDb,
    fallbackServers: serversList.servers,
    cancelPendingNavigation,
    replace: router.replace,
  })

  const onBlockedCreate = useCallback(() => {
    toast("Only admins can create channels here")
  }, [])

  const serverMuted = notifLevel === notifLevelDisplay("nothing")
  const mutedChannels = useMemo(
    () => Object.fromEntries(
      Object.entries(channelNotif).map(([k, v]) => [k, v === notifLevelDisplay("nothing")])
    ),
    [channelNotif]
  )

  const onCreateChannelInSidebar = useCallback(async (
    categoryId: string,
    name: string,
    type: ChannelType,
    opts?: { postingPolicy?: ChannelPostingPolicy; botDefaultPermission?: ChannelBotDefaultPermission; defaultNotificationLevel?: ChannelDefaultNotificationLevel | null },
  ) => {
    try {
      const res = await createChannelMut.mutateAsync({ serverId, categoryId, name, type, ...opts })
      return res.channel.id
    } catch (e) {
      toastApiError(e, "Failed to create channel")
      return null
    }
  }, [createChannelMut, serverId])
  const onCreateCategoryInSidebar = useCallback((name: string, opts?: { private?: boolean }) => {
    createCategoryMut.mutate(
      { serverId, name, private: opts?.private },
      { onError: (e) => toastApiError(e, "Failed to create category") },
    )
  }, [createCategoryMut, serverId])
  const onRenameChannel = useCallback((channelId: string, name: string, opts?: { postingPolicy?: ChannelPostingPolicy; botDefaultPermission?: ChannelBotDefaultPermission; defaultNotificationLevel?: ChannelDefaultNotificationLevel | null }) => {
    renameChannelMut.mutate({ serverId, channelId, name, ...opts }, { onError: (e) => toastApiError(e, "Failed to update channel") })
  }, [renameChannelMut, serverId])
  const onDeleteChannelInSidebar = useCallback((channelId: string) => {
    deleteChannelMut.mutate({ serverId, channelId }, { onError: (e) => toastApiError(e, "Failed to delete channel") })
  }, [deleteChannelMut, serverId])
  const onDeleteCategoryInSidebar = useCallback((categoryId: string) => {
    deleteCategoryMut.mutate({ serverId, categoryId }, { onError: (e) => toastApiError(e, "Failed to delete category") })
  }, [deleteCategoryMut, serverId])
  const onUpdateCategoryInSidebar = useCallback((categoryId: string, opts: { name?: string }) => {
    updateCategoryMut.mutate({ serverId, categoryId, name: opts.name }, { onError: (e) => toastApiError(e, "Failed to update category") })
  }, [updateCategoryMut, serverId])
  const onReorderCategoriesInSidebar = useCallback((categoryIds: string[]) => {
    reorderCategoriesMut.mutate({ serverId, categoryIds }, { onError: (e) => toastApiError(e, "Failed to save category order") })
  }, [reorderCategoriesMut, serverId])
  const onReorderChannelsInSidebar = useCallback((channelIds: string[], move?: Parameters<typeof reorderChannelsMut.mutate>[0]["move"]) => {
    reorderChannelsMut.mutate({ serverId, channelIds, move }, { onError: (e) => toastApiError(e, "Failed to save channel order") })
  }, [reorderChannelsMut, serverId])
  const pinThreadMut = usePinThread()
  const onTogglePinThreadInSidebar = useCallback((thread: ForumSidebarThread) => {
    const nextPinned = !thread.pinnedAt
    pinThreadMut.mutate(
      { channelId: thread.id, serverId, parentChannelId: thread.parentChannelId, pinned: nextPinned },
      { onError: (e) => toastApiError(e, nextPinned ? "Failed to pin thread" : "Failed to unpin thread") },
    )
  }, [pinThreadMut, serverId])
  const onLeaveThreadInSidebar = useSidebarThreadLeaveAction({
    serverId,
    viewerUserId: currentUser.id,
    navigation,
    communityDb,
    cancelPendingNavigation,
    replace: router.replace,
  })
  const channelProps = useMemo(() => ({
    serverName: currentServer?.name ?? "",
    serverIcon: currentServer?.icon ?? null,
    official: currentServer?.official ?? false,
    activeChannel: currentChannelMeta?.parentChannelId ?? currentChannelId ?? "",
    isAdmin,
    canInvite,
    canCreatePrivateChannel,
    reorderPending: reorderCategoriesMut.isPending || reorderChannelsMut.isPending,
    currentUserId: currentUser.id,
    setActiveChannel,
    forumThreadsByParent,
    activeThreadId: activeForumThreadId,
    onSelectForumThread: setActiveForumThread,
    onTogglePinThread: sidebarHintOnly ? undefined : onTogglePinThreadInSidebar,
    onLeaveThread: sidebarHintOnly ? undefined : onLeaveThreadInSidebar,
    onOpenSettings: !sidebarHintOnly && hasServerRole ? onSidebarOpenSettings : undefined,
    onOpenNotifications: !sidebarHintOnly && currentServer ? onSidebarOpenNotifications : undefined,
    onLeaveServer: !sidebarHintOnly && currentServer && role !== undefined && !isOwner ? onSidebarLeaveServer : undefined,
    onBlockedCreate,
    mutedChannels,
    serverMuted,
    userServerNotifLevel: notifs.server[serverId] as NotifLevel | undefined,
    serverDefaultNotificationLevel: currentServer?.defaultNotificationLevel ?? "all",
    onCreateChannel: sidebarHintOnly ? undefined : onCreateChannelInSidebar,
    onCreateCategory: sidebarHintOnly ? undefined : onCreateCategoryInSidebar,
    onRenameChannel: sidebarHintOnly ? undefined : onRenameChannel,
    onDeleteChannel: sidebarHintOnly ? undefined : onDeleteChannelInSidebar,
    onDeleteCategory: sidebarHintOnly ? undefined : onDeleteCategoryInSidebar,
    onUpdateCategory: sidebarHintOnly ? undefined : onUpdateCategoryInSidebar,
    onReorderCategories: sidebarHintOnly ? undefined : onReorderCategoriesInSidebar,
    onReorderChannels: sidebarHintOnly ? undefined : onReorderChannelsInSidebar,
    serverId,
    invitePopoverOpen: canInvite && invitePopoverOpen,
    onInvitePopoverOpenChange: sidebarHintOnly || !canInvite ? undefined : setInvitePopoverOpen,
  }), [reorderCategoriesMut.isPending, reorderChannelsMut.isPending, currentServer, currentChannelMeta?.parentChannelId, currentChannelId, isAdmin, hasServerRole, canInvite, canCreatePrivateChannel, isOwner, role, currentUser.id, setActiveChannel, forumThreadsByParent, activeForumThreadId, setActiveForumThread, onTogglePinThreadInSidebar, onLeaveThreadInSidebar, sidebarHintOnly, onSidebarOpenSettings, onSidebarOpenNotifications, onSidebarLeaveServer, onBlockedCreate, mutedChannels, serverMuted, notifs.server, onCreateChannelInSidebar, onCreateCategoryInSidebar, onRenameChannel, onDeleteChannelInSidebar, onDeleteCategoryInSidebar, onUpdateCategoryInSidebar, onReorderCategoriesInSidebar, onReorderChannelsInSidebar, serverId, invitePopoverOpen, setInvitePopoverOpen])

  const onCloseSettings = useCallback(() => {
    setSettingsDialog({ serverId, open: false, section: "overview" })
  }, [serverId, setSettingsDialog])

  const sidebar = useCallback((opts: { noHeader?: boolean } = {}) => (
    <ForumPostCountsProvider serverId={serverId} enabled={sidebarDataReady && forumSidebar.projectionReady}>
    <ServerFollowingBotsProvider serverId={serverId} enabled={sidebarDataReady}>
    <ChannelSidebarRevealBoundary
      key={channelTreeScopeKey}
      scopeKey={channelTreeScopeKey}
      categories={categories}
      primaryReady={sidebarDataReady}
      forumProjectionMissing={!forumSidebar.projectionReady}
      targetServerId={serverId}
      {...channelProps}
      {...opts}
    />
    </ServerFollowingBotsProvider>
    </ForumPostCountsProvider>
  ), [
    categories,
    channelProps,
    channelTreeScopeKey,
    forumSidebar.projectionReady,
    serverId,
    sidebarDataReady,
  ])

  const [settingsMountedServerId, setSettingsMountedServerId] = useState<string | null>(null)
  if (settingsAdmitted && settingsMountedServerId !== serverId) {
    setSettingsMountedServerId(serverId)
  }
  const mountSettingsHost = settingsAdmitted || settingsMountedServerId === serverId

  return <>{serverReadFailed && !currentServer || forumSidebar.sidebar.status === "error" ? (
    <aside className="flex min-h-0 min-w-0 flex-1 flex-col">
      <ConversationResolutionErrorFrame
        as="div"
        title={serverReadFailed && !currentServer ? "Couldn't load server channels." : "Couldn't load threads."}
        retrying={!routeCommitted || serverReadPending || forumSidebar.isFetching}
        onRetry={() => { if (!currentServer) void retryServerRead(); else void forumSidebar.refetch() }}
      />
    </aside>
  ) : sidebar()}{mountSettingsHost ? (
    <ServerSettingsHost
      key={serverId}
      serverId={serverId}
      currentServer={currentServer}
      settingsAdmitted={settingsAdmitted}
      settingsSection={settingsSection}
      setSettingsSection={setSettingsSection}
      onCloseSettings={onCloseSettings}
      ownerDeleteRouteToken={ownerDeleteRouteToken}
      cancelPendingNavigation={cancelPendingNavigation}
    />
  ) : null}</>
}

function ServerSettingsHost({
  serverId,
  currentServer,
  settingsAdmitted,
  settingsSection,
  setSettingsSection,
  onCloseSettings,
  ownerDeleteRouteToken,
  cancelPendingNavigation,
}: {
  serverId: string
  currentServer: ReturnType<typeof useServer>["server"]
  settingsAdmitted: boolean
  settingsSection: SettingsSection
  setSettingsSection: (section: SettingsSection) => void
  onCloseSettings: () => void
  ownerDeleteRouteToken: NonNullable<ReturnType<typeof useCommunityRouteFrame>["ownerDeleteRouteScope"]>["token"] | undefined
  cancelPendingNavigation: () => void
}) {
  const { navigation } = useCommunityRouteFrame()
  const queryClient = useQueryClient()
  const communityDb = useOptionalCommunityDbRegistry()
  const router = useRouter()
  const currentUser = useCurrentUser()
  const currentUserId = currentUser.id
  const role = useViewerServerRole(serverId, currentUserId)
  const isAdmin = canManageServer(role)
  const isOwner = isServerOwner(role)
  const notifs = useNotificationSettings(false)
  const notifLevel = resolveServerNotificationDisplayLevel(
    notifs.server[serverId],
    currentServer?.defaultNotificationLevel,
  )
  const hasServerNotificationOverride = Boolean(notifs.server[serverId])
  const membersHook = useServerMembers(settingsAdmitted && isAdmin ? serverId : null)
  const openProfile = useCallback((name: string, e: React.MouseEvent, discriminator?: string, userId?: string) => {
    getCommunityRuntime(queryClient).ui.get().uiHandlers.openProfile?.(name, e, discriminator, userId)
  }, [queryClient])
  const serverDestination = useCallback(async (id: string) => {
    const lastChannel = getLastChannel(id)
    const read = () => communityDb ? Array.from(communityDb.collections.channels.values()).filter((channel) => channel.serverId === id && channel.type !== "thread" && !channel.pending).map((channel) => channel.id) : []
    if (!getServerDirectoryWindow(communityDb, id) && !lastChannel && read().length === 0) {
      try {
        await queryClient.query({ queryKey: communityKeys.server(id), queryFn: ({ signal }) => serverProjectedQueryFn(queryClient, id, signal)(), staleTime: Infinity, select: undefined })
      } catch {}
    }
    return pickServerLandingHref(id, read(), lastChannel)
  }, [communityDb, queryClient])
  const deleteServerMut = useDeleteServer({
    routeToken: ownerDeleteRouteToken,
    onSuccess: ({ serverId: deletedServerId, isUiCurrent }, { needsNavigation }) => {
      if (isUiCurrent?.()) toast("Server deleted")
      clearLastChannel(deletedServerId)
      if (!needsNavigation || !ownerDeleteRouteToken) return
      void (async () => {
        const survivor = readCommunityServerRailServers(communityDb!).find((server) => server.id !== deletedServerId)
        const destination = survivor
          ? await serverDestination(survivor.id)
          : "/c/me"
        if (!isUiCurrent?.()) return
        if (!claimOwnerServerDeleteNavigation(queryClient,
          deletedServerId,
          ownerDeleteRouteToken,
          destination,
        )) return
        cancelPendingNavigation()
        router.replace(destination)
      })()
    },
    onError: (error, { isUiCurrent }) => { if (isUiCurrent?.()) toastApiError(error, "Failed to delete server", () => { if (!isUiCurrent?.()) throw new DOMException("Retired delete navigation", "AbortError") }) },
  })
  const updateServerMut = useUpdateServer()
  const transferServerOwnershipMut = useTransferServerOwnership()
  const uploadServerIconMut = useUploadServerIcon()
  const setServerNotifMut = useSetServerNotifLevel()
  const setMemberRoleMut = useSetMemberRole()
  const kickMemberMut = useKickMember()
  const banMemberMut = useBanMember()
  const unbanMemberMut = useUnbanMember()
  const revokeInviteMut = useRevokeInvite()

  const settingsView = useCommunityViewSource("server-settings:" + serverId, settingsAdmitted)
  const iconCropTask = useCreateAtom<(IconCropSource & { assertActive: ReturnType<typeof settingsView.capture> }) | null>(null)
  const [pendingIconCrop, setPendingIconCrop] = useAtom(iconCropTask)
  useEffect(() => {
    if (!pendingIconCrop) return
    const task = pendingIconCrop
    const retire = () => { task.release(); setPendingIconCrop((current) => current === task ? null : current) }
    if (task.assertActive.signal.aborted) retire()
    else task.assertActive.signal.addEventListener("abort", retire, { once: true })
    return () => { task.assertActive.signal.removeEventListener("abort", retire); task.release() }
  }, [pendingIconCrop, setPendingIconCrop])

  const closeSettings = () => { settingsView.retire(); onCloseSettings() }
  const settingsEditor = useServerSettingsEditor({
    serverId, open: settingsAdmitted && isAdmin,
    name: currentServer?.name ?? "", desc: currentServer?.description ?? "",
    onSave: async (name, desc) => { await updateServerMut.mutateAsync({ serverId, name, description: desc }) },
  })
  const settingsCloseGuard = useUnsavedCloseGuard({
    open: settingsAdmitted,
    dirty: isAdmin && settingsEditor.dirty,
    disabled: settingsEditor.pending,
    onClose: closeSettings,
  })

  const cancelCrop = () => {
    pendingIconCrop?.release()
    setPendingIconCrop((current) => current === pendingIconCrop ? null : current)
  }

  return (
    <>
      <Dialog open={settingsAdmitted} onOpenChange={settingsCloseGuard.onOpenChange}>
        <DialogContent data-alook="settings-dialog" className="flex h-full max-h-full w-full max-w-none flex-col gap-0 overflow-hidden rounded-none p-0 sm:h-[calc(100%-4rem)] sm:max-h-180 sm:w-[calc(100%-4rem)] sm:max-w-4xl sm:rounded-xl" showCloseButton={false}>
          <ServerSettings
            loadControl={{
              active: settingsAdmitted,
              dismiss: () => settingsCloseGuard.requestClose(),
              fallback: (
                <SettingsDialogSkeleton
                  onClose={() => settingsCloseGuard.requestClose()}
                  label="Server settings"
                />
              ),
            }}
            isAdmin={isAdmin}
            isOwner={isOwner}
            myRole={role}
            currentUserId={currentUserId}
            invitePolicy={currentServer?.invitePolicy ?? "everyone"}
            privateChannelCreatePolicy={currentServer?.privateChannelCreatePolicy ?? "everyone"}
            defaultNotificationLevel={currentServer?.defaultNotificationLevel ?? "all"}
            notificationLevel={notifLevel}
            hasServerNotificationOverride={hasServerNotificationOverride}
            onSetNotificationLevel={(level) => setServerNotifMut.mutate({ serverId, level }, {
              onError: (e) => toastApiError(e, "Failed to update notification level"),
            })}
            savingPolicy={updateServerMut.isPending}
            savingTheme={updateServerMut.isPending}
            transferPending={transferServerOwnershipMut.isPending}
            serverTheme={currentServer?.theme ?? null}
            onUpdateTheme={(theme) => {
              const assert = settingsView.capture()
              updateServerMut.mutate({ serverId, theme }, {
                onSuccess: () => { try { assert(); toast(theme ? "Server theme updated" : "Server theme reset to default") } catch {} },
                onError: (e) => toastApiError(e, "Failed to update server theme", assert),
              })
            }}
            onUpdatePolicies={(patch: {
              invitePolicy?: ServerPolicyScope
              privateChannelCreatePolicy?: ServerPolicyScope
              defaultNotificationLevel?: ServerDefaultNotificationLevel
            }) => {
              const assert = settingsView.capture()
              updateServerMut.mutate({ serverId, ...patch }, {
                onSuccess: () => { try { assert(); toast("Trust settings updated") } catch {} },
                onError: (e) => toastApiError(e, "Failed to update trust settings", assert),
              })
            }}
            onTransferOwnership={(targetUserId, targetName) => {
              const assert = settingsView.capture()
              transferServerOwnershipMut.mutate({ serverId, targetUserId }, {
                onSuccess: () => { try { assert(); toast(`Ownership transferred to ${targetName}`) } catch {} },
                onError: (e) => toastApiError(e, "Failed to transfer ownership", assert),
              })
            }}
            section={settingsSection}
            setSection={setSettingsSection}
            guardClose={false}
            onClose={() => settingsCloseGuard.requestClose()}
            serverId={serverId}
            serverName={currentServer?.name ?? ""}
            serverIcon={currentServer?.icon ?? null}
            members={membersHook.members}
            membersLoading={membersHook.loading}
            membersKnown={membersHook.displayReady}
            membersFailed={membersHook.failed || membersHook.refreshFailed}
            membersRefreshing={membersHook.refreshing}
            onRetryMembers={membersHook.refresh}
            membersLoadingMore={membersHook.loadingMore}
            membersHasMore={membersHook.hasMore}
            membersTotal={membersHook.total}
            onLoadMoreMembers={membersHook.loadMore}
            onSearchMembers={membersHook.searchMembers}
            onKickMember={membersHook.observed ? (memberId) => {
              if (!membersHook.isCurrentRead()) return
              const assert = settingsView.capture()
              kickMemberMut.mutate({ serverId, memberId, assertActive: assert }, {
                onSuccess: () => { try { assert(); toast("Member kicked") } catch {} },
                onError: (e) => toastApiError(e, "Failed to kick member", assert),
              })
            } : undefined}
            onBanMember={membersHook.observed ? (memberId, userId, reason) => {
              if (!membersHook.isCurrentRead()) return
              const assert = settingsView.capture()
              banMemberMut.mutate({ serverId, memberId, userId, reason, assertActive: assert }, {
                onSuccess: () => { try { assert(); toast("Member banned") } catch {} },
                onError: (e) => toastApiError(e, "Failed to ban member", assert),
              })
            } : undefined}
            onUnbanMember={(userId) => {
              const assert = settingsView.capture()
              unbanMemberMut.mutate({ serverId, userId, assertActive: assert }, {
                onSuccess: () => { try { assert(); toast("User unbanned") } catch {} },
                onError: (e) => toastApiError(e, "Failed to unban user", assert),
              })
            }}
            onSetRole={membersHook.observed ? (memberId, role) => {
              if (!membersHook.isCurrentRead()) return
              const assert = settingsView.capture()
              setMemberRoleMut.mutate({ serverId, memberId, role, assertActive: assert }, {
                onSuccess: () => { try { assert(); toast("Role updated") } catch {} },
                onError: (e) => toastApiError(e, "Failed to update role", assert),
              })
            } : undefined}
            onRevokeInvite={(code) => {
              const assert = settingsView.capture()
              revokeInviteMut.mutate({ serverId, code, assertActive: assert }, {
                onSuccess: () => { try { assert(); toast("Invite revoked") } catch {} },
                onError: (e) => toastApiError(e, "Failed to revoke invite", assert),
              })
            }}
            onCopyInvite={(code) => {
              const assert = settingsView.capture()
              assert()
              void navigator.clipboard.writeText(`${window.location.origin}/c/invite/${code}`).then(() => { try { assert(); toast("Invite copied") } catch {} }, (error) => toastApiError(error, "Couldn't copy invite", assert))
            }}
            onDeleteServer={async () => {
              closeSettings()
              deleteServerMut.mutate({ serverId, isUiCurrent: navigation.captureIntent() })
            }}
            onUploadIcon={() => {
              const assert = settingsView.capture()
              const input = document.createElement("input")
              input.type = "file"
              input.accept = "image/png,image/jpeg,image/webp"
              input.onchange = () => {
                try { assert() } catch { return }
                const f = input.files?.[0]
                if (!f) return
                const check = acquireIconCropSource(f)
                if (!check.ok) {
                  toast(check.error)
                  return
                }
                iconCropTask.get()?.release()
                setPendingIconCrop({ ...check.source, assertActive: assert })
              }
              input.click()
            }}
            editor={settingsEditor}
            captureSaveFeedback={settingsView.capture}
            onOpenProfile={openProfile}
          />
        </DialogContent>
      </Dialog>
      {settingsEditor.dirty || settingsCloseGuard.confirmOpen ? (
        <UnsavedChangesDialog
          open={settingsCloseGuard.confirmOpen}
          onKeepEditing={settingsCloseGuard.cancelDiscard}
          onDiscard={settingsCloseGuard.confirmDiscard}
        />
      ) : null}
      {pendingIconCrop && (
        <ImageCropDialog
          loadControl={overlayLoad(cancelCrop)}
          imageSrc={pendingIconCrop.src}
          originalFileName={pendingIconCrop.fileName}
          maskShape="square"
          onCropped={(file) => {
            if (iconCropTask.get() !== pendingIconCrop) { pendingIconCrop.release(); return }
            try { pendingIconCrop.assertActive() } catch { pendingIconCrop.release(); return }
            uploadServerIconMut.mutate({ serverId, file }, {
              onSuccess: () => { try { pendingIconCrop.assertActive(); toast("Server icon updated") } catch {} },
              onError: (e) => toastApiError(e, "Failed to upload icon", pendingIconCrop.assertActive),
            })
            pendingIconCrop.release()
            setPendingIconCrop((current) => current === pendingIconCrop ? null : current)
          }}
          onCancel={cancelCrop}
        />
      )}
    </>
  )
}
