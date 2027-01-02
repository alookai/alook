import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { isImeConfirming } from "@/lib/ime"
import {
  SELECTION_QUOTE_ATTR,
  type IframeSelectionReport,
  type MessageSelectionQuoteHost,
  type ParsedHtmlPreviewSelection,
} from "@/lib/community/messages/message-selection-quote"
import {
  claimActiveSelectionQuoteOverlay,
  subscribeSelectionQuoteExclusivity,
} from "@/lib/community/messages/sidepane-selection-quote"

export const SELECTION_QUOTE_SELECTOR = `[${SELECTION_QUOTE_ATTR}]`
const IFRAME_BLUR_DISMISS_DELAY_MS = 250
const IFRAME_PILL_POINTER_UP_DISMISS_DELAY_MS = 150

type ActiveIframeSelectionSource = {
  frame: HTMLIFrameElement
  clearSelection: () => void
}

export type UseSelectionQuoteOverlayOptions<TQuote> = {
  label: string
  containerRef: RefObject<HTMLElement | null>
  enabled: boolean
  hoverCapable: boolean
  resolveDomSelection: (params: {
    selection: Selection
    container: HTMLElement
  }) => TQuote | null
  resolveIframeSelection: (params: {
    frame: HTMLIFrameElement
    container: HTMLElement | null
    selection: Extract<ParsedHtmlPreviewSelection, { kind: "active" }>
    viewportWidth?: number
    viewportHeight?: number
  }) => TQuote | null
  onQuoteSelection: (quote: TQuote) => void
  ignoreClearWhenPendingDismiss?: boolean
  dismissClearsIframeSelection?: boolean
  keydownCapture?: boolean
  scrollCapture?: boolean
}

