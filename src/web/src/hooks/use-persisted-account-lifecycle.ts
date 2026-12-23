"use client"

import { useEffect } from "react"
import { useSelector } from "@tanstack/react-store"
import { recordClientErrorBreadcrumb } from "@/lib/client-errors"
import { CACHE_INVALIDATION_STORAGE_KEY, cacheInvalidation } from "@/lib/persisted-account-store"

import type { PersisterRetirementStatus } from "@/lib/query-persister"

type PersistedLifecycleHandle = {
  isCurrent: (options?: { fallbackOnTimeout?: boolean }) => Promise<boolean>
  getRetirementStatus?: (options?: { fallbackOnTimeout?: boolean }) => Promise<PersisterRetirementStatus>
  flushPendingPersist?: () => Promise<void>
}

export function usePersistedAccountLifecycle(
  persister: PersistedLifecycleHandle,
  onRetired: (reason?: Exclude<PersisterRetirementStatus, "current">) => void,
) {
  const version = useSelector(cacheInvalidation, (state) => state)
  useEffect(() => {
    let active = true
    const check = async () => {
      try {
        const status: PersisterRetirementStatus = persister.getRetirementStatus
          ? await persister.getRetirementStatus({ fallbackOnTimeout: true })
          : (await persister.isCurrent({ fallbackOnTimeout: true }) ? "current" : "device")
        if (status !== "current" && active) onRetired(status)
      } catch {}
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === CACHE_INVALIDATION_STORAGE_KEY || event.key === null) void check()
    }
    const onResume = () => {
      if (document.visibilityState === "hidden") return
      recordClientErrorBreadcrumb("idb:resume")
      void check()
    }
    const onHide = () => {
      if (document.visibilityState !== "hidden") return
      recordClientErrorBreadcrumb("idb:flush")
      void persister.flushPendingPersist?.().catch(() => undefined)
    }
    const onPageHide = () => {
      recordClientErrorBreadcrumb("idb:flush")
      void persister.flushPendingPersist?.().catch(() => undefined)
    }
    void check()
    window.addEventListener("storage", onStorage)
    window.addEventListener("pageshow", onResume)
    window.addEventListener("pagehide", onPageHide)
    window.addEventListener("focus", onResume)
    document.addEventListener("visibilitychange", onResume)
    document.addEventListener("visibilitychange", onHide)
    return () => {
      active = false
      window.removeEventListener("storage", onStorage)
      window.removeEventListener("pageshow", onResume)
      window.removeEventListener("pagehide", onPageHide)
      window.removeEventListener("focus", onResume)
      document.removeEventListener("visibilitychange", onResume)
      document.removeEventListener("visibilitychange", onHide)
    }
  }, [onRetired, persister, version])
}
