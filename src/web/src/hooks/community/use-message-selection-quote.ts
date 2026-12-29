import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, type RefObject } from "react"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { isImeConfirming } from "@/lib/ime"
import { MESSAGE_ID_SELECTOR } from "@/lib/community/navigation/conversation-dom-contract"
import {
  resolveIframeSelectionQuote,
  resolveMessageSelectionQuote,
  SELECTION_QUOTE_ATTR,
  type IframeSelectionReport,
  type MessageSelectionQuoteHost,
  type QuotableMessageSnapshot,
  type ResolvedMessageSelectionQuote,
} from "@/lib/community/messages/message-selection-quote"
import {
  claimActiveSelectionQuoteOverlay,
  subscribeSelectionQuoteExclusivity,
} from "@/lib/community/messages/sidepane-selection-quote"

const SELECTION_QUOTE_SELECTOR = `[${SELECTION_QUOTE_ATTR}]`
const IFRAME_BLUR_DISMISS_DELAY_MS = 250
const IFRAME_PILL_POINTER_UP_DISMISS_DELAY_MS = 150

export const MessageSelectionQuoteHostContext = createContext<MessageSelectionQuoteHost | null>(null)

export function useMessageSelectionQuoteHost(): MessageSelectionQuoteHost | null {
  return useContext(MessageSelectionQuoteHostContext)
}

function resolveMessageIdFromNode(node: Node | null, container: HTMLElement): string | null {
  const el = node instanceof Element ? node : node?.parentElement ?? null
  if (!el || !container.contains(el)) return null
  const messageEl = el.closest<HTMLElement>(MESSAGE_ID_SELECTOR)
  if (!messageEl || !container.contains(messageEl)) return null
  return messageEl.dataset.msgId ?? null
}

type ActiveIframeSelectionSource = {
  frame: HTMLIFrameElement
  clearSelection: () => void
}

export type UseMessageSelectionQuoteOptions = {
  containerRef: RefObject<HTMLElement | null>
  enabled: boolean
  hoverCapable: boolean
  scopeKey?: string
  resolveMessage: (messageId: string) => QuotableMessageSnapshot | null
  onQuote?: (messageId: string, quotedText: string) => void
}

