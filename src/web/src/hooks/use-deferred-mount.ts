"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"

export function useDeferredMount(defer: boolean) {
  const [mounted, setMounted] = useState(!defer)
  const [focusRequested, setFocusRequested] = useState(false)

  if (!defer && !mounted) {
    setMounted(true)
  }

  useEffect(() => {
    if (!defer || mounted) return
    let secondFrameId: number | null = null
    let postFrameTimer: ReturnType<typeof setTimeout> | null = null
    const firstFrameId = window.requestAnimationFrame(() => {
      secondFrameId = window.requestAnimationFrame(() => {
        secondFrameId = null
        // Yield out of rAF into a post-frame macrotask so mounting heavy
        // editors (ProseMirror DOMObserver/Selection reads) runs after
        // Chromium finishes painting the frame with 0 dirty styles.
        postFrameTimer = setTimeout(() => {
          postFrameTimer = null
          setMounted(true)
        }, 0)
      })
    })
    return () => {
      window.cancelAnimationFrame(firstFrameId)
      if (secondFrameId !== null) window.cancelAnimationFrame(secondFrameId)
      if (postFrameTimer !== null) clearTimeout(postFrameTimer)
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

// Stagger removing content-visibility:hidden from secondary mobile chrome
// (rail + UserBar) by one animation frame when returning from mobile detail ->
// list so sidebar and chrome never trigger a >50% single-frame style recalc.
export function useDeferredMobileChromeReveal(isMobileDetail: boolean, isMobileList: boolean) {
  const [hiddenDuringReveal, setHiddenDuringReveal] = useState(isMobileDetail)
  if (isMobileDetail && !hiddenDuringReveal) {
    setHiddenDuringReveal(true)
  }
  useEffect(() => {
    if (isMobileDetail || !hiddenDuringReveal) return
    const frameId = window.requestAnimationFrame(() => setHiddenDuringReveal(false))
    return () => window.cancelAnimationFrame(frameId)
  }, [hiddenDuringReveal, isMobileDetail])
  return isMobileDetail || (isMobileList && hiddenDuringReveal)
}

// Progressively hydrate below-the-fold list rows in small animation-frame
// chunks so Spotlight open and fuzzy-filter keystrokes stay under 25% recalc.
export function useProgressiveRenderLimit(
  query: string,
  totalCount: number,
  initialLimit: number,
  settledLimit: number,
  step: number,
  minVisible: number,
) {
  const [state, setState] = useState({ query, limit: initialLimit })
  const baseLimit = state.query === query ? state.limit : initialLimit
  const effectiveLimit = Math.min(totalCount, Math.max(baseLimit, minVisible))

  useEffect(() => {
    const target = Math.min(totalCount, settledLimit)
    if (effectiveLimit >= target) return
    const frameId = window.requestAnimationFrame(() => {
      setState((current) => {
        const currentLimit = current.query === query ? current.limit : initialLimit
        if (currentLimit >= target) return current
        return { query, limit: Math.min(target, currentLimit + step) }
      })
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [effectiveLimit, initialLimit, query, settledLimit, step, totalCount])

  const expandBy = useCallback((delta: number) => {
    setState({ query, limit: Math.min(totalCount, effectiveLimit + delta) })
  }, [effectiveLimit, query, totalCount])

  return { effectiveLimit, expandBy }
}

// Invoke a cleanup/reset callback whenever a stable scope key changes while
// keeping the component tree mounted across warm channel switches.
export function useOnScopeChange(scopeKey: string, onReset: () => void) {
  const prevScopeRef = useRef(scopeKey)
  const onResetRef = useRef(onReset)
  useLayoutEffect(() => {
    onResetRef.current = onReset
  }, [onReset])
  useLayoutEffect(() => {
    if (prevScopeRef.current === scopeKey) return
    prevScopeRef.current = scopeKey
    onResetRef.current()
  }, [scopeKey])
}

// Keep compact virtualizers (such as side thread panels) bounded to a small
// anchor window on frame 0 and step upward across two animation frames (2 -> 6
// -> full viewport + overscan) so neither frame 0 nor frame 1 spikes recalc.
const COMPACT_INITIAL_STEPS = [2, 6] as const

export function useCompactInitialWindow(enabled: boolean, scopeKey: string): number | null {
  const [state, setState] = useState<{ scopeKey: string; step: number }>({
    scopeKey,
    step: enabled ? 0 : COMPACT_INITIAL_STEPS.length,
  })
  const step = !enabled ? COMPACT_INITIAL_STEPS.length : state.scopeKey === scopeKey ? state.step : 0
  const limit = step < COMPACT_INITIAL_STEPS.length ? COMPACT_INITIAL_STEPS[step]! : null
  useEffect(() => {
    if (limit === null) return
    const frameId = window.requestAnimationFrame(() => {
      setState((current) => ({
        scopeKey,
        step: current.scopeKey === scopeKey ? current.step + 1 : 1,
      }))
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [limit, scopeKey])
  return limit
}

// Scroll a progressively materialized option into view on the next frame when
// keyboard navigation wraps past the initially rendered window.
export function useDeferredOptionScroll(
  optionNodesRef: RefObject<Map<string, HTMLElement>>,
) {
  const frameRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (frameRef.current !== null) {
      window.cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
  }, [])
  return useCallback((id: string) => {
    if (frameRef.current !== null) {
      window.cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
    const immediate = optionNodesRef.current.get(id)
    if (immediate) {
      immediate.scrollIntoView?.({ block: "nearest" })
      return
    }
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null
      optionNodesRef.current.get(id)?.scrollIntoView?.({ block: "nearest" })
    })
  }, [optionNodesRef])
}
