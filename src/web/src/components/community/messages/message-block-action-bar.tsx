"use client"

import { createContext, useContext, useRef, useState, type MouseEventHandler, type ReactNode } from "react"
import { Tooltip, TooltipContent } from "@/components/ui/tooltip"
import { useIsShareImage } from "@/components/remote-image/share-image-context"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import type { BlockQuotePayload } from "@/lib/community/message-selection-quote"
import { cn } from "@/lib/utils"

export type MessageBlockActionsContextValue =
  | boolean
  | {
      enabled: boolean
      messageId?: string
      onQuoteBlock?: (payload: BlockQuotePayload) => void
    }

// Opt-in boundary so block action toolbars render only in main message surfaces
// (MessageRow and ThreadOpener) and never in ShareCard, Inbox, or other previews.
export const MessageBlockActionsContext = createContext<MessageBlockActionsContextValue>(false)

export function useMessageBlockActions(): {
  enabled: boolean
  messageId?: string
  onQuoteBlock?: (payload: BlockQuotePayload) => void
} {
  const value = useContext(MessageBlockActionsContext)
  if (typeof value === "boolean") {
    return { enabled: value }
  }
  return value
}

export function MessageBlockActionBar({
  ariaLabel,
  visible = false,
  className,
  "data-streamdown": dataStreamdown,
  children,
}: {
  ariaLabel: string
  visible?: boolean
  className?: string
  "data-streamdown"?: string
  children: ReactNode
}) {
  const { enabled: actionsEnabled } = useMessageBlockActions()
  const shareMode = useIsShareImage()
  if (!actionsEnabled || shareMode) return null

  return (
    <div
      data-slot="message-block-action-bar-overlay"
      className={cn(
        "pointer-events-none absolute inset-0 z-20 p-1.5",
        className,
      )}
    >
      <div
        data-slot="message-block-action-bar-sticky"
        className="pointer-events-none sticky top-1.5 flex w-full justify-end"
      >
        <div
          role="toolbar"
          aria-label={ariaLabel}
          data-slot="message-block-action-bar"
          data-streamdown={dataStreamdown}
          className={cn(
            "flex items-center gap-0.5 rounded-lg border border-border bg-popover/90 p-0.5 text-popover-foreground shadow-sm transition-opacity duration-150 ease-out motion-reduce:transition-none",
            visible
              ? "pointer-events-auto opacity-100 backdrop-blur-xs"
              : "pointer-events-auto opacity-100 backdrop-blur-xs [@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:backdrop-blur-none group-hover/block:pointer-events-auto group-hover/block:opacity-100 group-hover/block:backdrop-blur-xs group-focus-within/block:pointer-events-auto group-focus-within/block:opacity-100 group-focus-within/block:backdrop-blur-xs",
          )}
        >
          {children}
        </div>
      </div>
    </div>
  )
}

export function MessageBlockActionButton({
  label,
  pressed,
  disabled,
  className,
  "data-streamdown": dataStreamdown,
  onClick,
  children,
}: {
  label: string
  pressed?: boolean
  disabled?: boolean
  className?: string
  "data-streamdown"?: string
  onClick?: MouseEventHandler<HTMLButtonElement>
  children: ReactNode
}) {
  const hoverCapable = useHoverCapable()
  const wrapperRef = useRef<HTMLSpanElement | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)

  const tooltipActive = hoverCapable && label.length > 0

  const showTooltip = () => {
    if (!tooltipActive) return
    const nextAnchor = disabled ? wrapperRef.current : buttonRef.current
    if (nextAnchor) setAnchorEl(nextAnchor)
  }

  const hideTooltip = () => {
    setAnchorEl(null)
  }

  const tooltipPortal = tooltipActive && anchorEl !== null ? (
    <Tooltip open>
      <TooltipContent anchor={anchorEl}>{label}</TooltipContent>
    </Tooltip>
  ) : null

  const button = (
    <button
      ref={buttonRef}
      type="button"
      data-slot="message-block-action-button"
      data-streamdown={dataStreamdown}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      onPointerEnter={disabled ? undefined : (event) => {
        if (event.pointerType === "touch") return
        showTooltip()
      }}
      onPointerLeave={disabled ? undefined : hideTooltip}
      onPointerDown={disabled ? undefined : hideTooltip}
      onFocus={disabled ? undefined : showTooltip}
      onBlur={disabled ? undefined : hideTooltip}
      onKeyDown={disabled ? undefined : (event) => {
        if (event.key === "Escape") hideTooltip()
      }}
      className={cn(
        "inline-flex size-7 cursor-pointer items-center justify-center rounded-md bg-transparent text-muted-foreground transition-colors duration-150 ease-out hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40 motion-reduce:transition-none [&_svg]:size-3.5",
        className,
      )}
    >
      {children}
    </button>
  )

  if (!hoverCapable) return button

  if (disabled) {
    return (
      <>
        <span
          ref={wrapperRef}
          data-slot="icon-button-disabled-trigger"
          className="inline-flex shrink-0"
          tabIndex={0}
          onPointerEnter={(event) => {
            if (event.pointerType === "touch") return
            showTooltip()
          }}
          onPointerLeave={hideTooltip}
          onPointerDown={hideTooltip}
          onFocus={showTooltip}
          onBlur={hideTooltip}
          onKeyDown={(event) => {
            if (event.key === "Escape") hideTooltip()
          }}
        >
          {button}
        </span>
        {tooltipPortal}
      </>
    )
  }

  return (
    <>
      {button}
      {tooltipPortal}
    </>
  )
}
