import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { createContext, useCallback, useContext, useEffect, useRef, type RefObject } from "react"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { MESSAGE_ID_SELECTOR } from "@/lib/community/navigation/conversation-dom-contract"
import {
  resolveIframeSelectionQuote,
  resolveMessageSelectionQuote,
  type MessageSelectionQuoteHost,
  type QuotableMessageSnapshot,
  type ResolvedMessageSelectionQuote,
} from "@/lib/community/messages/message-selection-quote"
import {
  SELECTION_QUOTE_SELECTOR,
  useSelectionQuoteOverlay,
} from "./use-selection-quote-overlay"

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
  const activeSelectionIdAtom = useCreateAtom<string | null>(null)
  const [activeSelectionMessageId] = useAtom(activeSelectionIdAtom)
  const resolveMessageRef = useLatestRef(resolveMessage)
  const onQuoteRef = useLatestRef(onQuote)

  const setActiveSelectionMessageId = useCallback((next: string | null) => {
    if (activeSelectionIdAtom.get() !== next) {
      activeSelectionIdAtom.set(next)
    }
  }, [activeSelectionIdAtom])

  const {
    selectionQuote,
    quoteSelection,
    iframeSelectionHost,
    resetOverlay,
  } = useSelectionQuoteOverlay<ResolvedMessageSelectionQuote>({
    label: "message-selection-quote",
    containerRef,
    enabled,
    hoverCapable,
    ignoreClearWhenPendingDismiss: true,
    resolveDomSelection: ({ selection, container }) =>
      resolveMessageSelectionQuote({
        selection,
        container,
        resolveMessage: (messageId) => resolveMessageRef.current(messageId),
      }),
    resolveIframeSelection: ({ frame, container, selection, viewportWidth, viewportHeight }) =>
      resolveIframeSelectionQuote({
        frameElement: frame,
        container,
        selection,
        resolveMessage: (messageId) => resolveMessageRef.current(messageId),
        viewportWidth,
        viewportHeight,
      }),
    onQuoteSelection: (current) => {
      onQuoteRef.current?.(current.messageId, current.quotedText)
    },
  })

  const prevScopeKeyRef = useRef(scopeKey)
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) return
    prevScopeKeyRef.current = scopeKey
    resetOverlay()
    setActiveSelectionMessageId(null)
  }, [resetOverlay, scopeKey, setActiveSelectionMessageId])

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
      if (
        !selection
        || !selection.anchorNode
        || (
          selection.anchorNode === selection.focusNode
          && selection.anchorOffset === selection.focusOffset
        )
        || (
          !container.contains(selection.anchorNode)
          && (!selection.focusNode || !container.contains(selection.focusNode))
        )
        || selection.isCollapsed
      ) {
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

  return {
    selectionQuote,
    activeSelectionMessageId,
    quoteSelection,
    iframeSelectionHost,
  }
}
