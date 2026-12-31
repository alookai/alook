"use client"

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { isMobile, isTauri } from "@alook/shared"
import { useAutoReloadBlocker } from "@/hooks/use-auto-reload-blocker"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import {
  ackMobileShareIn,
  discardMobileShareIn,
  listenMobileShareIn,
  peekMobileShareIn,
  type ShareInBatch,
} from "@/lib/community/share-in/mobile-share-in"
import { releaseShareInLock } from "@/lib/service-worker/auto-reload-guard"
import { probeMobileTransferCapabilities, useTransferCapabilities } from "@/lib/transfer/capabilities"

export function useMobileShareInGate(accountId: string) {
  const capabilities = useTransferCapabilities()
  const registry = useOptionalCommunityDbRegistry()
  const subscribeAuth = useCallback(
    (listener: () => void) => {
      if (!registry) return () => undefined
      const sub = registry.authenticationBindings.subscribe(listener)
      return () => sub.unsubscribe()
    },
    [registry],
  )
  const onlineAccount = useSyncExternalStore(
    subscribeAuth,
    () => Boolean(registry?.isOnlineAccount()),
    () => false,
  )
  const [pendingBatch, setPendingBatch] = useState<ShareInBatch | null>(null)
  const peekInFlightRef = useRef(false)
  const rerunPeekRef = useRef(false)
  const handledBatchIdsRef = useRef(new Set<string>())
  const refreshRef = useRef<(() => Promise<void>) | null>(null)

  useAutoReloadBlocker(() => pendingBatch !== null)

  useEffect(() => {
    if (typeof window === "undefined" || !isTauri() || !isMobile()) {
      releaseShareInLock()
      return
    }
    if (!capabilities.shareIn) {
      let active = true
      void probeMobileTransferCapabilities()
        .then((caps) => {
          if (active && !caps.shareIn) releaseShareInLock()
        })
        .catch(() => {
          if (active) releaseShareInLock()
        })
      return () => {
        active = false
      }
    }
    if (!onlineAccount) return

    let disposed = false
    let unlisten: (() => void) | undefined

    const refresh = async () => {
      if (disposed) return
      if (peekInFlightRef.current) {
        rerunPeekRef.current = true
        return
      }
      peekInFlightRef.current = true
      try {
        do {
          rerunPeekRef.current = false
          const batch = await peekMobileShareIn().catch(() => null)
          if (disposed) return
          if (batch && !handledBatchIdsRef.current.has(batch.batchId)) {
            setPendingBatch((current) => (current?.batchId === batch.batchId ? current : batch))
          } else {
            setPendingBatch(null)
          }
          releaseShareInLock()
        } while (rerunPeekRef.current && !disposed)
      } finally {
        peekInFlightRef.current = false
      }
    }

    refreshRef.current = refresh

    const onVisibility = () => {
      if (document.visibilityState === "visible") void refresh()
    }
    document.addEventListener("visibilitychange", onVisibility)

    void listenMobileShareIn(() => {
      void refresh()
    })
      .then((stop) => {
        if (disposed) {
          stop()
          return
        }
        unlisten = stop
        void refresh()
      })
      .catch(() => {
        if (!disposed) releaseShareInLock()
      })

    return () => {
      disposed = true
      refreshRef.current = null
      document.removeEventListener("visibilitychange", onVisibility)
      unlisten?.()
      setPendingBatch(null)
      releaseShareInLock()
    }
  }, [accountId, capabilities.shareIn, onlineAccount])

  const completeBatch = useCallback(async (batchId: string) => {
    handledBatchIdsRef.current.add(batchId)
    setPendingBatch((current) => (current?.batchId === batchId ? null : current))
    await ackMobileShareIn(batchId).catch(() => undefined)
    void refreshRef.current?.()
  }, [])

  const discardBatch = useCallback(async (batchId: string) => {
    handledBatchIdsRef.current.add(batchId)
    setPendingBatch((current) => (current?.batchId === batchId ? null : current))
    await discardMobileShareIn(batchId).catch(() => undefined)
    void refreshRef.current?.()
  }, [])

  return {
    pendingBatch,
    completeBatch,
    discardBatch,
  }
}
