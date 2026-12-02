"use client"

import type { MouseEventHandler, ReactNode } from "react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { cn } from "@/lib/utils"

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
  return (
    <div
      data-slot="message-block-action-bar-sticky"
      className={cn(
        "pointer-events-none sticky top-1.5 z-20 flex h-0 w-full items-start justify-end overflow-visible pr-1.5",
        className,
      )}
    >
      <div
        role="toolbar"
        aria-label={ariaLabel}
        data-slot="message-block-action-bar"
        data-streamdown={dataStreamdown}
        className={cn(
          "flex items-center gap-0.5 rounded-lg border border-border bg-popover/90 p-0.5 text-popover-foreground shadow-sm backdrop-blur-xs transition-opacity duration-150 ease-out motion-reduce:transition-none",
          visible
            ? "pointer-events-auto opacity-100"
            : "pointer-events-auto opacity-100 [@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:opacity-0 group-hover/block:pointer-events-auto group-hover/block:opacity-100 group-focus-within/block:pointer-events-auto group-focus-within/block:opacity-100",
        )}
      >
        {children}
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
  const button = (
    <button
      type="button"
      data-slot="message-block-action-button"
      data-streamdown={dataStreamdown}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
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
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              data-slot="icon-button-disabled-trigger"
              className="inline-flex shrink-0"
              tabIndex={0}
            />
          }
        >
          {button}
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    )
  }

  return (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}
