"use client"

import { createContext, useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { isImeConfirming } from "@/lib/ime"

export function useDeferredMount(defer: boolean, delayMs = 0, autoMount = true) {
  const [mounted, setMounted] = useState(!defer)
  const [focusRequested, setFocusRequested] = useState(false)

  if (!defer && !mounted) {
    setMounted(true)
  }

  useEffect(() => {
    if (!defer || mounted || !autoMount) return
    let secondFrameId: number | null = null
    let postFrameTimer: ReturnType<typeof setTimeout> | null = null
    const firstFrameId = window.requestAnimationFrame(() => {
      secondFrameId = window.requestAnimationFrame(() => {
        secondFrameId = null
        postFrameTimer = setTimeout(() => {
          postFrameTimer = null
          setMounted(true)
        }, delayMs)
      })
    })
    return () => {
      window.cancelAnimationFrame(firstFrameId)
      if (secondFrameId !== null) window.cancelAnimationFrame(secondFrameId)
      if (postFrameTimer !== null) clearTimeout(postFrameTimer)
    }
  }, [autoMount, defer, delayMs, mounted])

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
  onReady?: () => void,
) {
  useEffect(() => {
    readyRef.current = ready
    if (!ready) return
    const handle = handleRef.current
    if (handle && pendingRef.current.length > 0) {
      const queued = pendingRef.current.splice(0)
      for (const action of queued) action(handle)
    }
    onReady?.()
  }, [handleRef, onReady, pendingRef, ready, readyRef])

  useEffect(() => () => {
    readyRef.current = false
  }, [readyRef])
}

// Shared animation-frame stage stepper (0 -> 1 -> ... -> maxStage per scopeKey)
// used for warm-switch overscan deferral, compact thread-panel ramp-up, inbox
// deck hydration, and progressive 50KB document block reveal.
export function useAnimationFrameStage(
  scopeKey: unknown,
  maxStage: number,
  enabled = true,
  initialSettled = false,
): { stage: number; settleNow: () => void } {
  const [state, setState] = useState<{ scopeKey: unknown; stage: number }>(() => ({
    scopeKey,
    stage: !enabled || maxStage <= 0 || initialSettled ? maxStage : 0,
  }))
  const stage = !enabled || maxStage <= 0
    ? maxStage
    : state.scopeKey === scopeKey
      ? Math.min(state.stage, maxStage)
      : 0

  useEffect(() => {
    if (stage >= maxStage) return
    const next = stage + 1
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      queueMicrotask(() => setState({ scopeKey, stage: next }))
      return
    }
    const frameId = window.requestAnimationFrame(() => {
      setState({ scopeKey, stage: next })
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [maxStage, scopeKey, stage])

  const settleNow = useCallback(() => {
    setState({ scopeKey, stage: maxStage })
  }, [maxStage, scopeKey])

  return { stage, settleNow }
}

// Progressively hydrate below-the-fold Spotlight rows across animation frames.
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
        return currentLimit >= target ? current : { query, limit: Math.min(target, currentLimit + step) }
      })
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [effectiveLimit, initialLimit, query, settledLimit, step, totalCount])

  const expandBy = useCallback((delta: number) => {
    setState({ query, limit: Math.min(totalCount, effectiveLimit + delta) })
  }, [effectiveLimit, query, totalCount])

  return { effectiveLimit, expandBy }
}

export function useOnScopeChange(scopeKey: string, onReset: () => void) {
  const prevScopeRef = useRef(scopeKey)
  const onResetRef = useRef(onReset)
  useLayoutEffect(() => { onResetRef.current = onReset }, [onReset])
  useLayoutEffect(() => {
    if (prevScopeRef.current === scopeKey) return
    prevScopeRef.current = scopeKey
    onResetRef.current()
  }, [scopeKey])
}

