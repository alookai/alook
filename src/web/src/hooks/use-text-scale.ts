"use client"

import { useCallback, useSyncExternalStore } from "react"
import {
  TEXT_SCALE_CHANGE_EVENT,
  TEXT_SCALE_STORAGE_KEY,
  applyTextScaleToDocument,
  getCurrentTextScaleId,
  getTextScaleOptions,
  resolveTextScaleId,
  setTextScalePreference,
  type TextScaleId,
} from "@/lib/theme/text-scale"

function subscribeTextScale(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  const onStorage = (event: StorageEvent) => {
    if (event.key !== TEXT_SCALE_STORAGE_KEY) return
    applyTextScaleToDocument(resolveTextScaleId(event.newValue))
    onStoreChange()
  }
  window.addEventListener(TEXT_SCALE_CHANGE_EVENT, onStoreChange)
  window.addEventListener("storage", onStorage)
  return () => {
    window.removeEventListener(TEXT_SCALE_CHANGE_EVENT, onStoreChange)
    window.removeEventListener("storage", onStorage)
  }
}

function getServerTextScaleSnapshot(): TextScaleId {
  return "default"
}

export function useTextScale() {
  const scaleId = useSyncExternalStore(
    subscribeTextScale,
    getCurrentTextScaleId,
    getServerTextScaleSnapshot,
  )
  const setScaleId = useCallback((next: TextScaleId) => {
    setTextScalePreference(next)
  }, [])
  return { scaleId, setScaleId, options: getTextScaleOptions() }
}
