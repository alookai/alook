"use client"

import type { ReactNode } from "react"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import styles from "./invite-shell-frame.module.css"

export function InviteShellFrame({
  className,
  scopeDomProps,
  backdrop,
  children,
}: {
  className?: string
  scopeDomProps?: Record<string, unknown> | null
  backdrop?: ReactNode
  children: ReactNode
}) {
  const scopeClassName =
    scopeDomProps && typeof scopeDomProps.className === "string"
      ? scopeDomProps.className
      : ""
  return (
    <div
      data-alook="invite-landing"
      {...scopeDomProps}
      className={`relative flex h-dvh flex-col overflow-hidden bg-background text-center${scopeClassName ? ` ${scopeClassName}` : ""}${className ? ` ${className}` : ""}`}
    >
      {backdrop}
      <ScrollArea
        className="relative z-10 min-h-0 w-full flex-1"
        viewportClassName="size-full"
        contentClassName={`${styles.safeContent} flex min-h-full w-full flex-col items-center`}
      >
        <div
          data-alook="invite-landing-card"
          className={`my-auto flex w-full max-w-sm flex-col items-center${backdrop ? ` ${styles.cardSurface}` : ""}`}
        >
          {children}
        </div>
      </ScrollArea>
    </div>
  )
}

export function InviteLoadingSkeleton() {
  return (
    <SkeletonGroup className="flex w-full flex-col items-center">
      <Skeleton className="size-21 rounded-2xl" />
      <Skeleton className="mt-5 h-3 w-28 rounded" />
      <Skeleton className="mt-1 h-10 w-56 rounded" />
      <div className="mt-3 flex w-full max-w-xs flex-col items-center gap-1.5">
        <Skeleton className="h-3.5 w-64 max-w-full rounded" />
        <Skeleton className="h-3.5 w-48 max-w-full rounded" />
      </div>
      <div className="mt-4 flex h-5 items-center gap-1.5">
        <Skeleton className="h-3.5 w-16 rounded" />
        <Skeleton className="size-5 rounded-full" />
        <Skeleton className="h-3.5 w-20 rounded" />
      </div>
      <Skeleton className="mt-6 h-11 w-full rounded-xl" />
      <div className="mt-4 flex h-5 items-center gap-2">
        <div className="flex -space-x-1.5">
          <Skeleton className="size-5 rounded-full ring-2 ring-background" />
          <Skeleton className="size-5 rounded-full ring-2 ring-background" />
          <Skeleton className="size-5 rounded-full ring-2 ring-background" />
        </div>
        <Skeleton className="h-3 w-20 rounded" />
      </div>
      <Skeleton className="mt-3 h-3 w-32 rounded" />
    </SkeletonGroup>
  )
}
