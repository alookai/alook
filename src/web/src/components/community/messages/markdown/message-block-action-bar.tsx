"use client"

import { community_messages_zoom_in } from "#paraglide/messages/community_messages_zoom_in"
import { community_messages_zoom_out } from "#paraglide/messages/community_messages_zoom_out"
import { community_messages_zoom_reset } from "#paraglide/messages/community_messages_zoom_reset"
import { createContext, useContext, useRef, useState, type MouseEventHandler, type ReactNode } from "react"
import { MinusIcon, PlusIcon, RotateCcwIcon } from "@/components/icons/lucide"
import { IconButton } from "@/components/ui/icon-button"
import { Tooltip, TooltipContent } from "@/components/ui/tooltip"
import { useIsShareImage } from "@/components/remote-image/share-image-context"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import type { BlockQuotePayload } from "@/lib/community/messages/message-selection-quote"
import { cn } from "@/lib/utils"

export type MessageBlockActionsContextValue =
  | boolean
  | {
      enabled: boolean
      messageId?: string
      messageSeq?: number
      channelId?: string
      authorId?: string
      authorName?: string
      onQuoteBlock?: (payload: BlockQuotePayload) => void
    }

// Opt-in boundary so block action toolbars render only in main message surfaces
// (MessageRow and ThreadOpener) and never in ShareCard, Inbox, or other previews.
export const MessageBlockActionsContext = createContext<MessageBlockActionsContextValue>(false)
export const MessageListSelectModeContext = createContext<boolean>(false)

export function useMessageBlockActions(): {
  enabled: boolean
  messageId?: string
  messageSeq?: number
  channelId?: string
  authorId?: string
  authorName?: string
  onQuoteBlock?: (payload: BlockQuotePayload) => void
} {
  const value = useContext(MessageBlockActionsContext)
  if (typeof value === "boolean") {
    return { enabled: value }
  }
  return value
}

export type MessageBlockActionBarPlacement = "overlay" | "header" | "inline"
export type MessageBlockActionBarTone = "default" | "code"

const MessageBlockActionBarStyleContext = createContext<{
  placement: MessageBlockActionBarPlacement
  tone: MessageBlockActionBarTone
}>({
  placement: "overlay",
  tone: "default",
})

