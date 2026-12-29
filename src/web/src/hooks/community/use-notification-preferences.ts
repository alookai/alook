"use client"

import * as m from "#paraglide/messages"
import type { NotificationPreferences } from "@alook/shared"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useRef } from "react"
import { webSdk } from "@/lib/alook-sdk"
import { toastApiError } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"

const NOTIFICATION_PREFERENCES_STALE_MS = 60_000

export function useNotificationPreferences(
  userId: string | null,
  initialNotifyBotMemoryUpdates?: boolean,
) {
  const isPreview = initialNotifyBotMemoryUpdates !== undefined
  const [previewEnabled, setPreviewEnabled] = useAtom(
    useCreateAtom(initialNotifyBotMemoryUpdates ?? true),
  )
  const inFlightRef = useRef(false)
  const queryClient = useQueryClient()
  const queryKey = communityKeys.notificationPreferences()

  const query = useQuery<NotificationPreferences>({
    queryKey,
    queryFn: ({ signal }) => webSdk.me.getNotificationPreferences({ signal }),
    enabled: Boolean(userId) && !isPreview,
    staleTime: NOTIFICATION_PREFERENCES_STALE_MS,
  })

  const mutation = useMutation<
    NotificationPreferences,
    Error,
    boolean,
    { previous: NotificationPreferences | undefined }
  >({
    mutationFn: (notifyBotMemoryUpdates) =>
      webSdk.me.updateNotificationPreferences({ notifyBotMemoryUpdates }),
    onMutate: async (notifyBotMemoryUpdates) => {
      await queryClient.cancelQueries({ queryKey, exact: true })
      const previous = queryClient.getQueryData<NotificationPreferences>(queryKey)
      queryClient.setQueryData<NotificationPreferences>(queryKey, {
        notifyBotMemoryUpdates,
      })
      return { previous }
    },
    onSuccess: (data) => {
      queryClient.setQueryData<NotificationPreferences>(queryKey, {
        notifyBotMemoryUpdates: data.notifyBotMemoryUpdates,
      })
    },
    onError: (error, _next, context) => {
      queryClient.setQueryData<NotificationPreferences | undefined>(
        queryKey,
        context?.previous,
      )
      toastApiError(error, m.community_settings_notifications_update_error())
    },
    onSettled: () => {
      inFlightRef.current = false
    },
  })

  const notifyBotMemoryUpdates = isPreview
    ? previewEnabled
    : (query.data?.notifyBotMemoryUpdates ?? true)

  const setNotifyBotMemoryUpdates = (next: boolean) => {
    if (isPreview) {
      setPreviewEnabled(next)
      return
    }
    if (!userId || inFlightRef.current) return
    inFlightRef.current = true
    mutation.mutate(next)
  }

  return {
    notifyBotMemoryUpdates,
    pending: !isPreview && mutation.isPending,
    setNotifyBotMemoryUpdates,
  }
}
