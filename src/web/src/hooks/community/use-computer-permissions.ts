"use client"

import { useCallback, useEffect, useRef } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import {
  defaultComputerPermissionsController,
  type ComputerPermissionKey,
  type ComputerPermissionsController,
  type ComputerPermissionsStatus,
} from "@/lib/computer-permissions"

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
  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(async (opts?: { silent?: boolean }) => {
    const seq = ++requestSeqRef.current
    if (!opts?.silent) setRefreshing(true)
    setError(null)
    try {
      const next = await controller.getStatus()
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setStatus(next)
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : "Could not check macOS permissions right now.")
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [controller, setError, setLoading, setRefreshing, setStatus])

  useEffect(() => {
    if (!initialStatus) {
      void refresh({ silent: true })
    }
  }, [initialStatus, refresh])

  useEffect(() => {
    const onFocusOrVisible = () => {
      if (document.visibilityState === "visible") {
        void refresh({ silent: true })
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
    setError(null)
    setNotice(null)
    setOpeningKey(permission)
    try {
      await controller.openSystemSettings(permission)
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : "Could not open System Settings.")
    } finally {
      if (mountedRef.current) setOpeningKey(null)
    }
  }, [controller, setError, setNotice, setOpeningKey])

  const confirmReset = useCallback(async () => {
    const seq = ++requestSeqRef.current
    setError(null)
    setNotice(null)
    setResetting(true)
    try {
      const next = await controller.resetPermissions()
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setStatus(next)
      setResetOpen(false)
      setNotice("Permissions were reset. Open System Settings above to grant them again.")
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setError(err instanceof Error ? err.message : "Could not reset macOS permissions.")
      setResetOpen(false)
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) setResetting(false)
    }
  }, [controller, setError, setNotice, setResetOpen, setResetting, setStatus])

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
    refresh,
    openSystemSettings,
    confirmReset,
  }
}
