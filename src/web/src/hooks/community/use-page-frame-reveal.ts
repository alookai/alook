"use client"

import { useCallback, useEffect, useState } from "react"

const FRAME_REVEAL_FALLBACK_MS = 6_000

export function usePageFrameReveal(open: boolean, frameKey: string | null) {
  const [loadedKey, setLoadedKey] = useState<string | null>(null)

  useEffect(() => {
    if (!open || !frameKey || loadedKey === frameKey) return
    const timer = window.setTimeout(() => setLoadedKey(frameKey), FRAME_REVEAL_FALLBACK_MS)
    return () => window.clearTimeout(timer)
  }, [open, frameKey, loadedKey])

  const markLoaded = useCallback(() => {
    if (frameKey) setLoadedKey(frameKey)
  }, [frameKey])

  const reset = useCallback(() => {
    setLoadedKey(null)
  }, [])

  return {
    visible: Boolean(frameKey && loadedKey === frameKey),
    markLoaded,
    reset,
  }
}
