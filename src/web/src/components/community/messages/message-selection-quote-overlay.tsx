"use client"

import type { MouseEvent, PointerEvent } from "react"
import { createPortal } from "react-dom"
import { Reply } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import {
  computeFloatingQuotePosition,
  SELECTION_QUOTE_ATTR,
  type ResolvedMessageSelectionQuote,
  type SelectionQuoteRect,
} from "@/lib/community/message-selection-quote"
import { tid } from "@/lib/community/testids"

const FLOATING_PILL_WIDTH_PX = 84
const FLOATING_PILL_HEIGHT_PX = 34

function preventSelectionCollapse(event: PointerEvent<HTMLButtonElement> | MouseEvent<HTMLButtonElement>) {
  event.preventDefault()
}

export function DesktopSelectionQuotePill({
  quote,
  boundaryRect,
  onQuote,
}: {
  quote: ResolvedMessageSelectionQuote
  boundaryRect?: SelectionQuoteRect | null
  onQuote: () => void
}) {
  if (typeof document === "undefined") return null

  const position = computeFloatingQuotePosition({
    selectionRect: quote.rect,
    pillWidth: FLOATING_PILL_WIDTH_PX,
    pillHeight: FLOATING_PILL_HEIGHT_PX,
    viewportWidth: window.innerWidth || 1024,
    viewportHeight: window.innerHeight || 768,
    boundaryRect: boundaryRect ?? quote.boundaryRect,
  })

  return createPortal(
    <div
      data-testid={tid.messageSelectionQuotePill}
      data-placement={position.placement}
      {...{ [SELECTION_QUOTE_ATTR]: "floating" }}
      role="toolbar"
      aria-label="Selection quote action"
      className="fixed z-40 flex items-center rounded-lg border border-border/60 bg-popover p-0.5 text-popover-foreground shadow-(--e2)"
      style={{
        left: `${position.left}px`,
        top: `${position.top}px`,
      }}
    >
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 gap-1.5 rounded-md px-2 text-xs font-medium text-foreground hover:bg-accent"
        onPointerDown={preventSelectionCollapse}
        onMouseDown={preventSelectionCollapse}
        onClick={onQuote}
      >
        <Reply aria-hidden="true" className="size-3.5" />
        <span>Quote</span>
      </Button>
    </div>,
    document.body,
  )
}

export function MobileSelectionQuoteBar({
  onQuote,
}: {
  onQuote: () => void
}) {
  return (
    <div
      data-testid={tid.messageSelectionQuoteBar}
      {...{ [SELECTION_QUOTE_ATTR]: "bar" }}
      role="region"
      aria-label="Quote selected message text"
      className="pointer-events-none mx-auto mb-2 w-fit"
    >
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="pointer-events-auto h-9 gap-1.5 rounded-full px-3.5 text-xs font-medium shadow-(--e2)"
        onPointerDown={preventSelectionCollapse}
        onMouseDown={preventSelectionCollapse}
        onClick={onQuote}
      >
        <Reply aria-hidden="true" className="size-3.5" />
        <span>Quote</span>
      </Button>
    </div>
  )
}
