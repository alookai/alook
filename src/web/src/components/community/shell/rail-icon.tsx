import type React from "react"
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip"
import { RailIndicator } from "./rail-indicator"

export function RailIcon({
  label,
  round,
  accent,
  muted,
  active,
  onClick,
  href,
  target,
  rel,
  tooltip,
  testId,
  onboardingTarget,
}: {
  label: React.ReactNode
  round?: boolean
  accent?: boolean
  muted?: boolean
  active?: boolean
  onClick?: () => void
  href?: string
  target?: React.HTMLAttributeAnchorTarget
  rel?: string
  tooltip?: string
  testId?: string
  onboardingTarget?: string
}) {
  const controlClassName = [
    "grid size-10 shrink-0 place-items-center transition-all duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
    round ? "rounded-[20px]" : "rounded-xl",
    active
      ? "rounded-2xl bg-primary text-primary-foreground"
      : accent
        ? "border border-dashed border-foreground/15 text-muted-foreground hover:border-foreground/30 hover:text-foreground hover:bg-accent hover:rounded-2xl"
        : muted
          ? "bg-secondary text-muted-foreground hover:bg-accent hover:text-foreground hover:rounded-2xl"
          : "bg-secondary text-foreground hover:bg-accent hover:rounded-2xl",
  ].join(" ")

  const control = href ? (
    <a
      href={href}
      target={target}
      rel={rel}
      data-testid={testId}
      aria-label={tooltip}
      onClick={onClick}
      className={controlClassName}
    >
      {label}
    </a>
  ) : (
    <button
      data-testid={testId}
      aria-label={tooltip}
      onClick={onClick}
      className={controlClassName}
    >
      {label}
    </button>
  )

  const btn = (
    <div
      className="group relative flex w-full justify-center"
      data-onboarding-target={onboardingTarget}
    >
      <RailIndicator active={active} />
      {control}
    </div>
  )

  if (!tooltip) return btn

  return (
    <Tooltip>
      <TooltipTrigger render={btn} />
      <TooltipContent side="right" sideOffset={8}>{tooltip}</TooltipContent>
    </Tooltip>
  )
}
