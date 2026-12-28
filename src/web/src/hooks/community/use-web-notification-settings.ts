"use client"

import { useCallback, useState, useSyncExternalStore } from "react"
import {
  disableWebNotifications,
  enableWebNotifications,
  getServerWebNotificationSettingsSnapshot,
  getWebNotificationSettingsSnapshot,
  subscribeWebNotificationSettings,
  type WebNotificationSettingsSnapshot,
} from "@/lib/community/notifications/web-system-notification"

export function useWebNotificationSettings(
  viewerUserId: string | null,
  initialSnapshot?: WebNotificationSettingsSnapshot,
) {
  const [pending, setPending] = useState(false)
  const subscribe = useCallback(
    (listener: () => void) =>
      initialSnapshot
        ? () => undefined
        : subscribeWebNotificationSettings(viewerUserId, listener),
    [initialSnapshot, viewerUserId],
  )
  const getSnapshot = useCallback(
    () => initialSnapshot ?? getWebNotificationSettingsSnapshot(viewerUserId),
    [initialSnapshot, viewerUserId],
  )
  const snapshot = useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => initialSnapshot ?? getServerWebNotificationSettingsSnapshot(),
  )

  const setEnabled = useCallback(
    async (checked: boolean) => {
      if (!viewerUserId || pending || initialSnapshot) return
      setPending(true)
      try {
        if (checked) {
          await enableWebNotifications(viewerUserId)
        } else {
          await disableWebNotifications(viewerUserId)
        }
      } finally {
        setPending(false)
      }
    },
    [initialSnapshot, pending, viewerUserId],
  )

  return { snapshot, pending, setEnabled }
}
