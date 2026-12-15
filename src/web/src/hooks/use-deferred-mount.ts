"use client"

import { useCallback, useEffect, useState, type RefObject } from "react"

export function useDeferredMount(defer: boolean, frames: 1 | 2 = 2) {
  const [mounted, setMounted] = useState(!defer)
  const [focusRequested, setFocusRequested] = useState(false)

  if (!defer && !mounted) {
    setMounted(true)
  }

  useEffect(() => {
    if (!defer || mounted) return
    let secondFrameId: number | null = null
    const firstFrameId = window.requestAnimationFrame(() => {
      if (frames === 1) {
        setMounted(true)
        return
      }
      secondFrameId = window.requestAnimationFrame(() => {
        secondFrameId = null
        setMounted(true)
      })
    })
    return () => {
      window.cancelAnimationFrame(firstFrameId)
      if (secondFrameId !== null) window.cancelAnimationFrame(secondFrameId)
    }
  }, [defer, frames, mounted])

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

export function useDeferredHandleReplay<THandle>(
  ready: boolean,
  handleRef: RefObject<THandle | null>,
  pendingRef: RefObject<Array<(handle: THandle) => void>>,
  readyRef: RefObject<boolean>,
) {
  useEffect(() => {
    readyRef.current = ready
    if (!ready) return
    const handle = handleRef.current
    if (!handle || pendingRef.current.length === 0) return
    const queued = pendingRef.current.splice(0)
    for (const action of queued) {
      action(handle)
    }
  }, [handleRef, pendingRef, ready, readyRef])

  useEffect(() => () => {
    readyRef.current = false
  }, [readyRef])
}