export function useMessageSelectionQuote({
  containerRef,
  enabled,
  hoverCapable,
  scopeKey,
  resolveMessage,
  onQuote,
}: UseMessageSelectionQuoteOptions) {
  const quoteAtom = useCreateAtom<ResolvedMessageSelectionQuote | null>(null)
  const [selectionQuote, setSelectionQuote] = useAtom(quoteAtom)
  const activeSelectionIdAtom = useCreateAtom<string | null>(null)
  const [activeSelectionMessageId] = useAtom(activeSelectionIdAtom)
  const instanceIdRef = useRef<symbol>(Symbol("message-selection-quote"))
  const pointerDownInsideRef = useRef(false)
  const activeIframeSourceRef = useRef<ActiveIframeSelectionSource | null>(null)
  const blurDismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pillPointerActiveRef = useRef(false)
  const pendingIframeDismissRef = useRef(false)
  const resolveMessageRef = useLatestRef(resolveMessage)
  const onQuoteRef = useLatestRef(onQuote)
  const hoverCapableRef = useLatestRef(hoverCapable)
  const enabledRef = useLatestRef(enabled)

  const setActiveSelectionMessageId = useCallback((next: string | null) => {
    if (activeSelectionIdAtom.get() !== next) {
      activeSelectionIdAtom.set(next)
    }
  }, [activeSelectionIdAtom])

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
      quoteAtom.set(null)
      return
    }
    const container = containerRef.current
    const selection = typeof window !== "undefined" ? window.getSelection() : null
    if (!container || !selection || selection.isCollapsed) {
      if (activeIframeSourceRef.current === null) {
        quoteAtom.set(null)
      }
      return
    }
    const resolved = resolveMessageSelectionQuote({
      selection,
      container,
      resolveMessage: (messageId) => resolveMessageRef.current(messageId),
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
    if (activeIframeSourceRef.current === null) {
      quoteAtom.set(null)
    }
  }, [clearActiveIframeQuote, clearBlurDismissTimer, containerRef, enabledRef, quoteAtom, resolveMessageRef])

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
      if (pillPointerActiveRef.current || pendingIframeDismissRef.current) {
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

    const resolved = resolveIframeSelectionQuote({
      frameElement: frame,
      container: containerRef.current,
      selection,
      resolveMessage: (messageId) => resolveMessageRef.current(messageId),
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
    quoteAtom,
    resolveMessageRef,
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

  const prevScopeKeyRef = useRef(scopeKey)
  useEffect(() => {
    return subscribeSelectionQuoteExclusivity(instanceIdRef.current, () => {
      clearActiveIframeQuote()
      if (quoteAtom.get() !== null) quoteAtom.set(null)
    })
  }, [clearActiveIframeQuote, quoteAtom])

  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) return
    prevScopeKeyRef.current = scopeKey
    clearActiveIframeQuote()
    if (quoteAtom.get() !== null) quoteAtom.set(null)
    setActiveSelectionMessageId(null)
  }, [clearActiveIframeQuote, quoteAtom, scopeKey, setActiveSelectionMessageId])

  useEffect(() => {
    if (!enabled) {
      setActiveSelectionMessageId(null)
      return
    }
    const container = containerRef.current
    if (!container) {
      setActiveSelectionMessageId(null)
      return
    }
    let pointerSelecting = false

    const syncActiveSelectionFromDom = () => {
      const selection = typeof window !== "undefined" ? window.getSelection() : null
      if (!selection || !selection.anchorNode || selection.isCollapsed) {
        if (!pointerSelecting) setActiveSelectionMessageId(null)
        return
      }
      if (!container.contains(selection.anchorNode) && (!selection.focusNode || !container.contains(selection.focusNode))) {
        if (!pointerSelecting) setActiveSelectionMessageId(null)
        return
      }
      const nextId =
        resolveMessageIdFromNode(selection.anchorNode, container)
        ?? resolveMessageIdFromNode(selection.focusNode, container)
      setActiveSelectionMessageId(nextId)
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target instanceof Element && target.closest(SELECTION_QUOTE_SELECTOR)) return
      const nextId = resolveMessageIdFromNode(target, container)
      pointerSelecting = nextId !== null
      setActiveSelectionMessageId(nextId)
    }

    const handlePointerEnd = () => {
      if (!pointerSelecting) return
      pointerSelecting = false
      syncActiveSelectionFromDom()
    }

    document.addEventListener("selectionchange", syncActiveSelectionFromDom)
    container.addEventListener("pointerdown", handlePointerDown)
    window.addEventListener("pointerup", handlePointerEnd)
    window.addEventListener("pointercancel", handlePointerEnd)

    return () => {
      pointerSelecting = false
      setActiveSelectionMessageId(null)
      document.removeEventListener("selectionchange", syncActiveSelectionFromDom)
      container.removeEventListener("pointerdown", handlePointerDown)
      window.removeEventListener("pointerup", handlePointerEnd)
      window.removeEventListener("pointercancel", handlePointerEnd)
    }
  }, [containerRef, enabled, setActiveSelectionMessageId])

  useEffect(() => {
    if (!enabled) {
      clearBlurDismissTimer()
      pillPointerActiveRef.current = false
      pendingIframeDismissRef.current = false
      activeIframeSourceRef.current = null
      pointerDownInsideRef.current = false
      quoteAtom.set(null)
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

    const dismissQuote = () => {
      clearBlurDismissTimer()
      pillPointerActiveRef.current = false
      pendingIframeDismissRef.current = false
      activeIframeSourceRef.current = null
      if (quoteAtom.get() !== null) {
        quoteAtom.set(null)
      }
    }

    const handleScroll = () => {
      dismissQuote()
    }

    const handleResize = () => {
      dismissQuote()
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
      dismissQuote()
    }

    document.addEventListener("pointerdown", handleDocumentPointerDown, true)
    document.addEventListener("touchstart", handleDocumentTouchStart, { capture: true, passive: true })
    document.addEventListener("selectionchange", handleSelectionChange)
    document.addEventListener("keydown", handleKeyDown)
    document.addEventListener("visibilitychange", handleVisibilityChange)
    container.addEventListener("pointerdown", handlePointerDown)
    container.addEventListener("scroll", handleScroll, { passive: true })
    window.addEventListener("pointerup", handlePointerUp)
    window.addEventListener("pointercancel", handlePointerCancel)
    window.addEventListener("touchend", handlePillPointerUp)
    window.addEventListener("touchcancel", handlePillPointerCancel)
    window.addEventListener("resize", handleResize)

    return () => {
      clearBlurDismissTimer()
      pillPointerActiveRef.current = false
      pendingIframeDismissRef.current = false
      activeIframeSourceRef.current = null
      pointerDownInsideRef.current = false
      quoteAtom.set(null)
      document.removeEventListener("pointerdown", handleDocumentPointerDown, true)
      document.removeEventListener("touchstart", handleDocumentTouchStart, true)
      document.removeEventListener("selectionchange", handleSelectionChange)
      document.removeEventListener("keydown", handleKeyDown)
      document.removeEventListener("visibilitychange", handleVisibilityChange)
      container.removeEventListener("pointerdown", handlePointerDown)
      container.removeEventListener("scroll", handleScroll)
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
    onQuoteRef.current?.(current.messageId, current.quotedText)
  }, [clearBlurDismissTimer, enabledRef, onQuoteRef, quoteAtom, setSelectionQuote])

  return {
    selectionQuote: enabled ? selectionQuote : null,
    activeSelectionMessageId,
    quoteSelection,
    iframeSelectionHost,
  }
}
