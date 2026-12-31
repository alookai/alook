"use client"

import { useEffect } from "react"
import {
  community_shell_tabs_workbench_moved,
} from "#paraglide/messages/community_shell_tabs_workbench_moved"
import { toast } from "sonner"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useCommunityRouter } from "@/contexts/community/module-route"
import { isRememberableMeLocation, setLastMeLocation } from "@/lib/community/navigation/last-me-location"
import { commitLastCommunityRoute } from "@/lib/community/navigation/last-community-route"

export function useMeRouteMemory(pathname: string, active: boolean) {
  const currentUser = useCurrentUser()
  useEffect(() => {
    if (!active) return
    if (!["/c/me/friends", "/c/me/machines", "/c/me/bots", "/c/me/privacy", "/c/me/schedule"].includes(pathname)
      || !isRememberableMeLocation(pathname)) return
    setLastMeLocation(pathname)
    commitLastCommunityRoute(currentUser.id, pathname)
  }, [active, currentUser.id, pathname])
}

export function useLegacyWorkRedirect(active: boolean) {
  const router = useCommunityRouter()
  useEffect(() => {
    if (!active) return
    toast.info(community_shell_tabs_workbench_moved(), { id: "legacy-work-redirect" })
    router.replace("/c/me/bots")
  }, [active, router])
}
