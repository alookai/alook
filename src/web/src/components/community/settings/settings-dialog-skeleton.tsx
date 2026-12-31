"use client"

import { community_settings_close_tooltip } from "#paraglide/messages/community_settings_close_tooltip"
import { X } from "@/components/icons/lucide"
import { IconButton } from "@/components/ui/icon-button"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import styles from "./settings-shell.module.css"

const NAV_SKELETON_COUNT = 5
const SHIMMER_DELAY_CLASS = cn(
  styles.skeletonShimmerDelayed,
  "motion-reduce:animate-none motion-reduce:opacity-100",
)

export function SettingsDialogSkeleton({
  onClose,
  titleId,
  label,
}: {
  onClose: () => void
  titleId?: string
  label: string
}) {
  return (
    <SkeletonGroup
      role="status"
      aria-label={label}
      aria-busy="true"
      className={`grid min-h-0 w-full flex-1 gap-0 alook-rounded-inherit ${styles.shell}`}
    >
      <header className="col-start-1 row-start-1 flex h-16 min-w-0 items-center px-4 sm:col-start-2 sm:px-8">
        <div className="min-w-0 flex-1">
          {titleId && <span id={titleId} className="sr-only">{label}</span>}
          <div aria-hidden="true" className={cn("mx-auto w-full max-w-xl", SHIMMER_DELAY_CLASS)}>
            <Skeleton className="h-5 w-32 rounded" />
          </div>
        </div>
        <IconButton
          variant="ghost"
          size="icon-sm"
          className="size-11 sm:size-8"
          onClick={onClose}
          tooltip={community_settings_close_tooltip()}
          data-testid={tid.settingsClose}
        >
          <X className="size-4" />
        </IconButton>
      </header>

      <div
        aria-hidden="true"
        style={{ background: "var(--settings-frame, var(--sidebar))" }}
        className="col-start-1 row-start-2 flex min-h-0 min-w-0 items-center gap-1 px-3 pb-3 sm:row-span-2 sm:row-start-1 sm:flex-col sm:items-stretch sm:gap-2 sm:px-4 sm:pt-15 sm:pb-4"
      >
        {Array.from({ length: NAV_SKELETON_COUNT }).map((_, index) => (
          <Skeleton
            key={index}
            className={cn("h-11 flex-1 rounded-md sm:h-9 sm:w-full sm:flex-none", SHIMMER_DELAY_CLASS)}
          />
        ))}
      </div>

      <div
        aria-hidden="true"
        className="col-start-1 row-start-3 min-h-0 min-w-0 bg-background px-4 pt-6 pb-4 sm:col-start-2 sm:row-start-2 sm:rounded-tl-xl sm:p-8 sm:pt-4"
      >
        <div className={cn("mx-auto w-full max-w-xl space-y-6", SHIMMER_DELAY_CLASS)}>
          <div className="flex items-center gap-4">
            <Skeleton className="size-16 shrink-0 rounded-full" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-4 w-36 rounded" />
              <Skeleton className="h-3.5 w-24 rounded opacity-70" />
            </div>
          </div>
          <div className="space-y-2">
            <Skeleton className="h-3.5 w-24 rounded" />
            <Skeleton className="h-10 w-full rounded-md" />
          </div>
          <div className="space-y-2">
            <Skeleton className="h-3.5 w-28 rounded" />
            <Skeleton className="h-20 w-full rounded-md" />
          </div>
        </div>
      </div>
    </SkeletonGroup>
  )
}
