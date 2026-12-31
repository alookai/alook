"use client"

import type { ReactNode } from "react"
import {
  community_shell_inbox_loading_unread_channels,
} from "#paraglide/messages/community_shell_inbox_loading_unread_channels"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"
import styles from "./community-inbox-popover.module.css"

function InboxCardHeaderSkeleton({
  titleClassName,
  subtitleClassName,
  trailing,
}: {
  titleClassName: string
  subtitleClassName: string
  trailing: ReactNode
}) {
  return (
    <div className="flex min-w-0 shrink-0 items-center justify-between gap-2 px-3.5 pt-2.5 pb-1.5">
      <div className="flex min-w-0 flex-1 items-center gap-2 py-0.5">
        <Skeleton className="size-8 shrink-0 rounded-lg" />
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <Skeleton className={cn("h-3.5 rounded", titleClassName)} />
          <Skeleton className={cn("h-2.5 rounded opacity-70", subtitleClassName)} />
        </div>
      </div>
      {trailing}
    </div>
  )
}

export const INBOX_MESSAGE_SKELETON_ROWS = [
  { key: "r1", opacity: 0.94, toneVar: "var(--r-w)", nameWidth: "34%", lines: ["94%", "78%"] },
  { key: "r2", opacity: 0.76, toneVar: "var(--r-c)", nameWidth: "28%", lines: ["88%", "68%"] },
  { key: "r3", opacity: 0.56, toneVar: "var(--r-s)", nameWidth: "36%", lines: ["74%"] },
  { key: "r4", opacity: 0.36, toneVar: "var(--r-w)", nameWidth: "30%", lines: ["86%", "62%"] },
  { key: "r5", opacity: 0.2, toneVar: "var(--r-c)", nameWidth: "34%", lines: ["70%"] },
] as const

const INBOX_ACTIVE_SKELETON_ROW_COUNT = 3

export function InboxMessageRowsSkeleton() {
  return (
    <>
      {INBOX_MESSAGE_SKELETON_ROWS.slice(0, INBOX_ACTIVE_SKELETON_ROW_COUNT).map((row, index) => (
        <div
          key={row.key}
          data-row-index={index}
          className="flex items-start gap-2"
          style={{ opacity: row.opacity }}
        >
          <Skeleton className="size-8 shrink-0 rounded-full" />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Skeleton className="h-3 rounded-full" style={{ width: row.nameWidth }} />
            {row.lines.map((width) => (
              <Skeleton key={width} className="h-3 rounded-full" style={{ width }} />
            ))}
          </div>
        </div>
      ))}
    </>
  )
}

const DEFAULT_HEADER_TRAILING = (
  <div className="flex shrink-0 items-center gap-1.5">
    <Skeleton className="h-6 w-6 rounded-full" />
    <Skeleton className="size-8 rounded-full" />
  </div>
)

export function InboxUnreadsSkeleton({ showComposer = true }: { showComposer?: boolean }) {
  return (
    <div
      role="status"
      aria-label={community_shell_inbox_loading_unread_channels()}
      data-fanned="true"
      data-fan-depth="2"
      className={cn(styles.deckRoot, "pointer-events-none relative flex min-h-0 flex-col overflow-visible")}
    >
      <div className={cn("relative flex min-h-0 flex-col", styles.deckContainer)}>
        <div className={cn(styles.deckViewport, "min-h-0 w-full shrink")}>
          <div
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-0 overflow-hidden rounded-3xl",
              styles.deckCard,
              styles.deckSkeletonFar,
            )}
          />
          <div
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-0 overflow-hidden rounded-3xl",
              styles.deckCard,
              styles.deckSkeletonBack,
            )}
          />
          <div
            className={cn(
              "pointer-events-auto relative flex h-full min-h-0 flex-col overflow-hidden rounded-3xl",
              styles.deckCard,
            )}
          >
            <InboxCardHeaderSkeleton
              titleClassName="w-2/5"
              subtitleClassName="w-1/4"
              trailing={DEFAULT_HEADER_TRAILING}
            />
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden px-3.5 py-2.5">
              <InboxMessageRowsSkeleton />
            </div>
            {showComposer && (
              <div className="shrink-0 px-3 pt-1 pb-3">
                <Skeleton className="h-11 w-full rounded-full opacity-75" />
              </div>
            )}
          </div>
        </div>
      </div>
      <div aria-hidden="true" className={cn("flex min-h-7 shrink-0 items-center justify-center pt-1.5 pb-0.5", styles.deckDotsRow)}>
        <div className={cn("inline-flex h-5 items-center gap-1.5 rounded-full px-2.5", styles.floatingPill)}>
          <Skeleton className="size-1.5 rounded-full" />
          <Skeleton className="size-1.5 rounded-full opacity-50" />
          <Skeleton className="size-1.5 rounded-full opacity-35" />
        </div>
      </div>
    </div>
  )
}