export function useDeferredOptionScroll(optionNodesRef: RefObject<Map<string, HTMLElement>>) {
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

export const InboxDeckStaggerContext = createContext(false)

function readIsNarrowViewport(): boolean {
  return typeof window !== "undefined"
    && window.innerWidth > 0
    && window.innerWidth < 640
    && typeof window.matchMedia === "function"
    && window.matchMedia("(max-width: 639px)").matches
}

// Stagger mobile background rail/sidebar `inert` + `aria-hidden` in lockstep
// across frames on narrow viewports so list <-> detail never invalidates rail,
// sidebar, and main in one frame, while avoiding rapid-toggle flicker.
export function useStaggeredMobileBackground(isMobileDetail: boolean): {
  railHidden: boolean
  sidebarHidden: boolean
} {
  const [isNarrow, setIsNarrow] = useState(readIsNarrowViewport)
  const [state, setState] = useState({ rail: isMobileDetail, sidebar: isMobileDetail })
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return
    const mql = window.matchMedia("(max-width: 639px)")
    const update = () => setIsNarrow(readIsNarrowViewport())
    mql.addEventListener?.("change", update)
    return () => mql.removeEventListener?.("change", update)
  }, [])
  useEffect(() => {
    if (!isNarrow || (state.rail === isMobileDetail && state.sidebar === isMobileDetail)) return
    const frameId = window.requestAnimationFrame(() => {
      setState((cur) => {
        if (cur.rail !== isMobileDetail) return { ...cur, rail: isMobileDetail }
        if (cur.sidebar !== isMobileDetail) return { ...cur, sidebar: isMobileDetail }
        return cur
      })
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [isMobileDetail, isNarrow, state.rail, state.sidebar])
  return isNarrow
    ? { railHidden: state.rail, sidebarHidden: state.sidebar }
    : { railHidden: isMobileDetail, sidebarHidden: isMobileDetail }
}

// Synchronously captures printable keystrokes and Enter typed after clicking a
// deferred static composer shell before the lazy editor chunk finishes mounting.
export function useDeferredKeyCapture<THandle extends {
  restoreDraft: (text: string) => void
  insertTextAtCaret: (text: string) => void
  focusEditor: () => void
  submitNow: () => void
  isEmpty: () => boolean
}>(
  editorReadyRef: RefObject<boolean>,
  containerRef: RefObject<HTMLElement | null>,
  pendingActionsRef: RefObject<Array<(handle: THandle) => void>>,
  onQueued?: () => void,
) {
  const cleanupRef = useRef<(() => void) | null>(null)
  const detach = useCallback(() => {
    cleanupRef.current?.()
    cleanupRef.current = null
  }, [])

  const arm = useCallback(() => {
    if (editorReadyRef.current || cleanupRef.current || typeof window === "undefined") return
    const state = { text: "", cancelled: false }
    pendingActionsRef.current.push((handle) => {
      if (state.cancelled) return
      handle.focusEditor()
      if (!state.text) return
      if (handle.isEmpty()) {
        handle.restoreDraft(state.text)
        handle.focusEditor()
      } else {
        handle.insertTextAtCaret(state.text)
      }
    })
    onQueued?.()
    const isInsideComposer = (target: EventTarget | null) =>
      target instanceof Node
      && (
        Boolean(containerRef.current?.contains(target))
        || (target instanceof Element && Boolean(target.closest('[data-alook="composer"]')))
      )
    const handleExternalPointerDown = (event: PointerEvent) => {
      if (editorReadyRef.current) {
        detach()
        return
      }
      if (isInsideComposer(event.target)) return
      state.cancelled = true
      detach()
    }
    const handleExternalFocusIn = (event: FocusEvent) => {
      if (editorReadyRef.current) {
        detach()
        return
      }
      if (isInsideComposer(event.target)) return
      // Clicking a non-focusable deferred shell focuses its nearest focusable
      // ancestor (e.g. <main id="community-main-content" tabIndex={-1}>); do
      // not treat that ancestor focusin as leaving the composer.
      const composerNode = containerRef.current ?? document.querySelector('[data-alook="composer"]')
      if (event.target instanceof Node && composerNode && event.target.contains(composerNode)) {
        return
      }
      state.cancelled = true
      detach()
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (editorReadyRef.current) {
        detach()
        return
      }
      if (event.defaultPrevented || isImeConfirming(event) || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target
      if (
        target instanceof HTMLElement
        && (target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA")
      ) {
        return
      }
      if (event.key.length === 1) {
        event.preventDefault()
        state.text += event.key
      } else if (event.key === "Backspace" && state.text.length > 0) {
        event.preventDefault()
        state.text = state.text.slice(0, -1)
      } else if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault()
        pendingActionsRef.current.push((handle) => {
          if (!state.cancelled) handle.submitNow()
        })
        onQueued?.()
      }
    }
    window.addEventListener("keydown", handleKeyDown, true)
    window.addEventListener("pointerdown", handleExternalPointerDown, true)
    window.addEventListener("focusin", handleExternalFocusIn, true)
    cleanupRef.current = () => {
      window.removeEventListener("keydown", handleKeyDown, true)
      window.removeEventListener("pointerdown", handleExternalPointerDown, true)
      window.removeEventListener("focusin", handleExternalFocusIn, true)
    }
  }, [containerRef, detach, editorReadyRef, onQueued, pendingActionsRef])

  useEffect(() => detach, [detach])
  return { arm, detach }
}

export function useSyncBlockingFlag(
  blocking: boolean,
  onBlockingChange: (blocking: boolean) => void,
): void {
  useEffect(() => {
    onBlockingChange(blocking)
  }, [blocking, onBlockingChange])

  useEffect(() => () => {
    onBlockingChange(false)
  }, [onBlockingChange])
}
