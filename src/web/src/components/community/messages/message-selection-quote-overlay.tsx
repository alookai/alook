"use client"

import { community_messages_action_quote } from "#paraglide/messages/community_messages_action_quote"
import { community_messages_quote_toolbar_aria } from "#paraglide/messages/community_messages_quote_toolbar_aria"
import type { MouseEvent, PointerEvent } from "react"
import { createPortal } from "react-dom"
import { Reply } from "@/components/icons/lucide"
import { usePortalContainer } from "@/lib/theme/theme-scope"
import { Button } from "@/components/ui/button"
import {
  computeFloatingQuotePosition,
  SELECTION_QUOTE_ATTR,
  SELECTION_QUOTE_FLOATING_GAP_PX,
  SELECTION_QUOTE_MOBILE_FLOATING_GAP_PX,
  type ResolvedMessageSelectionQuote,
  type SelectionQuoteRect,
} from "@/lib/community/messages/message-selection-quote"
import { tid } from "@/lib/community/testids"

const FLOATING_PILL_WIDTH_PX = 80
const FLOATING_PILL_HEIGHT_PX = 32

function preventSelectionCollapse(event: PointerEvent<HTMLButtonElement> | MouseEvent<HTMLButtonElement>) {
  event.preventDefault()
}

export function SelectionQuotePill({
  quote,
  boundaryRect,
  hoverCapable = true,
  onQuote,
}: {
  quote: ResolvedMessageSelectionQuote
  boundaryRect?: SelectionQuoteRect | null
  hoverCapable?: boolean
  onQuote: () => void
}) {
  const portalContainer = usePortalContainer()
  if (typeof document === "undefined") return null

  const position = computeFloatingQuotePosition({
    selectionRect: quote.rect,
    pillWidth: FLOATING_PILL_WIDTH_PX,
    pillHeight: FLOATING_PILL_HEIGHT_PX,
    viewportWidth: window.innerWidth || 1024,
    viewportHeight: window.innerHeight || 768,
    boundaryRect: boundaryRect ?? quote.boundaryRect,
    preferredPlacement: hoverCapable ? "above" : "below",
    gap: hoverCapable
      ? SELECTION_QUOTE_FLOATING_GAP_PX
      : SELECTION_QUOTE_MOBILE_FLOATING_GAP_PX,
  })

  return createPortal(
    <div
      data-slot="message-selection-quote-overlay"
      data-testid={tid.messageSelectionQuotePill}
      data-placement={position.placement}
      {...{ [SELECTION_QUOTE_ATTR]: "floating" }}
      role="toolbar"
      aria-label={community_messages_quote_toolbar_aria()}
      className="fixed z-40 inline-flex items-center"
      style={{
        left: `${position.left}px`,
        top: `${position.top}px`,
      }}
    >
      <Button
        type="button"
        variant="default"
        size="default"
        className="alook-float-up-enter h-8 gap-1.5 rounded-full px-3 text-xs font-medium shadow-(--e2)"
        onPointerDown={preventSelectionCollapse}
        onMouseDown={preventSelectionCollapse}
        onClick={onQuote}
      >
        <Reply aria-hidden="true" className="size-3.5" />
        <span>{community_messages_action_quote()}</span>
      </Button>
    </div>,
    portalContainer ?? document.body,
  )
}
