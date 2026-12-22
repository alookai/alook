"use client"

import { useCallback, useSyncExternalStore } from "react"
import {
  MESSAGE_CHAIN_FOLD_CHANGE_EVENT,
  getMessageChainFoldEnabled,
  setMessageChainFoldEnabled,
  syncMessageChainFoldFromStorage,
} from "@/lib/community/messages/message-chain-fold-preference"

function subscribeMessageChainFold(onStoreChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return () => {}
  const onStorage = (event: StorageEvent) => {
    if (!syncMessageChainFoldFromStorage(event.key, event.newValue)) return
    onStoreChange()
  }
  window.addEventListener(MESSAGE_CHAIN_FOLD_CHANGE_EVENT, onStoreChange)
  window.addEventListener("storage", onStorage)
  return () => {
    window.removeEventListener(MESSAGE_CHAIN_FOLD_CHANGE_EVENT, onStoreChange)
    window.removeEventListener("storage", onStorage)
  }
}

const getServerSnapshot = () => true

export function useMessageChainFoldPreference(accountId?: string | null) {
  const enabled = useSyncExternalStore(
    subscribeMessageChainFold,
    () => getMessageChainFoldEnabled(accountId),
    getServerSnapshot,
  )
  const setEnabled = useCallback(
    (next: boolean) => {
      setMessageChainFoldEnabled(next, accountId)
    },
    [accountId],
  )
  return { enabled, setEnabled }
}
