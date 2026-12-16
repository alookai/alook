import type { ReactNode } from "react"
import type { LucideIcon } from "lucide-react"
import { cn } from "@/lib/utils"

// Empty state — holds the frame, teaches what goes here (DESIGN.md).
export function EmptyState({
  icon: Icon,
  label,
  description,
  action,
  actionClassName,
  compact = false,
}: {
  icon: LucideIcon
  label: string
  description?: string
  action?: ReactNode
  actionClassName?: string
  compact?: boolean
}) {
  return (
    <div
      data-slot="empty-state"
      data-compact={compact ? "" : undefined}
      className={cn(
        "flex flex-1 flex-col items-center justify-center text-center",
        compact ? "gap-2 px-3 py-6" : "gap-3 py-12",
      )}
    >
      <div
        data-slot="empty-state-icon"
        className={cn(
          "grid place-items-center rounded-full bg-muted text-muted-foreground",
          compact ? "size-10" : "size-14",
        )}
      >
        <Icon aria-hidden="true" className={compact ? "size-5" : "size-7"} />
      </div>
      <p className="max-w-65 text-sm text-muted-foreground">{label}</p>
      {description ? (
        <p
          className={cn(
            "max-w-xs text-xs leading-relaxed text-muted-foreground/80",
            compact ? "-mt-1" : "-mt-1.5",
          )}
        >
          {description}
        </p>
      ) : null}
      {action ? (
        <div
          data-slot="empty-state-action"
          className={cn(
            "flex flex-wrap items-center justify-center gap-2",
            compact ? "mt-2" : "mt-1",
            actionClassName,
          )}
        >
          {action}
        </div>
      ) : null}
    </div>
  )
}
