"use client"

import { readCommunityServerRailServers } from "@/lib/community-db/server-rail"

import { useCallback, useMemo, useLayoutEffect } from "react"
import { toast } from "sonner"
import { toastApiError } from "@/lib/api/client"
import { useCreateAtom } from "@tanstack/react-store"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { communityServerId } from "@/lib/community/navigation/community-route"
import { markSwitch } from "@/lib/perf/switch-mark"
import {
  consumeVoluntaryLeave,
  markVoluntaryLeave,
  pickPostEjectDestination,
} from "@/lib/community/channels/eject-server"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useServers } from "@/hooks/community/use-servers"
import { useFolders } from "@/hooks/community/use-folders"
import {
  useCreateServer,
  useLeaveServer,
  useUploadServerIcon,
} from "@/hooks/community/mutations"
import { getLastChannel, resolveCommunityLandingHref } from "@/lib/community/navigation/last-channel"
import { getLastMeLeaf } from "@/lib/community/navigation/last-me-location"
import { getLastWorkThreadId, resolveWorkThreadsLandingHref } from "@/lib/community/navigation/last-work-thread"
import type { Breakpoint } from "@/hooks/use-mobile"
import { resolveServerRailOverlayAction } from "./server-rail-actions"
import type { ShellFrameProps } from "../shell-frame-types"
import type { View } from "../shell-types"
import type { CommunityNavigationController } from "../use-community-navigation-controller"
import type { QueryClient } from "@tanstack/react-query"
import { useHomeRailAttentionProjection } from "@/lib/community-db/home-rail-projection"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { useWorkbenchRailBadge } from "@/lib/community-db/work-thread-attention"

import { communityServerLandingHref, useCommunityRailHrefs } from "./use-community-rail-hrefs"

type Options = Pick<
  ShellFrameProps,
  | "view"
  | "activeServerId"
  | "onOpenActiveServerSettings"
  | "onOpenActiveServerInvite"
  | "onOpenActiveServerNotifications"
> & {
  navigation: CommunityNavigationController
  queryClient: QueryClient
  breakpoint: Breakpoint
  projectedView?: View
  projectedActiveServerId: string | undefined
  accountId?: string
}

