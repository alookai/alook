import { useMemo, type RefObject } from "react"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import {
  resolveSidepaneIframeSelectionQuote,
  resolveSidepaneQuoteTarget,
  resolveSidepaneSelectionQuote,
  type DesktopPaneQuoteSource,
  type ResolvedSidepaneSelectionQuote,
} from "@/lib/community/messages/sidepane-selection-quote"
import { useActiveSlotComposer } from "@/lib/community/messages/slot-composer"
import { useSelectionQuoteOverlay } from "./use-selection-quote-overlay"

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

  const targetRef = useLatestRef(target)
  const activeComposerRef = useLatestRef(activeComposer)

  // Capture-phase Escape dismisses the floating pill before DesktopChatPane closes the active right tab.
  const {
    selectionQuote,
    quoteSelection,
    iframeSelectionHost,
  } = useSelectionQuoteOverlay<ResolvedSidepaneSelectionQuote>({
    label: "sidepane-selection-quote",
    containerRef,
    enabled,
    hoverCapable,
    dismissClearsIframeSelection: true,
    keydownCapture: true,
    scrollCapture: true,
    resolveDomSelection: ({ selection, container }) => {
      if (!targetRef.current) return null
      return resolveSidepaneSelectionQuote({
        selection,
        container,
        boundaryElement: boundaryRef?.current ?? container,
        target: targetRef.current,
      })
    },
    resolveIframeSelection: ({ frame, container, selection, viewportWidth, viewportHeight }) => {
      if (!targetRef.current) return null
      return resolveSidepaneIframeSelectionQuote({
        frameElement: frame,
        container,
        boundaryElement: boundaryRef?.current ?? container,
        selection,
        target: targetRef.current,
        viewportWidth,
        viewportHeight,
      })
    },
    onQuoteSelection: (current) => {
      activeComposerRef.current?.insertQuote(current.composerQuote)
    },
  })

  return {
    selectionQuote,
    quoteSelection,
    iframeSelectionHost,
    canQuote: enabled,
    quoteTarget: enabled ? target : null,
  }
}