export function MessageBlockActionBar({
  ariaLabel,
  visible = false,
  forceEnabled = false,
  placement = "overlay",
  tone = "default",
  leading,
  className,
  "data-streamdown": dataStreamdown,
  children,
}: {
  ariaLabel: string
  visible?: boolean
  forceEnabled?: boolean
  placement?: MessageBlockActionBarPlacement
  tone?: MessageBlockActionBarTone
  leading?: ReactNode
  className?: string
  "data-streamdown"?: string
  children: ReactNode
}) {
  const { enabled: actionsEnabled } = useMessageBlockActions()
  const shareMode = useIsShareImage()
  if ((!actionsEnabled && !forceEnabled) || shareMode) return null

  const styleValue = { placement, tone }

  if (placement === "inline") {
    return (
      <MessageBlockActionBarStyleContext value={styleValue}>
        <div
          role="toolbar"
          aria-label={ariaLabel}
          data-slot="message-block-action-bar"
          data-placement="inline"
          data-streamdown={dataStreamdown}
          className={cn(
            "flex shrink-0 items-center gap-0.5 self-start transition-opacity duration-150 ease-out motion-reduce:transition-none",
            visible
              ? "opacity-100"
              : "opacity-75 [@media(hover:hover)]:opacity-55 group-hover/block:opacity-100 group-focus-within/block:opacity-100",
            className,
          )}
        >
          {children}
        </div>
      </MessageBlockActionBarStyleContext>
    )
  }

  if (placement === "header") {
    const isCode = tone === "code"
    const hasLeading = leading !== undefined && leading !== null && leading !== false
    return (
      <MessageBlockActionBarStyleContext value={styleValue}>
        <div
          data-slot="message-block-action-bar-header"
          data-tone={tone}
          className={cn(
            "sticky top-0 z-10 flex w-full shrink-0 items-center gap-2",
            hasLeading || isCode ? "min-h-7 justify-between" : "h-6 justify-end",
            isCode
              ? [
                  "border-b border-(--code-block-border,oklch(1_0_0/8%))",
                  "bg-(--code-block-bg,#24292e) px-3 text-(--code-block-fg,#e1e4e8)/65",
                ]
              : hasLeading
                ? "px-0.5 text-muted-foreground"
                : "text-muted-foreground",
            className,
          )}
        >
          {(hasLeading || isCode) && (
            <div
              className={cn(
                "min-w-0 flex-1 truncate select-none text-xs leading-snug",
                isCode ? "font-mono tracking-wide" : "tabular-nums text-muted-foreground/70",
              )}
            >
              {leading}
            </div>
          )}
          <div
            role="toolbar"
            aria-label={ariaLabel}
            data-slot="message-block-action-bar"
            data-placement="header"
            data-streamdown={dataStreamdown}
            className={cn(
              "flex shrink-0 items-center gap-0.5 transition-opacity duration-150 ease-out motion-reduce:transition-none",
              visible
                ? "opacity-100"
                : isCode
                  ? "opacity-85 [@media(hover:hover)]:opacity-70 group-hover/block:opacity-100 group-focus-within/block:opacity-100"
                  : "opacity-80 [@media(hover:hover)]:opacity-55 group-hover/block:opacity-100 group-focus-within/block:opacity-100",
            )}
          >
            {children}
          </div>
        </div>
      </MessageBlockActionBarStyleContext>
    )
  }

  return (
    <MessageBlockActionBarStyleContext value={styleValue}>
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
            data-placement="overlay"
            data-streamdown={dataStreamdown}
            className={cn(
              "flex items-center gap-0.5 rounded-lg border border-border/80 bg-popover/80 p-0.5 text-popover-foreground shadow-sm transition-opacity duration-150 ease-out motion-reduce:transition-none",
              visible
                ? "pointer-events-auto opacity-100 backdrop-blur-xs"
                : "pointer-events-auto opacity-100 backdrop-blur-xs [@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:backdrop-blur-none group-hover/block:pointer-events-auto group-hover/block:opacity-100 group-hover/block:backdrop-blur-xs group-focus-within/block:pointer-events-auto group-focus-within/block:opacity-100 group-focus-within/block:backdrop-blur-xs",
            )}
          >
            {children}
          </div>
        </div>
      </div>
    </MessageBlockActionBarStyleContext>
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
  const { placement, tone } = useContext(MessageBlockActionBarStyleContext)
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
        "inline-flex cursor-pointer items-center justify-center rounded-md bg-transparent transition-colors duration-150 ease-out focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40 motion-reduce:transition-none [&_svg]:size-3.5",
        placement === "overlay" ? "size-7" : "size-6",
        tone === "code"
          ? [
              "text-(--code-block-fg,#e1e4e8)/65",
              "hover:text-(--code-block-fg,#e1e4e8) focus-visible:text-(--code-block-fg,#e1e4e8)",
            ]
          : "text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:text-foreground",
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
          className="inline-flex shrink-0 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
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

export interface MermaidZoomControls {
  canZoomOut: boolean
  isDefault: boolean
  canZoomIn: boolean
  zoomOut: () => void
  reset: () => void
  zoomIn: () => void
}

export function renderMermaidZoomButtons({
  zoom,
  size,
  className,
  iconClassName,
}: {
  zoom: MermaidZoomControls
  size: "icon" | "icon-sm"
  className: string
  iconClassName?: string
}) {
  return (
    <>
      <IconButton
        variant="ghost"
        size={size}
        className={className}
        tooltip={community_messages_zoom_out()}
        disabled={!zoom.canZoomOut}
        onClick={zoom.zoomOut}
      >
        <MinusIcon className={iconClassName} />
      </IconButton>
      <IconButton
        variant="ghost"
        size={size}
        className={className}
        tooltip={community_messages_zoom_reset()}
        disabled={zoom.isDefault}
        onClick={zoom.reset}
      >
        <RotateCcwIcon className={iconClassName} />
      </IconButton>
      <IconButton
        variant="ghost"
        size={size}
        className={className}
        tooltip={community_messages_zoom_in()}
        disabled={!zoom.canZoomIn}
        onClick={zoom.zoomIn}
      >
        <PlusIcon className={iconClassName} />
      </IconButton>
    </>
  )
}
