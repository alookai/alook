"use client"

import { useCallback, useEffect, useState } from "react"

export function useDeferredMount(defer: boolean) {
  const [mounted, setMounted] = useState(!defer)
  const [focusRequested, setFocusRequested] = useState(false)

  if (!defer && !mounted) {
    setMounted(true)
  }

  useEffect(() => {
    if (!defer || mounted) return
    let secondFrameId: number | null = null
    const firstFrameId = window.requestAnimationFrame(() => {
      secondFrameId = window.requestAnimationFrame(() => {
        secondFrameId = null
        setMounted(true)
      })
    })
    return () => {
      window.cancelAnimationFrame(firstFrameId)
      if (secondFrameId !== null) window.cancelAnimationFrame(secondFrameId)
    }
  }, [defer, mounted])

  const activateNow = useCallback((requestFocus = false) => {
    if (requestFocus) setFocusRequested(true)
    setMounted(true)
  }, [])

  return {
    mounted: mounted || !defer,
    focusRequested,
    activateNow,
  }
}
