"use client"

import { useEffect, useMemo, useRef } from "react"
import { isDesktop, isMobile } from "@alook/shared"
import { useOptionalAttentionScopes } from "@/lib/community-db/projections"
import { projectNativeUnreadBadge } from "@/lib/community/channels/forum-sidebar"
import {
  clearNativeUnreadBadge,
  syncNativeUnreadBadge,
} from "@/lib/community/notifications/native-unread-badge"

export function useNativeUnreadBadge(viewerUserId: string | null | undefined): void {
  const nativeClient = isDesktop() || isMobile()
  const enabled = nativeClient && Boolean(viewerUserId)
  const attention = useOptionalAttentionScopes(enabled)
  const hadViewerRef = useRef(false)
  const badge = useMemo(
    () => (enabled && attention !== undefined ? projectNativeUnreadBadge(attention) : null),
    [enabled, attention],
  )
  const count = badge?.count ?? null
  const hasUnread = badge?.hasUnread ?? null

  useEffect(() => {
    if (!nativeClient) return
    if (!viewerUserId) {
      if (hadViewerRef.current) {
        hadViewerRef.current = false
        void clearNativeUnreadBadge()
      }
      return
    }
    hadViewerRef.current = true
    if (count === null || hasUnread === null) return
    void syncNativeUnreadBadge({ count, hasUnread })
  }, [nativeClient, viewerUserId, count, hasUnread])
}
