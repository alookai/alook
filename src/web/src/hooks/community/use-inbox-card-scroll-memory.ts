"use client"

import { useCallback, useLayoutEffect, useRef, type UIEvent } from "react"

export function useInboxCardScrollMemory({
  active,
  getSavedOffset,
  onSaveOffset,
}: {
  active: boolean
  getSavedOffset?: () => number
  onSaveOffset?: (scrollTop: number) => void
}) {
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const getSavedRef = useRef(getSavedOffset)
  const onSaveRef = useRef(onSaveOffset)
  const restoredRef = useRef(false)
  const userScrolledRef = useRef(false)
  const programmaticScrollTopRef = useRef<number | null>(null)

  useLayoutEffect(() => {
    getSavedRef.current = getSavedOffset
    onSaveRef.current = onSaveOffset
  }, [getSavedOffset, onSaveOffset])

  useLayoutEffect(() => {
    if (!active) {
      restoredRef.current = false
      userScrolledRef.current = false
      programmaticScrollTopRef.current = null
      return
    }
    if (restoredRef.current) return
    const viewport = viewportRef.current
    if (!viewport) return
    const saved = getSavedRef.current?.() ?? 0
    if (saved <= 0) {
      restoredRef.current = true
      return
    }

    const tryRestore = () => {
      if (userScrolledRef.current) {
        restoredRef.current = true
        return true
      }
      const maxScroll = viewport.scrollHeight - viewport.clientHeight
      if (maxScroll <= 0) return false
      const target = Math.min(saved, maxScroll)
      if (Math.abs(viewport.scrollTop - target) > 0.5) {
        programmaticScrollTopRef.current = target
        viewport.scrollTop = target
        programmaticScrollTopRef.current = viewport.scrollTop
      }
      if (maxScroll >= saved - 2) {
        restoredRef.current = true
        return true
      }
      return false
    }

    if (tryRestore()) return
    const content = viewport.firstElementChild
    if (!content || typeof ResizeObserver === "undefined") {
      restoredRef.current = true
      return
    }
    const observer = new ResizeObserver(() => {
      if (tryRestore()) observer.disconnect()
    })
    observer.observe(content)
    return () => {
      observer.disconnect()
    }
  }, [active])

  const handleScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const viewport = event.currentTarget
    if (viewport.clientHeight <= 0 || viewport.scrollHeight <= viewport.clientHeight) return
    const scrollTop = viewport.scrollTop
    const programmatic = programmaticScrollTopRef.current
    if (programmatic !== null && Math.abs(scrollTop - programmatic) <= 2) {
      programmaticScrollTopRef.current = null
      return
    }
    programmaticScrollTopRef.current = null
    if (!active && scrollTop === 0) return
    if (!restoredRef.current && scrollTop > 0) {
      userScrolledRef.current = true
      restoredRef.current = true
    }
    if (restoredRef.current) {
      onSaveRef.current?.(scrollTop)
    }
  }, [active])

  return { viewportRef, handleScroll }
}
