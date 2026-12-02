"use client"

import type { ComponentProps, ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"

export type IconButtonSize = "icon" | "icon-xs" | "icon-sm" | "icon-lg"

export type IconButtonProps = Omit<ComponentProps<typeof Button>, "size" | "title"> & {
  size?: IconButtonSize
  tooltip: ReactNode
  tooltipSide?: ComponentProps<typeof TooltipContent>["side"]
  tooltipAlign?: ComponentProps<typeof TooltipContent>["align"]
  tooltipSideOffset?: number
  title?: never
}

/**
 * Standalone icon-only button with an accessible, hover-gated `<Tooltip>`.
 *
 * - Automatically derives `aria-label` from `tooltip` when `tooltip` is a string
 *   and `aria-label` is not explicitly provided.
 * - On touch / non-hover devices (`!useHoverCapable()`), renders a plain `<Button>`
 *   with `aria-label` preserved and zero `<Tooltip>` portal overhead.
 * - When `disabled` is true on hover-capable devices, wraps the disabled `<Button>`
 *   in a focusable/hoverable trigger span so disabled tooltip explanations remain
 *   accessible while preserving the native `disabled` attribute.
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
  size = "icon",
  tooltip,
  tooltipSide,
  tooltipAlign,
  tooltipSideOffset,
  disabled,
  "aria-label": ariaLabel,
  ...props
}: IconButtonProps) {
  const hoverCapable = useHoverCapable()
  const resolvedAriaLabel = ariaLabel ?? (typeof tooltip === "string" ? tooltip : undefined)
  const hasTooltip = tooltip !== null && tooltip !== undefined && tooltip !== "" && tooltip !== false

  const button = (
    <Button
      size={size}
      disabled={disabled}
      aria-label={resolvedAriaLabel}
      {...props}
    />
  )

  if (!hoverCapable || !hasTooltip) {
    return button
  }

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
        <TooltipContent
          side={tooltipSide}
          align={tooltipAlign}
          sideOffset={tooltipSideOffset}
        >
          {tooltip}
        </TooltipContent>
      </Tooltip>
    )
  }

  return (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipContent
        side={tooltipSide}
        align={tooltipAlign}
        sideOffset={tooltipSideOffset}
      >
        {tooltip}
      </TooltipContent>
    </Tooltip>
  )
}
