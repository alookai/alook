"use client"

import { AlookLoading } from "@/components/brand/alook-loading/alook-loading"
import { cn } from "@/lib/utils"

export function PageLoadingOverlay({
  title,
  label = "Opening page…",
  compact = false,
  testId,
  className,
}: {
  title?: string
  label?: string
  compact?: boolean
  testId?: string
  className?: string
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid={testId}
      className={cn(
        "flex flex-1 flex-col items-center justify-center bg-background px-6 text-center select-none",
        compact ? "gap-2 py-8" : "gap-3 py-12",
        className,
      )}
    >
      <div
        aria-hidden="true"
        className={cn(
          "flex items-center justify-center",
          compact ? "h-28 w-32" : "h-32 w-40 sm:h-36 sm:w-44",
        )}
      >
        <AlookLoading
          size={compact ? 128 : 168}
          label={label}
          className={compact ? undefined : "scale-90 sm:scale-100"}
        />
      </div>
      <div className="flex max-w-xs flex-col items-center gap-1">
        {title && (
          <p className="w-full truncate text-sm font-medium tracking-tight text-foreground">
            {title}
          </p>
        )}
        <p className="text-xs text-muted-foreground">{label}</p>
      </div>
    </div>
  )
}
