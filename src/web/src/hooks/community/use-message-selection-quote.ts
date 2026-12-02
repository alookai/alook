import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useCallback, useEffect, useRef, type RefObject } from "react"
import { useLatestRef } from "@/hooks/community/use-latest-ref"
import {
  resolveMessageSelectionQuote,
  SELECTION_QUOTE_ATTR,
  type QuotableMessageSnapshot,
  type ResolvedMessageSelectionQuote,
} from "@/lib/community/message-selection-quote"

const SELECTION_QUOTE_SELECTOR = `[${SELECTION_QUOTE_ATTR}]`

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
  const pointerDownInsideRef = useRef(false)
  const resolveMessageRef = useLatestRef(resolveMessage)
  const onQuoteRef = useLatestRef(onQuote)
  const hoverCapableRef = useLatestRef(hoverCapable)
  const enabledRef = useLatestRef(enabled)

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
      if (!hoverCapableRef.current) return
      if (quoteAtom.get() !== null) {
        quoteAtom.set(null)
      }
    }

    const handleResize = () => {
      if (!hoverCapableRef.current) return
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

  const dismissSelectionQuote = useCallback(() => {
    setSelectionQuote(null)
    try {
      window.getSelection()?.removeAllRanges()
    } catch {
      // Ignore selection clear errors in detached frames.
    }
  }, [setSelectionQuote])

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
    dismissSelectionQuote,
    quoteSelection,
  }
}
