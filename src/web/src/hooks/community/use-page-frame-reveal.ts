"use client"

import { useCallback, useEffect, useRef, useState } from "react"

const FRAME_REVEAL_FALLBACK_MS = 6_000

export function usePageFrameReveal(open: boolean, frameKey: string | null, onReveal?: (outcome: "ok" | "timeout") => void) {
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  const revealedRef = useRef<string | null>(null)
  const reveal = useCallback((key: string, outcome: "ok" | "timeout") => {
    if (revealedRef.current === key) return
    revealedRef.current = key
    setLoadedKey(key)
    onReveal?.(outcome)
  }, [onReveal])
  useEffect(() => {
    if (!open || !frameKey || loadedKey === frameKey) return
    const timer = window.setTimeout(() => reveal(frameKey, "timeout"), FRAME_REVEAL_FALLBACK_MS)
    return () => window.clearTimeout(timer)
  }, [open, frameKey, loadedKey, reveal])
  const markLoaded = useCallback(() => { if (frameKey) reveal(frameKey, "ok") }, [frameKey, reveal])
  const reset = useCallback(() => { revealedRef.current = null; setLoadedKey(null) }, [])
  return { visible: Boolean(frameKey && loadedKey === frameKey), markLoaded, reset }
}
