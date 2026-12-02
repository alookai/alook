"use client"

import type { MouseEvent, PointerEvent } from "react"
import { createPortal } from "react-dom"
import { Reply, X } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import {
  computeFloatingQuotePosition,
  formatQuotedSelectionPreview,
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
  quote,
  onQuote,
  onDismiss,
}: {
  quote: ResolvedMessageSelectionQuote
  onQuote: () => void
  onDismiss: () => void
}) {
  const preview = formatQuotedSelectionPreview(quote.quotedText)

  return (
    <div
      data-testid={tid.messageSelectionQuoteBar}
      {...{ [SELECTION_QUOTE_ATTR]: "bar" }}
      role="region"
      aria-label="Quote selected message text"
      className="pointer-events-auto mx-2 mb-2 flex items-center gap-2 rounded-xl border border-border/60 bg-card px-3 py-1.5 text-xs text-muted-foreground shadow-(--e1)"
    >
      <div className="min-w-0 flex-1 border-l-2 border-foreground/25 pl-2">
        <p className="truncate font-medium text-foreground">{quote.authorName}</p>
        <p className="truncate text-muted-foreground">{preview}</p>
      </div>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="h-11 shrink-0 gap-1.5 rounded-lg px-3 text-xs font-medium text-foreground"
        onPointerDown={preventSelectionCollapse}
        onMouseDown={preventSelectionCollapse}
        onClick={onQuote}
      >
        <Reply aria-hidden="true" className="size-4" />
        <span>Quote</span>
      </Button>
      <IconButton
        type="button"
        variant="ghost"
        size="icon"
        tooltip="Dismiss"
        aria-label="Dismiss quote selection"
        className="size-11 shrink-0 rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
        onPointerDown={preventSelectionCollapse}
        onMouseDown={preventSelectionCollapse}
        onClick={onDismiss}
      >
        <X aria-hidden="true" className="size-4" />
      </IconButton>
    </div>
  )
}
