"use client"

import { Progress as ProgressPrimitive } from "@base-ui/react/progress"
import { cn } from "@/lib/utils"

function Progress({
  className, trackClassName, indicatorClassName, children, value, ...props
}: ProgressPrimitive.Root.Props & { trackClassName?: string; indicatorClassName?: string }) {
  return (
    <ProgressPrimitive.Root value={value} data-slot="progress" className={cn("flex flex-wrap gap-2", className)} {...props}>
      {children}
      <ProgressPrimitive.Track
        data-slot="progress-track"
        className={cn(
          "relative flex h-2.5 w-full items-center overflow-x-hidden rounded-full",
          "bg-muted shadow-(--tn-recessed-shadow)",
          trackClassName,
        )}
      >
        <ProgressPrimitive.Indicator
          data-slot="progress-indicator"
          className={cn(
            "h-full rounded-full bg-primary transition-transform duration-150 motion-reduce:transition-none",
            indicatorClassName,
          )}
        />
      </ProgressPrimitive.Track>
    </ProgressPrimitive.Root>
  )
}

function ProgressLabel({ className, ...props }: ProgressPrimitive.Label.Props) {
  return <ProgressPrimitive.Label className={cn("text-sm font-medium", className)} data-slot="progress-label" {...props} />
}

export { Progress, ProgressLabel }
