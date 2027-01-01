"use client"

import * as m from "#paraglide/messages"
import { useCallback, useEffect, useRef } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { getErrorMessage } from "@/lib/api/client"
import { formatTauriCommandError } from "@/lib/community/native-error-messages"
import {
  defaultComputerPermissionsController,
  type ComputerPermissionKey,
  type ComputerPermissionsController,
  type ComputerPermissionsStatus,
} from "@/lib/computer-permissions"

const SILENT_POLL_COOLDOWN_MS = 500
const POST_OPEN_POLL_INTERVAL_MS = 1_500
const POST_OPEN_POLL_MAX_MS = 60_000
const AX_RESET_HINT_POLL_TICKS = 4

type RefreshSource = "init" | "manual" | "focus" | "poll"

export function useComputerPermissions({
  controller = defaultComputerPermissionsController,
  initialStatus,
  initialResetDialogOpen = false,
}: {
  controller?: ComputerPermissionsController
  initialStatus?: ComputerPermissionsStatus
  initialResetDialogOpen?: boolean
}) {
  const [status, setStatus] = useAtom(useCreateAtom<ComputerPermissionsStatus | null>(initialStatus ?? null))
  const [loading, setLoading] = useAtom(useCreateAtom(!initialStatus))
  const [refreshing, setRefreshing] = useAtom(useCreateAtom(false))
  const [openingKey, setOpeningKey] = useAtom(useCreateAtom<ComputerPermissionKey | null>(null))
  const [resetOpen, setResetOpen] = useAtom(useCreateAtom(initialResetDialogOpen))
  const [resetting, setResetting] = useAtom(useCreateAtom(false))
  const [error, setError] = useAtom(useCreateAtom<string | null>(null))
  const [notice, setNotice] = useAtom(useCreateAtom<string | null>(null))
  const [showAxResetHint, setShowAxResetHint] = useAtom(useCreateAtom(false))
  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)
  const openSeqRef = useRef(0)
  const inFlightRef = useRef(false)
  const openingRef = useRef(false)
  const resettingRef = useRef(false)
  const lastSilentPollAtRef = useRef(0)
  const openedKeyRef = useRef<ComputerPermissionKey | null>(null)
  const openedAccessibilityRef = useRef(false)
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const pollStartedAtRef = useRef(0)
  const pollTicksRef = useRef(0)

  const stopPostOpenPoll = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearInterval(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      stopPostOpenPoll()
    }
  }, [stopPostOpenPoll])

  const refresh = useCallback(async (opts?: {
    silent?: boolean
    bypassCooldown?: boolean
    source?: RefreshSource
  }) => {
    if (resettingRef.current || inFlightRef.current) return
    const source: RefreshSource = opts?.source ?? "manual"
    if (opts?.silent && !opts?.bypassCooldown) {
      const now = Date.now()
      if (now - lastSilentPollAtRef.current < SILENT_POLL_COOLDOWN_MS) return
      lastSilentPollAtRef.current = now
    }
    inFlightRef.current = true
    const seq = ++requestSeqRef.current
    if (!opts?.silent) setRefreshing(true)
    setError(null)
    try {
      const next = await controller.getStatus()
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setStatus(next)
      if (next.accessibility === "granted") {
        openedAccessibilityRef.current = false
        setShowAxResetHint(false)
      } else if (
        openedAccessibilityRef.current
        && (
          source === "focus"
          || source === "manual"
          || (source === "poll" && pollTicksRef.current >= AX_RESET_HINT_POLL_TICKS)
        )
      ) {
        setShowAxResetHint(true)
      }
      const opened = openedKeyRef.current
      const targetGranted =
        (opened === "accessibility" && next.accessibility === "granted")
        || (opened === "screen_recording" && next.screenRecording === "granted")
        || (next.accessibility === "granted" && next.screenRecording === "granted")
      if (targetGranted) {
        openedKeyRef.current = null
        stopPostOpenPoll()
      }
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setError(
        formatTauriCommandError(err)
          ?? getErrorMessage(err, m.community_settings_computer_use_check_error()),
      )
    } finally {
      inFlightRef.current = false
      if (mountedRef.current && requestSeqRef.current === seq) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [controller, setError, setLoading, setRefreshing, setShowAxResetHint, setStatus, stopPostOpenPoll])

  const startPostOpenPoll = useCallback(() => {
    stopPostOpenPoll()
    pollStartedAtRef.current = Date.now()
    pollTicksRef.current = 0
    pollTimerRef.current = setInterval(() => {
      if (!mountedRef.current || resettingRef.current) {
        stopPostOpenPoll()
        return
      }
      if (Date.now() - pollStartedAtRef.current >= POST_OPEN_POLL_MAX_MS) {
        stopPostOpenPoll()
        return
      }
      pollTicksRef.current += 1
      void refresh({ silent: true, bypassCooldown: true, source: "poll" })
    }, POST_OPEN_POLL_INTERVAL_MS)
  }, [refresh, stopPostOpenPoll])

  useEffect(() => {
    if (!initialStatus) {
      void refresh({ silent: true, bypassCooldown: true, source: "init" })
    }
  }, [initialStatus, refresh])

  useEffect(() => {
    const onFocusOrVisible = () => {
      if (document.visibilityState === "visible") {
        void refresh({ silent: true, source: "focus" })
      }
    }
    window.addEventListener("focus", onFocusOrVisible)
    document.addEventListener("visibilitychange", onFocusOrVisible)
    return () => {
      window.removeEventListener("focus", onFocusOrVisible)
      document.removeEventListener("visibilitychange", onFocusOrVisible)
    }
  }, [refresh])

  const openSystemSettings = useCallback(async (permission: ComputerPermissionKey) => {
    if (resettingRef.current || openingRef.current) return
    openingRef.current = true
    const seq = ++openSeqRef.current
    setError(null)
    setNotice(null)
    setOpeningKey(permission)
    try {
      await controller.openSystemSettings(permission)
      if (!mountedRef.current || resettingRef.current || openSeqRef.current !== seq) return
      openedKeyRef.current = permission
      if (permission === "accessibility") {
        openedAccessibilityRef.current = true
      }
      startPostOpenPoll()
    } catch (err) {
      if (!mountedRef.current || resettingRef.current || openSeqRef.current !== seq) return
      setError(
        formatTauriCommandError(err)
          ?? getErrorMessage(err, m.community_settings_startup_open_settings_error()),
      )
    } finally {
      if (openSeqRef.current === seq) {
        openingRef.current = false
        if (mountedRef.current) setOpeningKey(null)
      }
    }
  }, [controller, setError, setNotice, setOpeningKey, startPostOpenPoll])

  const confirmReset = useCallback(async () => {
    if (resettingRef.current) return
    resettingRef.current = true
    openSeqRef.current += 1
    openingRef.current = false
    setOpeningKey(null)
    stopPostOpenPoll()
    openedKeyRef.current = null
    openedAccessibilityRef.current = false
    setShowAxResetHint(false)
    requestSeqRef.current += 1
    setError(null)
    setNotice(null)
    setResetting(true)
    try {
      const next = await controller.resetPermissions()
      if (!mountedRef.current) return
      setStatus(next)
      setResetOpen(false)
      setNotice(m.community_settings_computer_use_reset_notice())
    } catch (err) {
      if (!mountedRef.current) return
      setError(
        formatTauriCommandError(err)
          ?? getErrorMessage(err, m.community_settings_computer_use_reset_error()),
      )
      setResetOpen(false)
    } finally {
      resettingRef.current = false
      if (mountedRef.current) setResetting(false)
    }
  }, [
    controller,
    setError,
    setNotice,
    setOpeningKey,
    setResetOpen,
    setResetting,
    setShowAxResetHint,
    setStatus,
    stopPostOpenPoll,
  ])

  return {
    status,
    loading,
    refreshing,
    openingKey,
    resetOpen,
    setResetOpen,
    resetting,
    error,
    notice,
    showAxResetHint,
    refresh,
    openSystemSettings,
    confirmReset,
  }
}
