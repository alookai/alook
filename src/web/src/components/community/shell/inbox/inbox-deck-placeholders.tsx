"use client"

import type { ComponentProps, ReactNode } from "react"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { cn } from "@/lib/utils"
import styles from "./community-inbox-popover.module.css"
import { InboxWorkPendingInputSkeleton } from "./inbox-work-pending-input-skeleton"

const workThreadCardLazy = createPreloadableLazy(
  () => import("./inbox-work-thread-card").then((mod) => mod.InboxWorkThreadCard),
  undefined, { label: "work thread" },
)
const WorkThreadCard = workThreadCardLazy.Component

export function preloadInboxWorkThreadCard(): void {
  void workThreadCardLazy.preload().catch(() => undefined)
}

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

const MESSAGE_ROW_SKELETONS = [
  { key: "r1", opacity: "", avatar: true, name: "w-24", time: "w-10", lines: ["w-11/12", "w-3/4"] },
  { key: "r2", opacity: "opacity-70", avatar: true, name: "w-20", time: "w-9", lines: ["w-5/6", "w-2/3"] },
  { key: "r3", opacity: "opacity-40", avatar: false, name: "", time: "", lines: ["w-1/2"] },
] as const

function InboxCardMessageRowsSkeleton() {
  return (
    <>
      {MESSAGE_ROW_SKELETONS.map((row) => (
        <div key={row.key} className={cn("flex items-start gap-2", row.opacity)}>
          {row.avatar ? <Skeleton className="size-8 shrink-0 rounded-full" /> : <div className="w-8 shrink-0" />}
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            {row.avatar && (
              <div className="flex items-center gap-2">
                <Skeleton className={cn("h-3 rounded", row.name)} />
                <Skeleton className={cn("h-2.5 rounded opacity-70", row.time)} />
              </div>
            )}
            {row.lines.map((width) => (
              <Skeleton key={width} className={cn("h-3.5 rounded", width)} />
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

export function InboxWorkThreadCardSkeleton({
  needsInput = false,
  showComposer = true,
}: {
  needsInput?: boolean
  showComposer?: boolean
}) {
  return (
    <SkeletonGroup
      role="status"
      aria-label={needsInput ? "Loading Workbench prompt" : "Loading Workbench thread"}
      data-slot="inbox-work-thread-card-skeleton"
      className="flex min-h-0 flex-1 flex-col"
    >
      <InboxCardHeaderSkeleton
        titleClassName="w-36 max-w-[65%]"
        subtitleClassName="w-20"
        trailing={needsInput ? <Skeleton className="h-6 w-20 shrink-0 rounded-full" /> : DEFAULT_HEADER_TRAILING}
      />
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden px-3.5 pt-2 pb-6">
        {needsInput ? <InboxWorkPendingInputSkeleton /> : <InboxCardMessageRowsSkeleton />}
      </div>
      {showComposer && (
        <div className="shrink-0 px-3 pt-1 pb-3">
          <Skeleton className="h-12 w-full rounded-(--community-composer-top-radius) opacity-75" />
        </div>
      )}
    </SkeletonGroup>
  )
}

export function LazyInboxWorkThreadCard(props: ComponentProps<typeof WorkThreadCard>) {
  return <WorkThreadCard {...props} loadControl={{
    active: props.isActive && !props.isPreviewOnly,
    inactive: <WorkThreadFrame />,
    fallback: (
      <WorkThreadFrame>
        <InboxWorkThreadCardSkeleton needsInput={props.workThread.needsInput} />
      </WorkThreadFrame>
    ),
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
            <InboxCardHeaderSkeleton
              titleClassName="w-2/5"
              subtitleClassName="w-1/4"
              trailing={DEFAULT_HEADER_TRAILING}
            />
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden px-3.5 py-2.5">
              <InboxCardMessageRowsSkeleton />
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
