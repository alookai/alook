"use client"

import type { ComponentProps, ReactNode } from "react"
import { Skeleton } from "@/components/ui/skeleton"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { cn } from "@/lib/utils"
import styles from "./community-inbox-popover.module.css"

const WorkThreadCard = createPreloadableLazy(
  () => import("./inbox-work-thread-card").then((mod) => mod.InboxWorkThreadCard),
  undefined, { label: "work thread" },
).Component

function WorkThreadFrame({ children }: { children?: ReactNode }) {
  return (
    <article
      data-slot="inbox-deck-card"
      data-work-thread="true"
      className={cn(
        "flex h-full min-h-0 flex-col overflow-hidden rounded-3xl text-card-foreground",
        styles.deckCard,
      )}
    >
      {children}
    </article>
  )
}

export function LazyInboxWorkThreadCard(props: ComponentProps<typeof WorkThreadCard>) {
  return <WorkThreadCard {...props} loadControl={{
    active: props.isActive && !props.isPreviewOnly,
    inactive: <WorkThreadFrame />,
    wrapStatus: status => <WorkThreadFrame>{status}</WorkThreadFrame>,
  }} />
}

export function InboxUnreadsSkeleton({ showComposer = true }: { showComposer?: boolean }) {
  return (
    <div
      role="status"
      aria-label="Loading unread channels"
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
            <div className="flex shrink-0 items-center gap-2 px-3.5 pt-2.5 pb-1.5">
              <Skeleton className="size-8 shrink-0 rounded-lg" />
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <Skeleton className="h-3.5 w-2/5 rounded" />
                <Skeleton className="h-2.5 w-1/4 rounded opacity-70" />
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Skeleton className="h-6 w-6 rounded-full" />
                <Skeleton className="size-8 rounded-full" />
              </div>
            </div>
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden px-3.5 py-2.5">
              <div className="flex items-start gap-2">
                <Skeleton className="size-8 shrink-0 rounded-full" />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="flex items-center gap-2">
                    <Skeleton className="h-3 w-24 rounded" />
                    <Skeleton className="h-2.5 w-10 rounded opacity-65" />
                  </div>
                  <Skeleton className="h-3.5 w-11/12 rounded" />
                  <Skeleton className="h-3.5 w-4/5 rounded" />
                </div>
              </div>
              <div className="flex items-start gap-2 opacity-70">
                <Skeleton className="size-8 shrink-0 rounded-full" />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="flex items-center gap-2">
                    <Skeleton className="h-3 w-20 rounded" />
                    <Skeleton className="h-2.5 w-9 rounded opacity-65" />
                  </div>
                  <Skeleton className="h-3.5 w-5/6 rounded" />
                  <Skeleton className="h-3.5 w-3/5 rounded" />
                </div>
              </div>
              <div className="flex items-start gap-2 opacity-40">
                <div className="w-8 shrink-0" />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <Skeleton className="h-3.5 w-1/2 rounded" />
                </div>
              </div>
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