export function useShellRailController({
  navigation,
  queryClient,
  breakpoint,
  view,
  projectedView = view,
  activeServerId,
  projectedActiveServerId,
  onOpenActiveServerSettings,
  onOpenActiveServerInvite,
  onOpenActiveServerNotifications,
  accountId,
}: Options) {
  const communityDb = useOptionalCommunityDbRegistry()
  const origin = useCommunityMutationOrigin()
  const serversQuery = useServers()
  const foldersQuery = useFolders()
  const homeAttention = useHomeRailAttentionProjection()
  const workbenchBadge = useWorkbenchRailBadge()
  const servers = serversQuery.servers
  const folders = foldersQuery.folders
  const hasLiveServers = servers.length > 0 || serversQuery.data !== undefined || !accountId
  const viewOwner = useCreateAtom({ active: false, generation: 0, navigation: null as CommunityNavigationController | null })
  useLayoutEffect(() => {
    viewOwner.set((state) => ({ ...state, active: true, generation: state.generation + 1 }))
    return () => viewOwner.set((state) => ({ ...state, active: false, generation: state.generation + 1 }))
  }, [communityDb, viewOwner])
  useLayoutEffect(() => { viewOwner.set((state) => ({ ...state, navigation })) }, [navigation, viewOwner])
  const viewCurrent = useCallback((generation: number) => viewOwner.get().active && viewOwner.get().generation === generation
    && !!communityDb?.runtime.lifecycle.get().active && getCommunityDbRegistry(queryClient) === communityDb, [communityDb, queryClient, viewOwner])
  const captureOperation = useCallback(() => {
    const generation = viewOwner.get().generation
    const token = origin.begin().token
    const authentication = communityDb!.authenticationView.get()
    const intentCurrent = navigation.captureIntent()
    const assertAccount = () => {
      origin.assertOwner(token)
      const current = communityDb!.authenticationView.get()
      if (!viewCurrent(generation) || !current.active || current.generation !== authentication.generation) {
        throw new DOMException("Retired rail account", "AbortError")
      }
    }
    const assertUi = () => {
      assertAccount()
      if (!intentCurrent()) throw new DOMException("Retired rail intent", "AbortError")
    }
    return { assertAccount, assertUi }
  }, [communityDb, navigation, origin, viewCurrent, viewOwner])
  const { mutateAsync: createServerAsync } = useCreateServer()
  const { mutate: leaveServerMutate } = useLeaveServer()
  const { mutate: uploadServerIconMutate } = useUploadServerIcon()
  const railServers = useMemo(
    () => servers
      .map((server) => ({ ...server, active: server.id === projectedActiveServerId })),
    [projectedActiveServerId, servers],
  )

  const { homeHref, threadsHref, serverHrefs } = useCommunityRailHrefs(servers, breakpoint)
  const serverDestination = useCallback((id: string) => {
    return communityServerLandingHref(communityDb, id, getLastChannel(id), breakpoint)
  }, [breakpoint, communityDb])
  const onServerNavigate = useCallback((id: string) => {
    markSwitch("server", id)
    navigation.push(serverDestination(id))
  }, [navigation, serverDestination])
  const homeDestination = useCallback(
    () => resolveCommunityLandingHref({ serverId: null, last: getLastMeLeaf(), breakpoint }),
    [breakpoint],
  )
  const onHome = useCallback(() => {
    navigation.push(homeDestination())
  }, [homeDestination, navigation])
  const threadsDestination = useCallback(
    () => resolveWorkThreadsLandingHref({ lastThreadId: getLastWorkThreadId(), breakpoint }),
    [breakpoint],
  )
  const onThreads = useCallback(() => {
    navigation.push(threadsDestination())
  }, [navigation, threadsDestination])
  const onOpenMachines = useCallback(() => {
    navigation.push("/c/me/machines")
  }, [navigation])
  const onCreateServer = useCallback(async (name: string, icon?: File) => {
    const generation = viewOwner.get().generation
    if (!viewCurrent(generation)) return
    const { assertAccount, assertUi } = captureOperation()
    try {
      assertAccount()
      const data = await createServerAsync({ name })
      assertUi()
      const newId = data.server.id
      toast(`Server "${name}" created`)
      if (icon) {
        uploadServerIconMutate(
          { serverId: newId, file: icon },
          { onError: (error) => toastApiError(error, "Server created, but the icon failed to upload", assertUi) },
        )
      }
      navigation.push(`/c/channels/${newId}`)
    } catch (error) {
      toastApiError(error, "Failed to create server", assertUi)
    }
  }, [captureOperation, createServerAsync, navigation, uploadServerIconMutate, viewOwner, viewCurrent])
  const onLeaveServer = useCallback((id: string) => {
    const generation = viewOwner.get().generation
    if (!viewCurrent(generation)) return
    const { assertAccount, assertUi } = captureOperation()
    try { assertAccount() } catch { return }
    markVoluntaryLeave(queryClient, id)
    leaveServerMutate(
      { serverId: id },
      {
        onSuccess: () => {
          try { assertAccount() } catch { return }
          try { assertUi(); toast("Left server") } catch {}
          const currentNavigation = viewOwner.get().navigation
          if (currentNavigation && communityServerId(currentNavigation.navigationPending
            ? currentNavigation.pendingHref ?? ""
            : currentNavigation.publishedHref) === id) {
            const remaining = readCommunityServerRailServers(communityDb!)
            currentNavigation.replace(pickPostEjectDestination(remaining, id))
          }
        },
        onError: (error) => {
          consumeVoluntaryLeave(queryClient, id)
          toastApiError(error, "Failed to leave server", assertUi)
        },
      },
    )
  }, [captureOperation, communityDb, leaveServerMutate, queryClient, viewCurrent, viewOwner])
  const onOpenSettings = useCallback((id?: string) => {
    if (!id) return
    const action = resolveServerRailOverlayAction({
      targetServerId: id,
      activeServerId,
      overlay: "settings",
      hasActiveOpener: !!onOpenActiveServerSettings,
      publishedHref: navigation.publishedHref,
    })
    if (action.kind === "open-active") onOpenActiveServerSettings?.()
    else navigation.push(action.href)
  }, [activeServerId, navigation, onOpenActiveServerSettings])
  const onOpenInvitePopover = useCallback((id?: string) => {
    if (!id) return
    const action = resolveServerRailOverlayAction({
      targetServerId: id,
      activeServerId,
      overlay: "invite",
      hasActiveOpener: !!onOpenActiveServerInvite,
      publishedHref: navigation.publishedHref,
    })
    if (action.kind === "open-active") onOpenActiveServerInvite?.()
    else navigation.push(action.href)
  }, [activeServerId, navigation, onOpenActiveServerInvite])
  const onOpenNotifications = useCallback((id?: string) => {
    if (!id) return
    const action = resolveServerRailOverlayAction({
      targetServerId: id,
      activeServerId,
      overlay: "notifications",
      hasActiveOpener: !!onOpenActiveServerNotifications,
      publishedHref: navigation.publishedHref,
    })
    if (action.kind === "open-active") onOpenActiveServerNotifications?.()
    else navigation.push(action.href)
  }, [activeServerId, navigation, onOpenActiveServerNotifications])
  const navigate = useCallback((serverId: string, channelId?: string, options?: { seq?: number }) => {
    markSwitch(channelId ? "channel" : "server", channelId ?? serverId)
    if (channelId) {
      const seq = options?.seq
      const seqQuery = typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 1 ? `?seq=${seq}` : ""
      navigation.push(`/c/channels/${serverId}/${channelId}${seqQuery}`)
      return
    }
    navigation.push(serverDestination(serverId))
  }, [navigation, serverDestination])

  const navigationKey = navigation.navigationPending ? navigation.pendingHref ?? navigation.publishedHref : navigation.publishedHref
  const serversLoading = serversQuery.isPending && servers.length === 0
  return {
    railProps: {
      servers: railServers,
      homeHref,
      homeUnread: homeAttention.unread,
      homeUnreadCount: homeAttention.count,
      threadsHref,
      serverHrefs,
      folders,
      topOrder: foldersQuery.topOrder,
      navigationKey,
      activeServerId: projectedActiveServerId,
      serversLoading,
      view: projectedView,
      workbenchUnreadCount: workbenchBadge.unreadCount,
      workbenchNeedsInputCount: workbenchBadge.needsInputCount,
      onHome,
      onThreads,
      onServerNavigate,
      onCreateServer,
      onLeaveServer: hasLiveServers ? onLeaveServer : undefined,
      onOpenSettings: hasLiveServers ? onOpenSettings : undefined,
      onOpenInvitePopover: hasLiveServers ? onOpenInvitePopover : undefined,
      onOpenNotifications: hasLiveServers ? onOpenNotifications : undefined,
    },
    onOpenMachines,
    navigate,
  }
}
