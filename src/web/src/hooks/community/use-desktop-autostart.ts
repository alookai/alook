"use client"

import * as m from "#paraglide/messages"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useEffect, useRef } from "react"
import { toastApiError } from "@/lib/api/client"
import { reportClientError } from "@/lib/client-errors"
import { formatTauriCommandError } from "@/lib/community/native-error-messages"
import {
  defaultDesktopAutostartController,
  type DesktopAutostartController,
  type DesktopAutostartStatus,
} from "@/lib/desktop-autostart"

const DESKTOP_AUTOSTART_QUERY_KEY = ["desktop", "autostart"] as const
const FOCUS_REFETCH_COOLDOWN_MS = 500

export function useDesktopAutostart({
  controller,
  initialStatus,
}: {
  controller?: DesktopAutostartController
  initialStatus?: DesktopAutostartStatus
} = {}) {
  const isPreview = initialStatus !== undefined && controller === undefined
  const activeController = controller ?? defaultDesktopAutostartController
  const [previewStatus, setPreviewStatus] = useAtom(
    useCreateAtom<DesktopAutostartStatus | undefined>(initialStatus),
  )
  const inFlightRef = useRef(false)
  const openingRef = useRef(false)
  const lastFocusRefetchAtRef = useRef(0)
  const queryClient = useQueryClient()
  const queryKey = DESKTOP_AUTOSTART_QUERY_KEY

  const query = useQuery<DesktopAutostartStatus>({
    queryKey,
    queryFn: () => activeController.getStatus(),
    enabled: !isPreview,
    initialData: !isPreview ? initialStatus : undefined,
    refetchOnMount: initialStatus === undefined,
    refetchOnWindowFocus: false,
    staleTime: 0,
    retry: false,
  })

  useEffect(() => {
    if (isPreview) return
    const handleFocusOrVisible = () => {
      if (document.visibilityState !== "visible" || inFlightRef.current) return
      const now = Date.now()
      if (now - lastFocusRefetchAtRef.current < FOCUS_REFETCH_COOLDOWN_MS) return
      lastFocusRefetchAtRef.current = now
      void queryClient.invalidateQueries({ queryKey, exact: true })
    }
    window.addEventListener("focus", handleFocusOrVisible)
    document.addEventListener("visibilitychange", handleFocusOrVisible)
    return () => {
      window.removeEventListener("focus", handleFocusOrVisible)
      document.removeEventListener("visibilitychange", handleFocusOrVisible)
    }
  }, [isPreview, queryClient, queryKey])

  const toggleMutation = useMutation<
    DesktopAutostartStatus,
    unknown,
    boolean,
    { previous: DesktopAutostartStatus | undefined }
  >({
    mutationFn: (enabled) => activeController.setEnabled(enabled),
    onMutate: async (enabled) => {
      await queryClient.cancelQueries({ queryKey, exact: true })
      const previous = queryClient.getQueryData<DesktopAutostartStatus>(queryKey)
      if (previous?.supported) {
        queryClient.setQueryData<DesktopAutostartStatus>(queryKey, {
          ...previous,
          enabled,
          disabledBySystem: enabled ? false : previous.disabledBySystem,
        })
      }
      return { previous }
    },
    onSuccess: (next) => {
      queryClient.setQueryData<DesktopAutostartStatus>(queryKey, next)
    },
    onError: (error, _next, context) => {
      queryClient.setQueryData<DesktopAutostartStatus | undefined>(
        queryKey,
        context?.previous,
      )
      reportClientError(error, {
        kind: "native_exception",
        boundary: "desktop_autostart_set_enabled",
        code: "autostart_toggle_failed",
      })
      toastApiError(null, formatTauriCommandError(error) ?? m.community_settings_startup_update_error())
    },
    onSettled: () => {
      inFlightRef.current = false
    },
  })

  const openSettingsMutation = useMutation<void, unknown, void>({
    mutationFn: () => activeController.openSystemSettings(),
    onError: (error) => {
      reportClientError(error, {
        kind: "native_exception",
        boundary: "desktop_autostart_open_settings",
        code: "autostart_open_settings_failed",
      })
      toastApiError(
        null,
        formatTauriCommandError(error) ?? m.community_settings_startup_open_settings_error(),
      )
    },
    onSettled: () => {
      openingRef.current = false
    },
  })

  const status = isPreview ? previewStatus : query.data

  const setEnabled = (next: boolean) => {
    if (!status?.supported) return
    if (isPreview) {
      setPreviewStatus({
        ...status,
        enabled: next,
        disabledBySystem: next ? false : status.disabledBySystem,
      })
      return
    }
    if (inFlightRef.current) return
    inFlightRef.current = true
    toggleMutation.mutate(next)
  }

  const openSystemSettings = () => {
    if (!status?.canOpenOsSettings || isPreview || openingRef.current) return
    openingRef.current = true
    openSettingsMutation.mutate()
  }

  return {
    status,
    loading: !isPreview && query.isPending && !status,
    pending: !isPreview && toggleMutation.isPending,
    openingSettings: !isPreview && openSettingsMutation.isPending,
    setEnabled,
    openSystemSettings,
  }
}
