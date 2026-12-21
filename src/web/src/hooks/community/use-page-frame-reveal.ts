"use client"

import { useCallback, useEffect, useRef, useState } from "react"

const FRAME_REVEAL_FALLBACK_MS = 6_000

export function usePageFrameReveal(open: boolean, frameKey: string | null, onReveal?: (outcome: "ok" | "timeout") => void) {
  const activeKey = open ? frameKey : null
  const [state, setState] = useState<{ activeKey: string | null; loadedKey: string | null }>({ activeKey, loadedKey: null })
  if (state.activeKey !== activeKey) setState({ activeKey, loadedKey: null })
  const loadedKey = state.activeKey === activeKey ? state.loadedKey : null
  const revealedRef = useRef<string | null>(null)
  const reveal = useCallback((key: string, outcome: "ok" | "timeout") => {
    if (revealedRef.current === key) return
    revealedRef.current = key
    setState({ activeKey: key, loadedKey: key })
    onReveal?.(outcome)
  }, [onReveal])
  useEffect(() => {
    if (!activeKey) { revealedRef.current = null; return }
    if (revealedRef.current !== null && revealedRef.current !== activeKey) revealedRef.current = null
    if (loadedKey === activeKey) return
    const timer = window.setTimeout(() => reveal(activeKey, "timeout"), FRAME_REVEAL_FALLBACK_MS)
    return () => window.clearTimeout(timer)
  }, [activeKey, loadedKey, reveal])
  const markLoaded = useCallback(() => { if (activeKey) reveal(activeKey, "ok") }, [activeKey, reveal])
  const reset = useCallback(() => { revealedRef.current = null; setState((s) => ({ ...s, loadedKey: null })) }, [])
  return { visible: Boolean(activeKey && loadedKey === activeKey), markLoaded, reset }
}
