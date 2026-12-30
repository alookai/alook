"use client"

import type { ReactNode } from "react"
import { agents_preview_my_bots } from "#paraglide/messages/agents_preview_my_bots"
import { Card } from "@/components/ui/card"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { HomeMobileHeader } from "../home-mobile-header"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"
import type { BotListController } from "./bot-list-types"

function BotCardSkeleton() {
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex items-start justify-between gap-3">
        <Skeleton className="size-10 shrink-0 rounded-full" />
        <div className="flex min-w-0 flex-1 flex-wrap items-start gap-x-3 gap-y-2.5 sm:items-end">
          <div className="flex min-w-0 flex-1 flex-col gap-1 sm:min-w-55">
            <Skeleton className="h-6 w-40 max-w-full rounded" />
            <Skeleton className="h-4 w-48 max-w-full rounded" />
          </div>
        </div>
        <Skeleton className="size-8 shrink-0 rounded-md" />
      </div>
    </Card>
  )
}

export function BotListSkeleton({
  onBack,
  reserveBackSlot = false,
  activeTab = "manage",
  usageSlot,
}: {
  onBack?: () => void
  reserveBackSlot?: boolean
  activeTab?: BotListController["activeTab"]
  usageSlot?: ReactNode
} = {}) {
  const showBackBar = reserveBackSlot || Boolean(onBack)
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <HomeMobileHeader title={agents_preview_my_bots()} reserveBackSlot={showBackBar} />
      <ScrollArea className="min-h-0 flex-1" viewportClassName="scroll-fade-y scroll-fade-4" contentClassName="flex flex-col gap-6 p-6">
        <SkeletonGroup data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex flex-col gap-6`}>
          <header className="flex items-center justify-between gap-4">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <Skeleton className={showBackBar ? "hidden h-6 w-24 rounded sm:block" : "h-6 w-24 rounded"} />
              <Skeleton className="h-4 w-full max-w-80 rounded" />
            </div>
            <div className="flex items-center gap-1">
              <Skeleton className="size-9 rounded-md" />
              <Skeleton className="h-9 w-28 rounded-md" />
            </div>
          </header>
          <Skeleton className="h-11 w-48 rounded-lg sm:h-9" />
          {activeTab === "usage" ? (
            usageSlot ?? null
          ) : (
            <div className="flex flex-col gap-6">
              <div className="flex flex-col gap-3 rounded-lg p-1">
                <div className="flex h-7 items-center gap-2 px-1">
                  <Skeleton className="size-3 rounded" />
                  <Skeleton className="size-3.5 rounded" />
                  <Skeleton className="h-3 w-28 rounded" />
                  <Skeleton className="size-1.5 rounded-full" />
                  <Skeleton className="ml-auto h-7 w-20 rounded-md" />
                </div>
                <div className="flex flex-col gap-3">
                  <BotCardSkeleton />
                  <BotCardSkeleton />
                  <BotCardSkeleton />
                </div>
              </div>
            </div>
          )}
        </SkeletonGroup>
      </ScrollArea>
    </div>
  )
}
