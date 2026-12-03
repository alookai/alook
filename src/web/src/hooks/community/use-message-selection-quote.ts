import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useCallback, useEffect, useRef, type RefObject } from "react"
import { useLatestRef } from "@/hooks/community/use-latest-ref"
import { MESSAGE_ID_SELECTOR } from "@/lib/community/conversation-dom-contract"
import {
  resolveMessageSelectionQuote,
  SELECTION_QUOTE_ATTR,
  type QuotableMessageSnapshot,
  type ResolvedMessageSelectionQuote,
} from "@/lib/community/message-selection-quote"

const SELECTION_QUOTE_SELECTOR = `[${SELECTION_QUOTE_ATTR}]`

function resolveMessageIdFromNode(node: Node | null, container: HTMLElement): string | null {
  const el = node instanceof Element ? node : node?.parentElement ?? null
  if (!el || !container.contains(el)) return null
  const messageEl = el.closest<HTMLElement>(MESSAGE_ID_SELECTOR)
  if (!messageEl || !container.contains(messageEl)) return null
  return messageEl.dataset.msgId ?? null
}

export type UseMessageSelectionQuoteOptions = {
  containerRef: RefObject<HTMLElement | null>
  enabled: boolean
  hoverCapable: boolean
  resolveMessage: (messageId: string) => QuotableMessageSnapshot | null
  onQuote?: (messageId: string, quotedText: string) => void
}

export function useMessageSelectionQuote({
  containerRef,
  enabled,
  hoverCapable,
  resolveMessage,
  onQuote,
}: UseMessageSelectionQuoteOptions) {
  const quoteAtom = useCreateAtom<ResolvedMessageSelectionQuote | null>(null)
  const [selectionQuote, setSelectionQuote] = useAtom(quoteAtom)
  const activeSelectionIdAtom = useCreateAtom<string | null>(null)
  const [activeSelectionMessageId] = useAtom(activeSelectionIdAtom)
  const pointerDownInsideRef = useRef(false)
  const resolveMessageRef = useLatestRef(resolveMessage)
  const onQuoteRef = useLatestRef(onQuote)
  const hoverCapableRef = useLatestRef(hoverCapable)
  const enabledRef = useLatestRef(enabled)

  const setActiveSelectionMessageId = useCallback((next: string | null) => {
    if (activeSelectionIdAtom.get() !== next) {
      activeSelectionIdAtom.set(next)
    }
  }, [activeSelectionIdAtom])

  const syncSelection = useCallback(() => {
    if (!enabledRef.current) {
      quoteAtom.set(null)
      return
    }
    const container = containerRef.current
    const selection = typeof window !== "undefined" ? window.getSelection() : null
    if (!container || !selection) {
      quoteAtom.set(null)
      return
    }
    const resolved = resolveMessageSelectionQuote({
      selection,
      container,
      resolveMessage: (messageId) => resolveMessageRef.current(messageId),
    })
    quoteAtom.set(resolved)
  }, [containerRef, enabledRef, quoteAtom, resolveMessageRef])

  useEffect(() => {
    const container = containerRef.current
    if (!container) {
      setActiveSelectionMessageId(null)
      return
    }
    let pointerSelecting = false

    const syncActiveSelectionFromDom = () => {
      const selection = typeof window !== "undefined" ? window.getSelection() : null
      if (!selection || selection.isCollapsed) {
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
  }, [containerRef, setActiveSelectionMessageId])

  useEffect(() => {
    if (!enabled) {
      pointerDownInsideRef.current = false
      quoteAtom.set(null)
      return
    }

    const container = containerRef.current
    if (!container) return

    const handlePointerDown = (event: PointerEvent) => {
      if (!hoverCapableRef.current) return
      const target = event.target as Element | null
      if (target?.closest(SELECTION_QUOTE_SELECTOR)) return
      pointerDownInsideRef.current = true
      if (quoteAtom.get() !== null) {
        quoteAtom.set(null)
      }
    }

    const handlePointerUp = () => {
      if (!pointerDownInsideRef.current) return
      pointerDownInsideRef.current = false
      syncSelection()
    }

    const handleSelectionChange = () => {
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed) {
        if (quoteAtom.get() !== null) quoteAtom.set(null)
        return
      }
      if (hoverCapableRef.current && pointerDownInsideRef.current) {
        return
      }
      syncSelection()
    }

    const handleScroll = () => {
      if (quoteAtom.get() !== null) {
        quoteAtom.set(null)
      }
    }

    const handleResize = () => {
      if (quoteAtom.get() !== null) {
        quoteAtom.set(null)
      }
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      if (quoteAtom.get() === null) return
      event.preventDefault()
      event.stopPropagation()
      quoteAtom.set(null)
    }

    document.addEventListener("selectionchange", handleSelectionChange)
    document.addEventListener("keydown", handleKeyDown)
    container.addEventListener("pointerdown", handlePointerDown)
    container.addEventListener("scroll", handleScroll, { passive: true })
    window.addEventListener("pointerup", handlePointerUp)
    window.addEventListener("pointercancel", handlePointerUp)
    window.addEventListener("resize", handleResize)

    return () => {
      pointerDownInsideRef.current = false
      quoteAtom.set(null)
      document.removeEventListener("selectionchange", handleSelectionChange)
      document.removeEventListener("keydown", handleKeyDown)
      container.removeEventListener("pointerdown", handlePointerDown)
      container.removeEventListener("scroll", handleScroll)
      window.removeEventListener("pointerup", handlePointerUp)
      window.removeEventListener("pointercancel", handlePointerUp)
      window.removeEventListener("resize", handleResize)
    }
  }, [containerRef, enabled, hoverCapableRef, quoteAtom, syncSelection])

  const quoteSelection = useCallback(() => {
    const current = quoteAtom.get()
    if (!current || !enabledRef.current) return
    setSelectionQuote(null)
    try {
      window.getSelection()?.removeAllRanges()
    } catch {
      // Ignore selection clear errors in detached frames.
    }
    onQuoteRef.current?.(current.messageId, current.quotedText)
  }, [enabledRef, onQuoteRef, quoteAtom, setSelectionQuote])

  return {
    selectionQuote: enabled ? selectionQuote : null,
    activeSelectionMessageId,
    quoteSelection,
  }
}