export function useSelectionQuoteOverlay<TQuote>({
  label,
  containerRef,
  enabled,
  hoverCapable,
  resolveDomSelection,
  resolveIframeSelection,
  onQuoteSelection,
  ignoreClearWhenPendingDismiss = false,
  dismissClearsIframeSelection = false,
  keydownCapture = false,
  scrollCapture = false,
}: UseSelectionQuoteOverlayOptions<TQuote>) {
  const quoteAtom = useCreateAtom<TQuote | null>(null)
  const [selectionQuote, setSelectionQuote] = useAtom(quoteAtom)
  const instanceIdRef = useRef<symbol>(Symbol(label))
  const pointerDownInsideRef = useRef(false)
  const activeIframeSourceRef = useRef<ActiveIframeSelectionSource | null>(null)
  const blurDismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pillPointerActiveRef = useRef(false)
  const pendingIframeDismissRef = useRef(false)

  const enabledRef = useLatestRef(enabled)
  const hoverCapableRef = useLatestRef(hoverCapable)
  const resolveDomSelectionRef = useLatestRef(resolveDomSelection)
  const resolveIframeSelectionRef = useLatestRef(resolveIframeSelection)
  const onQuoteSelectionRef = useLatestRef(onQuoteSelection)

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

  const dismissOverlay = useCallback((clearIframeSelectionOnDismiss: boolean) => {
    clearBlurDismissTimer()
    pillPointerActiveRef.current = false
    pendingIframeDismissRef.current = false
    const iframeSource = activeIframeSourceRef.current
    activeIframeSourceRef.current = null
    if (clearIframeSelectionOnDismiss) {
      iframeSource?.clearSelection()
    }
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
    if (!enabledRef.current) {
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
    const resolved = resolveDomSelectionRef.current({ selection, container })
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
    clearActiveIframeQuote,
    clearBlurDismissTimer,
    containerRef,
    enabledRef,
    quoteAtom,
    resolveDomSelectionRef,
  ])

  const reportIframeSelection = useCallback(({
    frame,
    selection,
    clearSelection,
  }: IframeSelectionReport) => {
    if (!enabledRef.current) {
      if (activeIframeSourceRef.current?.frame === frame) {
        clearActiveIframeQuote()
      }
      return
    }

    if (selection.kind === "clear") {
      if (activeIframeSourceRef.current?.frame !== frame) return
      if (
        pillPointerActiveRef.current
        || (ignoreClearWhenPendingDismiss && pendingIframeDismissRef.current)
      ) {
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

    const resolved = resolveIframeSelectionRef.current({
      frame,
      container: containerRef.current,
      selection,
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
    clearActiveIframeQuote,
    clearBlurDismissTimer,
    containerRef,
    enabledRef,
    ignoreClearWhenPendingDismiss,
    quoteAtom,
    resolveIframeSelectionRef,
    scheduleIframeDismiss,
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
      dismissOverlay(dismissClearsIframeSelection)
    })
  }, [dismissClearsIframeSelection, dismissOverlay])

  useEffect(() => {
    if (!enabled) {
      dismissOverlay(dismissClearsIframeSelection)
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
      const target = event.target as Element | null
      if (target?.closest(SELECTION_QUOTE_SELECTOR)) {
        beginPillInteraction()
        return
      }
      if (activeIframeSourceRef.current !== null) {
        clearActiveIframeQuote()
      }
    }

    const handleDocumentTouchStart = (event: TouchEvent) => {
      const target = event.target as Element | null
      if (target?.closest(SELECTION_QUOTE_SELECTOR)) {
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
      const target = event.target as Element | null
      if (target?.closest(SELECTION_QUOTE_SELECTOR)) return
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
        || (
          !container.contains(selection.anchorNode)
          && (!selection.focusNode || !container.contains(selection.focusNode))
        )
        || (
          selection.anchorNode === selection.focusNode
          && selection.anchorOffset === selection.focusOffset
        )
        || selection.isCollapsed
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

    const handleDismiss = () => {
      dismissOverlay(dismissClearsIframeSelection)
    }

    const handleVisibilityChange = () => {
      if (document.hidden && activeIframeSourceRef.current !== null) {
        clearActiveIframeQuote()
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeConfirming(event)) return
      if (quoteAtom.get() === null) return
      event.preventDefault()
      event.stopPropagation()
      handleDismiss()
    }

    document.addEventListener("pointerdown", handleDocumentPointerDown, true)
    document.addEventListener("touchstart", handleDocumentTouchStart, { capture: true, passive: true })
    document.addEventListener("selectionchange", handleSelectionChange)
    document.addEventListener("keydown", handleKeyDown, keydownCapture)
    document.addEventListener("visibilitychange", handleVisibilityChange)
    container.addEventListener("pointerdown", handlePointerDown)
    container.addEventListener(
      "scroll",
      handleDismiss,
      scrollCapture ? { capture: true, passive: true } : { passive: true },
    )
    window.addEventListener("pointerup", handlePointerUp)
    window.addEventListener("pointercancel", handlePointerCancel)
    window.addEventListener("touchend", handlePillPointerUp)
    window.addEventListener("touchcancel", handlePillPointerCancel)
    window.addEventListener("resize", handleDismiss)

    return () => {
      dismissOverlay(dismissClearsIframeSelection)
      pointerDownInsideRef.current = false
      document.removeEventListener("pointerdown", handleDocumentPointerDown, true)
      document.removeEventListener("touchstart", handleDocumentTouchStart, true)
      document.removeEventListener("selectionchange", handleSelectionChange)
      document.removeEventListener("keydown", handleKeyDown, keydownCapture)
      document.removeEventListener("visibilitychange", handleVisibilityChange)
      container.removeEventListener("pointerdown", handlePointerDown)
      container.removeEventListener("scroll", handleDismiss, scrollCapture)
      window.removeEventListener("pointerup", handlePointerUp)
      window.removeEventListener("pointercancel", handlePointerCancel)
      window.removeEventListener("touchend", handlePillPointerUp)
      window.removeEventListener("touchcancel", handlePillPointerCancel)
      window.removeEventListener("resize", handleDismiss)
    }
  }, [
    clearActiveIframeQuote,
    clearBlurDismissTimer,
    containerRef,
    dismissClearsIframeSelection,
    dismissOverlay,
    enabled,
    hoverCapableRef,
    keydownCapture,
    quoteAtom,
    scheduleIframeDismiss,
    scrollCapture,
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
    onQuoteSelectionRef.current(current)
  }, [clearBlurDismissTimer, enabledRef, onQuoteSelectionRef, quoteAtom, setSelectionQuote])

  const resetOverlay = useCallback(() => {
    clearActiveIframeQuote()
    if (quoteAtom.get() !== null) quoteAtom.set(null)
  }, [clearActiveIframeQuote, quoteAtom])

  return {
    selectionQuote: enabled ? selectionQuote : null,
    quoteSelection,
    iframeSelectionHost,
    resetOverlay,
  }
}
