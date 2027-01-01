"use client"

import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react"
import { useLatestRef } from "./use-latest-ref"

const activeModalTokens = new Set<symbol>()
const listeners = new Set<() => void>()
let modalOverlayOpenEpoch = 0

function notifyListeners() {
  for (const listener of listeners) {
    listener()
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getModalOverlayOpenEpoch(): number {
  return modalOverlayOpenEpoch
}

function registerModalToken(token: symbol) {
  if (activeModalTokens.has(token)) return
  activeModalTokens.add(token)
  modalOverlayOpenEpoch += 1
  notifyListeners()
}

function unregisterModalToken(token: symbol) {
  if (!activeModalTokens.delete(token)) return
  notifyListeners()
}

export function hasOpenModalOverlay(): boolean {
  return activeModalTokens.size > 0
}

export function useRegisterModalOverlay(active: boolean) {
  const tokenRef = useRef<symbol | null>(null)
  useLayoutEffect(() => {
    if (!active) return
    const token = tokenRef.current ?? Symbol("modal-overlay")
    tokenRef.current = token
    registerModalToken(token)
    return () => {
      unregisterModalToken(token)
    }
  }, [active])
}

export function useModalOverlayOpenEpoch(): number {
  return useSyncExternalStore(subscribe, getModalOverlayOpenEpoch, getModalOverlayOpenEpoch)
}

export function useOnModalOverlayOpen(enabled: boolean, onOpen: () => void) {
  const epoch = useModalOverlayOpenEpoch()
  const onOpenRef = useLatestRef(onOpen)
  const lastEpochRef = useRef(epoch)

  useEffect(() => {
    if (epoch === lastEpochRef.current) return
    // Always sync lastEpochRef even while disabled so re-enabling after a
    // child preview closes does not fire a stale collapse.
    lastEpochRef.current = epoch
    if (!enabled) return
    onOpenRef.current()
  }, [enabled, epoch, onOpenRef])
}
