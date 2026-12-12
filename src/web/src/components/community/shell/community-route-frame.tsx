"use client"

import { useCallback, useLayoutEffect, useMemo, type ReactNode } from "react"
import { usePathname, useSearchParams } from "next/navigation"
import { useQueryClient } from "@tanstack/react-query"
import { useCurrentUser } from "@/contexts/community/current-user"
import { getCommunityRuntime } from "@/stores/community/runtime"
import { communityServerId, resolveCommunityModulePlan } from "@/lib/community/navigation/community-route"
import { createOwnerServerDeleteRouteToken } from "@/lib/community/channels/eject-server"
import { ShellFrame } from "./shell-frame"

export function CommunityRouteFrame({ sidebar, children }: {
  sidebar: ReactNode
  children: ReactNode
}) {
  const pathname = usePathname()
  const search = useSearchParams().toString()
  const frameHref = `${pathname}${search ? `?${search}` : ""}`
  const serverId = communityServerId(frameHref)
  const routePlan = resolveCommunityModulePlan(frameHref)
  const view = serverId
    ? "server"
    : routePlan.route === "me-threads" || routePlan.route === "me-thread-detail"
      ? "threads"
      : "dm"
  const queryClient = useQueryClient()
  const currentUser = useCurrentUser()
  const ownerDeleteRouteScope = useMemo(() => serverId ? {
    serverId,
    token: createOwnerServerDeleteRouteToken(queryClient),
  } : undefined, [queryClient, serverId])
  const renderSidebar = useCallback(() => sidebar, [sidebar])

  useLayoutEffect(() => {
    getCommunityRuntime(queryClient).ui.actions.setCurrentServerId(serverId)
  }, [queryClient, serverId])

  return (
    <ShellFrame
      key={currentUser.id}
      view={view}
      activeServerId={serverId ?? undefined}
      frameHref={frameHref}
      sidebar={renderSidebar}
      ownerDeleteRouteScope={ownerDeleteRouteScope}
    >
      {children}
    </ShellFrame>
  )
}
