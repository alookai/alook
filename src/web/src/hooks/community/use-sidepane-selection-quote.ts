import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { isImeConfirming } from "@/lib/ime"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import {
  SELECTION_QUOTE_ATTR,
  type IframeSelectionReport,
  type MessageSelectionQuoteHost,
} from "@/lib/community/messages/message-selection-quote"
import {
  claimActiveSelectionQuoteOverlay,
  resolveSidepaneIframeSelectionQuote,
  resolveSidepaneQuoteTarget,
  resolveSidepaneSelectionQuote,
  subscribeSelectionQuoteExclusivity,
  type DesktopPaneQuoteSource,
  type ResolvedSidepaneSelectionQuote,
} from "@/lib/community/messages/sidepane-selection-quote"
import { useActiveSlotComposer } from "@/lib/community/messages/slot-composer"

const SELECTION_QUOTE_SELECTOR = `[${SELECTION_QUOTE_ATTR}]`
const IFRAME_BLUR_DISMISS_DELAY_MS = 250
const IFRAME_PILL_POINTER_UP_DISMISS_DELAY_MS = 150

type ActiveIframeSelectionSource = {
  frame: HTMLIFrameElement
  clearSelection: () => void
}

export type UseSidepaneSelectionQuoteOptions = {
  containerRef: RefObject<HTMLElement | null>
  boundaryRef?: RefObject<HTMLElement | null>
  active: boolean
  slotId: string | null
  quoteSource?: DesktopPaneQuoteSource | null
  hoverCapable: boolean
}

