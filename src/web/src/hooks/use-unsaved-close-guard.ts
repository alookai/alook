"use client"

import { useCallback, useEffect, useState, type RefObject } from "react"
import { useAutoReloadBlocker } from "./use-auto-reload-blocker"

type CloseChangeDetails = {
  cancel?: () => void
  reason?: string
}

interface UseUnsavedCloseGuardOptions {
  dirty: boolean
  open?: boolean
  disabled?: boolean
  onClose: () => void
  onOpen?: () => void
  onOpenChangeRef?: RefObject<((nextOpen: boolean, details?: CloseChangeDetails) => void) | null>
}

interface UnsavedCloseGuard {
  confirmOpen: boolean
  requestClose: (details?: CloseChangeDetails) => void
  onOpenChange: (nextOpen: boolean, details?: CloseChangeDetails) => void
  confirmDiscard: () => void
  cancelDiscard: () => void
}

function cancelCloseDetails(details: unknown) {
  if (
    details &&
    typeof details === "object" &&
    "cancel" in details &&
    typeof (details as CloseChangeDetails).cancel === "function"
  ) {
    ;(details as CloseChangeDetails).cancel?.()
  }
}

export function useUnsavedCloseGuard({
  dirty,
  open = true,
  disabled = false,
  onClose,
  onOpen,
  onOpenChangeRef,
}: UseUnsavedCloseGuardOptions): UnsavedCloseGuard {
  const [state, setState] = useState({ open, pending: false })
  if (state.open !== open) {
    setState({ open, pending: false })
  }

  const guardActive = open && dirty && !disabled
  useAutoReloadBlocker(() => guardActive, guardActive)
  const confirmOpen = guardActive && state.open === open && state.pending

  const requestClose = useCallback(
    (details?: CloseChangeDetails) => {
      if (guardActive) {
        cancelCloseDetails(details)
        setState({ open, pending: true })
        return
      }
      setState({ open, pending: false })
      onClose()
    },
    [guardActive, onClose, open],
  )

  const onOpenChange = useCallback(
    (nextOpen: boolean, details?: CloseChangeDetails) => {
      if (nextOpen) {
        setState({ open: true, pending: false })
        onOpen?.()
        return
      }
      requestClose(details)
    },
    [onOpen, requestClose],
  )

  useEffect(() => {
    if (!onOpenChangeRef) return
    onOpenChangeRef.current = onOpenChange
    return () => {
      onOpenChangeRef.current = null
    }
  }, [onOpenChange, onOpenChangeRef])

  const confirmDiscard = useCallback(() => {
    setState({ open, pending: false })
    onClose()
  }, [onClose, open])

  const cancelDiscard = useCallback(() => {
    setState({ open, pending: false })
  }, [open])

  return {
    confirmOpen,
    requestClose,
    onOpenChange,
    confirmDiscard,
    cancelDiscard,
  }
}

export function useSyncUnsavedDirty(
  dirty: boolean,
  onDirtyChange?: (dirty: boolean) => void,
) {
  useAutoReloadBlocker(() => dirty, dirty)
  useEffect(() => {
    onDirtyChange?.(dirty)
    return () => {
      onDirtyChange?.(false)
    }
  }, [dirty, onDirtyChange])
}
