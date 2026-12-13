"use client"

import {
  useCallback,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type Ref,
} from "react"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import {
  markHoverTooltipClosed,
  useHoverTooltipDelay,
} from "@/hooks/use-hover-tooltip-delay"

export type IconButtonSize = "icon" | "icon-xs" | "icon-sm" | "icon-lg"

export type IconButtonProps = Omit<ComponentProps<typeof Button>, "size" | "title"> & {
  size?: IconButtonSize
  tooltip: ReactNode
  tooltipSide?: ComponentProps<typeof TooltipContent>["side"]
  tooltipAlign?: ComponentProps<typeof TooltipContent>["align"]
  tooltipSideOffset?: number
  /**
   * Keep the tooltip hoverable and keyboard-focusable while `disabled` is true
   * (for example, to explain why an action is unavailable). Uses a stable wrapper
   * span so toggling `disabled` never remounts the underlying `<button>`.
   */
  tooltipWhenDisabled?: boolean
  title?: never
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (!ref) return
  if (typeof ref === "function") {
    ref(value)
  } else {
    ref.current = value
  }
}

/**
 * Standalone icon-only button with an accessible, hover-gated `<Tooltip>`.
 *
 * - Automatically derives `aria-label` from `tooltip` when `tooltip` is a string
 *   and `aria-label` is not explicitly provided.
 * - On touch / non-hover devices (`!useHoverCapable()`), never mounts a `<Tooltip>`
 *   portal while preserving `aria-label` and stable DOM identity.
 * - Mounts `<Tooltip>` lazily on hover/focus so resting lists/sidebars incur
 *   zero Base UI portal or window listener overhead and toggling `disabled` never
 *   remounts the underlying `<button>` DOM node.
 * - Pass `tooltipWhenDisabled` when a disabled button carries an explanation
 *   tooltip that must remain hoverable and focusable while keeping native `disabled`.
 *
 * **Base UI composition guardrail**: Use `IconButton` ONLY for standalone icon
 * buttons. NEVER pass `<IconButton />` into a Base UI trigger's `render={...}`
 * prop (`DropdownMenuTrigger`, `PopoverTrigger`, `DialogClose`, `SheetClose`),
 * because Base UI requires the `render` target to forward DOM refs/props directly
 * to the `<button>`. For composite triggers, chain `render` props directly:
 *
 * ```tsx
 * <Tooltip>
 *   <DropdownMenuTrigger render={<TooltipTrigger render={<Button size="icon-sm" ... />} />} />
 *   <TooltipContent>More actions</TooltipContent>
 * </Tooltip>
 * ```
 */
export function IconButton({
  ref,
  size = "icon",
  tooltip,
  tooltipSide,
  tooltipAlign,
  tooltipSideOffset,
  tooltipWhenDisabled = false,
  disabled,
  "aria-label": ariaLabel,
  onPointerEnter,
  onPointerLeave,
  onPointerDown,
  onFocus,
  onBlur,
  onKeyDown,
  ...props
}: IconButtonProps) {
  const hoverCapable = useHoverCapable()
  const resolvedAriaLabel = ariaLabel ?? (typeof tooltip === "string" ? tooltip : undefined)
  const hasTooltip = tooltip !== null && tooltip !== undefined && tooltip !== "" && tooltip !== false
  const tooltipActive = hoverCapable && hasTooltip

  const wrapperRef = useRef<HTMLSpanElement | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const { schedule: scheduleHoverDelay, cancel: clearHoverTimer } = useHoverTooltipDelay()
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null)

  const setButtonRef = useCallback(
    (node: HTMLButtonElement | null) => {
      buttonRef.current = node
      assignRef(ref, node)
    },
    [ref],
  )

  const showTooltip = () => {
    clearHoverTimer()
    if (!tooltipActive) return
    const nextAnchor = tooltipWhenDisabled && disabled ? wrapperRef.current : buttonRef.current
    if (nextAnchor) setAnchorEl(nextAnchor)
  }

  const scheduleHoverTooltip = () => {
    clearHoverTimer()
    if (!tooltipActive) return
    scheduleHoverDelay(showTooltip)
  }

  const hideTooltip = () => {
    clearHoverTimer()
    setAnchorEl((current) => {
      if (current !== null) markHoverTooltipClosed()
      return null
    })
  }

  const isTooltipOpen = tooltipActive && anchorEl !== null && (tooltipWhenDisabled || !disabled)

  const tooltipPortal = isTooltipOpen ? (
    <Tooltip open>
      <TooltipContent
        anchor={anchorEl}
        side={tooltipSide}
        align={tooltipAlign}
        sideOffset={tooltipSideOffset}
      >
        {tooltip}
      </TooltipContent>
    </Tooltip>
  ) : null

  if (tooltipWhenDisabled) {
    return (
      <>
        <span
          ref={wrapperRef}
          data-slot={disabled ? "icon-button-disabled-trigger" : "icon-button-wrapper"}
          className={disabled ? "inline-flex shrink-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring" : "contents"}
          tabIndex={disabled && tooltipActive ? 0 : undefined}
          onPointerEnter={(event) => {
            if (event.pointerType === "touch") return
            scheduleHoverTooltip()
          }}
          onPointerLeave={hideTooltip}
          onPointerDown={hideTooltip}
          onFocus={showTooltip}
          onBlur={hideTooltip}
          onKeyDown={(event) => {
            if (event.key === "Escape") hideTooltip()
          }}
        >
          <Button
            ref={setButtonRef}
            size={size}
            disabled={disabled}
            aria-label={resolvedAriaLabel}
            onPointerEnter={onPointerEnter}
            onPointerLeave={onPointerLeave}
            onPointerDown={onPointerDown}
            onFocus={onFocus}
            onBlur={onBlur}
            onKeyDown={onKeyDown}
            {...props}
          />
        </span>
        {tooltipPortal}
      </>
    )
  }

  return (
    <>
      <Button
        ref={setButtonRef}
        size={size}
        disabled={disabled}
        aria-label={resolvedAriaLabel}
        onPointerEnter={(event) => {
          onPointerEnter?.(event)
          if (event.pointerType === "touch") return
          scheduleHoverTooltip()
        }}
        onPointerLeave={(event) => {
          onPointerLeave?.(event)
          hideTooltip()
        }}
        onPointerDown={(event) => {
          onPointerDown?.(event)
          hideTooltip()
        }}
        onFocus={(event) => {
          onFocus?.(event)
          showTooltip()
        }}
        onBlur={(event) => {
          onBlur?.(event)
          hideTooltip()
        }}
        onKeyDown={(event) => {
          onKeyDown?.(event)
          if (event.key === "Escape") hideTooltip()
        }}
        {...props}
      />
      {tooltipPortal}
    </>
  )
}
