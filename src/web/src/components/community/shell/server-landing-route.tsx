"use client"

import { community_channels_create_channel } from "#paraglide/messages/community_channels_create_channel"
import {
  community_shell_server_empty_admin_desc,
} from "#paraglide/messages/community_shell_server_empty_admin_desc"
import {
  community_channels_empty_member_desc,
} from "#paraglide/messages/community_channels_empty_member_desc"
import {
  community_shell_sidebar_channel_create_failed,
} from "#paraglide/messages/community_shell_sidebar_channel_create_failed"
import { community_shell_server_no_channels } from "#paraglide/messages/community_shell_server_no_channels"
import { overlayLoad } from "@/lib/overlay-load"
import { createElement, useCallback, useEffect, useRef, useState } from "react"
import { canManageServer } from "@alook/shared/utils/community-roles"
import { Hash, Plus } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { EmptyState } from "../empty-state"
import { useCommunityServerRoute } from "@/components/community/shell/community-route-context"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useCommunityModuleLocation } from "@/contexts/community/module-route"
import { CommunityPendingFrame } from "./community-pending-frame"
import { channelHref, serverRootHref } from "@/lib/community/navigation/community-route"
import { useCreateChannel } from "@/hooks/community/mutations"
import {
  trackEmptyStateCtaClick,
  useTrackEmptyStateShown,
} from "@/hooks/community/use-empty-state-telemetry"
import { useServer, useViewerServerRole } from "@/hooks/community/use-servers"
import { useBreakpoint } from "@/hooks/use-mobile"
import { toastApiError } from "@/lib/api/client"
import { getLastChannel, resolveCommunityLandingHref } from "@/lib/community/navigation/last-channel"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"

const createChannelDialogLazy = createPreloadableLazy(
  () => import("./shell-overlays-bundle").then((module) => module.CreateChannelDialog),
)

export default function ServerDefaultPage() {
  const { serverId } = useCommunityServerRoute()
  const { router, searchParams } = useCommunityModuleLocation()
  const currentUser = useCurrentUser()
  const { server: currentServer } = useServer(serverId)
  const role = useViewerServerRole(serverId, currentUser.id)
  const isAdmin = canManageServer(role)
  const createChannelMut = useCreateChannel()
  const breakpoint = useBreakpoint()
  const replacingHrefRef = useRef<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const closeCreate = useCallback(() => setCreateOpen(false), [])

  useEffect(() => {
    if (breakpoint !== "desktop" || !currentServer) return
    const allChannels = currentServer.categories.flatMap((cat) => cat.channels)
    // Restore one remembered channel id, or use the first top-level channel
    // when there is no valid memory.
    const target = resolveCommunityLandingHref({
      serverId,
      channelIds: allChannels.filter((channel) => !channel.pending).map((channel) => channel.id),
      last: getLastChannel(serverId),
      breakpoint,
    })
    if (target !== `/c/channels/${encodeURIComponent(serverId)}`) {
      const search = searchParams.toString()
      const href = `${target}${search ? `?${search}` : ""}`
      if (replacingHrefRef.current === href) return
      replacingHrefRef.current = href
      router.replace(href)
    }
  }, [breakpoint, currentServer, serverId, router, searchParams])

  const allChannels = currentServer?.categories.flatMap((cat) => cat.channels) ?? []
  useTrackEmptyStateShown(
    "text_channel",
    "no_channels",
    breakpoint === "desktop" && Boolean(currentServer) && allChannels.length === 0,
  )
  if (breakpoint !== "desktop") return null

  if (currentServer && allChannels.length === 0) {
    const defaultCategoryId = currentServer.categories.find((cat) => cat.name === "")?.id ?? ""
    return (
      <>
        <EmptyState
          icon={Hash}
          label={community_shell_server_no_channels()}
          description={
            isAdmin
              ? community_shell_server_empty_admin_desc()
              : community_channels_empty_member_desc()
          }
          action={
            isAdmin ? (
              <Button
                type="button"
                size="lg"
                className="gap-1.5"
                onClick={() => {
                  trackEmptyStateCtaClick("text_channel", "no_channels", "create_channel")
                  setCreateOpen(true)
                }}
              >
                <Plus aria-hidden="true" className="size-4" />
                {community_channels_create_channel()}
              </Button>
            ) : undefined
          }
        />
        {createOpen && isAdmin && createElement(createChannelDialogLazy.Component, {
          loadControl: overlayLoad(closeCreate),
          category: "",
          serverDefaultNotificationLevel: currentServer.defaultNotificationLevel,
          canEditPostingPolicy: true,
          onClose: closeCreate,
          onCreate: (ch) => {
            void createChannelMut
              .mutateAsync({
                serverId,
                categoryId: defaultCategoryId,
                name: ch.name,
                type: ch.type,
                postingPolicy: ch.postingPolicy,
                botDefaultPermission: ch.botDefaultPermission,
                defaultNotificationLevel: ch.defaultNotificationLevel,
              })
              .then((res) => {
                router.replace(channelHref(serverId, res.channel.id))
              })
              .catch((error) => {
                toastApiError(error, community_shell_sidebar_channel_create_failed())
              })
          },
        })}
      </>
    )
  }

  const root = serverRootHref(serverId)
  const search = searchParams.toString()
  return <CommunityPendingFrame href={`${root}${search ? `?${search}` : ""}`} />
}
