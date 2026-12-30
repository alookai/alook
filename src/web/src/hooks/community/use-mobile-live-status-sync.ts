"use client"

import { useEffect, useMemo, useRef } from "react"
import { isMobile } from "@alook/shared"
import { useQuery } from "@tanstack/react-query"
import { useSelector } from "@tanstack/react-store"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { botsOptions } from "@/lib/community/bots/bots"
import {
  clearMobileLiveStatus,
  projectForegroundLiveStatusSnapshot,
  syncMobileLiveStatus,
} from "@/lib/community/notifications/mobile-live-status-sync"
import { mobileSystemNotificationCapabilitiesStore } from "@/lib/community/notifications/mobile-system-notification"
import { useCommunityWsSelector } from "@/stores/community/ws-store"
import { useActiveSessions } from "./use-active-sessions"
import { useBotTasks } from "./use-bot-tasks"

export function useMobileLiveStatusSync(viewerUserId: string | null | undefined): void {
  const mobileClient = isMobile()
  const liveStatusCapable = useSelector(
    mobileSystemNotificationCapabilitiesStore,
    (state) => state.liveStatusCapable,
  )
  const enabled = mobileClient && liveStatusCapable && Boolean(viewerUserId)
  const ws = useOptionalCommunityDbRegistry()?.runtime.ws
  const botsQuery = useQuery({ ...botsOptions(), enabled })
  const botRuntimeHydrated = useCommunityWsSelector(ws, (state) => state.botRuntimeHydrated, {
    enabled,
  })
  const hasBotTasks = useCommunityWsSelector(ws, (state) => state.hasBotTasks, { enabled })
  const activeSessions = useActiveSessions({ enabled })
  const botTasks = useBotTasks({ enabled })
  const hadViewerRef = useRef(false)

  const hasOwnedActiveBots = useMemo(
    () => (botsQuery.data?.bots ?? []).some((bot) => bot.isActive !== false),
    [botsQuery.data?.bots],
  )
  const isHydrated = Boolean(
    enabled
    && botsQuery.data !== undefined
    && (!ws || botRuntimeHydrated)
    && (!hasOwnedActiveBots || !hasBotTasks || botTasks.hasData),
  )

  const snapshot = useMemo(
    () => (
      isHydrated && viewerUserId
        ? projectForegroundLiveStatusSnapshot({
            viewerUserId,
            activeSessions,
            tasks: botTasks.tasks,
          })
        : undefined
    ),
    [isHydrated, viewerUserId, activeSessions, botTasks.tasks],
  )

  useEffect(() => {
    if (!mobileClient || !liveStatusCapable) return
    if (!viewerUserId) {
      if (hadViewerRef.current) {
        hadViewerRef.current = false
        void clearMobileLiveStatus()
      }
      return
    }
    hadViewerRef.current = true
    if (!snapshot) return
    void syncMobileLiveStatus(viewerUserId, snapshot)
  }, [mobileClient, liveStatusCapable, viewerUserId, snapshot])
}