export function useSidepaneSelectionQuote({
  containerRef,
  boundaryRef,
  active,
  slotId,
  quoteSource,
  hoverCapable,
}: UseSidepaneSelectionQuoteOptions) {
  const registry = useOptionalCommunityDbRegistry()
  const activeComposer = useActiveSlotComposer(slotId)
  const target = useMemo(
    () => resolveSidepaneQuoteTarget({
      registry,
      quoteSource,
      activeChannelId: activeComposer?.channelId ?? null,
    }),
    [activeComposer?.channelId, quoteSource, registry],
  )
  const enabled = Boolean(active && activeComposer && target)

  const quoteAtom = useCreateAtom<ResolvedSidepaneSelectionQuote | null>(null)
  const [selectionQuote, setSelectionQuote] = useAtom(quoteAtom)
  const instanceIdRef = useRef<symbol>(Symbol("sidepane-selection-quote"))
  const pointerDownInsideRef = useRef(false)
  const activeIframeSourceRef = useRef<ActiveIframeSelectionSource | null>(null)
  const blurDismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pillPointerActiveRef = useRef(false)
  const pendingIframeDismissRef = useRef(false)

  const enabledRef = useLatestRef(enabled)
  const targetRef = useLatestRef(target)
  const activeComposerRef = useLatestRef(activeComposer)
  const hoverCapableRef = useLatestRef(hoverCapable)

  const clearBlurDismissTimer = useCallback(() => {
    if (blurDismissTimerRef.current !== null) {
      clearTimeout(blurDismissTimerRef.current)
      blurDismissTimerRef.current = null
    }
  }, [])

  const clearActiveIframeQuote = useCallback(() => {
    clearBlurDismissTimer()
    pillPointerActiveRef.current = false
    pendingIframeDismissRef.current = false
    if (activeIframeSourceRef.current !== null) {
      activeIframeSourceRef.current = null
      if (quoteAtom.get() !== null) {
        quoteAtom.set(null)
      }
    }
  }, [clearBlurDismissTimer, quoteAtom])

  const dismissAll = useCallback(() => {
    clearBlurDismissTimer()
    pillPointerActiveRef.current = false
    pendingIframeDismissRef.current = false
    const iframeSource = activeIframeSourceRef.current
    activeIframeSourceRef.current = null
    iframeSource?.clearSelection()
    if (quoteAtom.get() !== null) {
      quoteAtom.set(null)
    }
  }, [clearBlurDismissTimer, quoteAtom])

  const scheduleIframeDismiss = useCallback((frame: HTMLIFrameElement | null, delayMs: number) => {
    clearBlurDismissTimer()
    if (!frame) return
    blurDismissTimerRef.current = setTimeout(() => {
      blurDismissTimerRef.current = null
      if (activeIframeSourceRef.current?.frame === frame && !pillPointerActiveRef.current) {
        pendingIframeDismissRef.current = false
        activeIframeSourceRef.current = null
        if (quoteAtom.get() !== null) {
          quoteAtom.set(null)
        }
      }
    }, delayMs)
  }, [clearBlurDismissTimer, quoteAtom])

  const syncSelection = useCallback(() => {
    if (!enabledRef.current || !targetRef.current) {
      clearActiveIframeQuote()
      if (quoteAtom.get() !== null) quoteAtom.set(null)
      return
    }
    const container = containerRef.current
    const selection = typeof window !== "undefined" ? window.getSelection() : null
    if (!container || !selection || selection.isCollapsed) {
      if (activeIframeSourceRef.current === null && quoteAtom.get() !== null) {
        quoteAtom.set(null)
      }
      return
    }
    const resolved = resolveSidepaneSelectionQuote({
      selection,
      container,
      boundaryElement: boundaryRef?.current ?? container,
      target: targetRef.current,
    })
    if (resolved) {
      const previousIframe = activeIframeSourceRef.current
      clearBlurDismissTimer()
      pillPointerActiveRef.current = false
      pendingIframeDismissRef.current = false
      activeIframeSourceRef.current = null
      previousIframe?.clearSelection()
      claimActiveSelectionQuoteOverlay(instanceIdRef.current)
      quoteAtom.set(resolved)
      return
    }
    if (activeIframeSourceRef.current === null && quoteAtom.get() !== null) {
      quoteAtom.set(null)
    }
  }, [
    boundaryRef,
    clearActiveIframeQuote,
    clearBlurDismissTimer,
    containerRef,
    enabledRef,
    quoteAtom,
    targetRef,
  ])

  const reportIframeSelection = useCallback(({
    frame,
    selection,
    clearSelection,
  }: IframeSelectionReport) => {
    if (!enabledRef.current || !targetRef.current) {
      if (activeIframeSourceRef.current?.frame === frame) {
        clearActiveIframeQuote()
      }
      return
    }
    if (selection.kind === "clear") {
      if (activeIframeSourceRef.current?.frame !== frame) return
      if (pillPointerActiveRef.current) {
        pendingIframeDismissRef.current = true
        return
      }
      if (selection.reason === "blur") {
        pendingIframeDismissRef.current = true
        scheduleIframeDismiss(frame, IFRAME_BLUR_DISMISS_DELAY_MS)
        return
      }
      clearActiveIframeQuote()
      return
    }

    const container = containerRef.current
    const resolved = resolveSidepaneIframeSelectionQuote({
      frameElement: frame,
      container,
      boundaryElement: boundaryRef?.current ?? container,
      selection,
      target: targetRef.current,
      viewportWidth: typeof window !== "undefined" ? window.innerWidth : undefined,
      viewportHeight: typeof window !== "undefined" ? window.innerHeight : undefined,
    })
    if (!resolved) {
      if (activeIframeSourceRef.current?.frame === frame) {
        clearActiveIframeQuote()
      }
      return
    }

    const previousIframe = activeIframeSourceRef.current
    clearBlurDismissTimer()
    pillPointerActiveRef.current = false
    pendingIframeDismissRef.current = false
    if (previousIframe && previousIframe.frame !== frame) {
      previousIframe.clearSelection()
    }
    activeIframeSourceRef.current = { frame, clearSelection }
    try {
      const domSelection = typeof window !== "undefined" ? window.getSelection() : null
      if (domSelection && !domSelection.isCollapsed) {
        domSelection.removeAllRanges()
      }
    } catch {
      // Ignore selection clear errors in detached frames.
    }
    claimActiveSelectionQuoteOverlay(instanceIdRef.current)
    quoteAtom.set(resolved)
  }, [
    boundaryRef,
    clearActiveIframeQuote,
    clearBlurDismissTimer,
    containerRef,
    enabledRef,
    quoteAtom,
    scheduleIframeDismiss,
    targetRef,
  ])

  const clearIframeSelection = useCallback((frame: HTMLIFrameElement) => {
    if (activeIframeSourceRef.current?.frame === frame) {
      clearActiveIframeQuote()
    }
  }, [clearActiveIframeQuote])

  const iframeSelectionHost = useMemo<MessageSelectionQuoteHost>(() => ({
    reportIframeSelection,
    clearIframeSelection,
  }), [clearIframeSelection, reportIframeSelection])

  useEffect(() => {
    return subscribeSelectionQuoteExclusivity(instanceIdRef.current, () => {
      dismissAll()
    })
  }, [dismissAll])

  useEffect(() => {
    if (!enabled) {
      dismissAll()
      pointerDownInsideRef.current = false
      return
    }
    const container = containerRef.current
    if (!container) return

    const beginPillInteraction = () => {
      if (activeIframeSourceRef.current === null) return
      pillPointerActiveRef.current = true
      clearBlurDismissTimer()
    }

    const handleDocumentPointerDown = (event: PointerEvent) => {
      const targetEl = event.target as Element | null
      if (targetEl?.closest(SELECTION_QUOTE_SELECTOR)) {
        beginPillInteraction()
        return
      }
      if (activeIframeSourceRef.current !== null) {
        clearActiveIframeQuote()
      }
    }

    const handleDocumentTouchStart = (event: TouchEvent) => {
      const targetEl = event.target as Element | null
      if (targetEl?.closest(SELECTION_QUOTE_SELECTOR)) {
        beginPillInteraction()
      }
    }

    const handlePillPointerUp = () => {
      if (!pillPointerActiveRef.current) return
      pillPointerActiveRef.current = false
      if (pendingIframeDismissRef.current && activeIframeSourceRef.current !== null) {
        scheduleIframeDismiss(
          activeIframeSourceRef.current.frame,
          IFRAME_PILL_POINTER_UP_DISMISS_DELAY_MS,
        )
      }
    }

    const handlePillPointerCancel = () => {
      if (!pillPointerActiveRef.current) return
      pillPointerActiveRef.current = false
      if (pendingIframeDismissRef.current) {
        pendingIframeDismissRef.current = false
        clearActiveIframeQuote()
      }
    }

    const handlePointerDown = (event: PointerEvent) => {
      if (!hoverCapableRef.current) return
      const targetEl = event.target as Element | null
      if (targetEl?.closest(SELECTION_QUOTE_SELECTOR)) return
      pointerDownInsideRef.current = true
      if (quoteAtom.get() !== null) {
        clearBlurDismissTimer()
        pillPointerActiveRef.current = false
        pendingIframeDismissRef.current = false
        activeIframeSourceRef.current = null
        quoteAtom.set(null)
      }
    }

    const handlePointerUp = () => {
      handlePillPointerUp()
      if (!pointerDownInsideRef.current) return
      pointerDownInsideRef.current = false
      syncSelection()
    }

    const handlePointerCancel = () => {
      handlePillPointerCancel()
      if (!pointerDownInsideRef.current) return
      pointerDownInsideRef.current = false
      syncSelection()
    }

    const handleSelectionChange = () => {
      const selection = window.getSelection()
      if (
        !selection
        || !selection.anchorNode
        || selection.isCollapsed
        || (
          !container.contains(selection.anchorNode)
          && (!selection.focusNode || !container.contains(selection.focusNode))
        )
      ) {
        if (activeIframeSourceRef.current === null && quoteAtom.get() !== null) {
          quoteAtom.set(null)
        }
        return
      }
      if (hoverCapableRef.current && pointerDownInsideRef.current) {
        return
      }
      syncSelection()
    }

    const handleScroll = () => {
      dismissAll()
    }

    const handleResize = () => {
      dismissAll()
    }

    const handleVisibilityChange = () => {
      if (document.hidden && activeIframeSourceRef.current !== null) {
        clearActiveIframeQuote()
      }
    }

    // Capture-phase Escape dismisses the floating pill before DesktopChatPane closes the active right tab.
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeConfirming(event)) return
      if (quoteAtom.get() === null) return
      event.preventDefault()
      event.stopPropagation()
      dismissAll()
    }

    document.addEventListener("pointerdown", handleDocumentPointerDown, true)
    document.addEventListener("touchstart", handleDocumentTouchStart, { capture: true, passive: true })
    document.addEventListener("selectionchange", handleSelectionChange)
    document.addEventListener("keydown", handleKeyDown, true)
    document.addEventListener("visibilitychange", handleVisibilityChange)
    container.addEventListener("pointerdown", handlePointerDown)
    container.addEventListener("scroll", handleScroll, { capture: true, passive: true })
    window.addEventListener("pointerup", handlePointerUp)
    window.addEventListener("pointercancel", handlePointerCancel)
    window.addEventListener("touchend", handlePillPointerUp)
    window.addEventListener("touchcancel", handlePillPointerCancel)
    window.addEventListener("resize", handleResize)

    return () => {
      dismissAll()
      pointerDownInsideRef.current = false
      document.removeEventListener("pointerdown", handleDocumentPointerDown, true)
      document.removeEventListener("touchstart", handleDocumentTouchStart, true)
      document.removeEventListener("selectionchange", handleSelectionChange)
      document.removeEventListener("keydown", handleKeyDown, true)
      document.removeEventListener("visibilitychange", handleVisibilityChange)
      container.removeEventListener("pointerdown", handlePointerDown)
      container.removeEventListener("scroll", handleScroll, true)
      window.removeEventListener("pointerup", handlePointerUp)
      window.removeEventListener("pointercancel", handlePointerCancel)
      window.removeEventListener("touchend", handlePillPointerUp)
      window.removeEventListener("touchcancel", handlePillPointerCancel)
      window.removeEventListener("resize", handleResize)
    }
  }, [
    clearActiveIframeQuote,
    clearBlurDismissTimer,
    containerRef,
    dismissAll,
    enabled,
    hoverCapableRef,
    quoteAtom,
    scheduleIframeDismiss,
    syncSelection,
  ])

  const quoteSelection = useCallback(() => {
    const current = quoteAtom.get()
    const iframeSource = activeIframeSourceRef.current
    clearBlurDismissTimer()
    pillPointerActiveRef.current = false
    pendingIframeDismissRef.current = false
    activeIframeSourceRef.current = null
    if (!current || !enabledRef.current) return
    setSelectionQuote(null)
    if (iframeSource) {
      iframeSource.clearSelection()
    } else {
      try {
        window.getSelection()?.removeAllRanges()
      } catch {
        // Ignore selection clear errors in detached frames.
      }
    }
    activeComposerRef.current?.insertQuote(current.composerQuote)
  }, [activeComposerRef, clearBlurDismissTimer, enabledRef, quoteAtom, setSelectionQuote])

  return {
    selectionQuote: enabled ? selectionQuote : null,
    quoteSelection,
    iframeSelectionHost,
    canQuote: enabled,
    quoteTarget: enabled ? target : null,
  }
}
