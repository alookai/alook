"use client"

import { community_bots_pii_loading_privacy } from "#paraglide/messages/community_bots_pii_loading_privacy"
import { community_bots_privacy_heading } from "#paraglide/messages/community_bots_privacy_heading"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { HomeMobileHeader } from "../home-mobile-header"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"

export function BotPiiSkeleton({
  reserveBackSlot = false,
  includeHeader = true,
  label = community_bots_pii_loading_privacy(),
}: {
  reserveBackSlot?: boolean
  includeHeader?: boolean
  label?: string
} = {}) {
  return (
    <div role="status" aria-busy="true" aria-label={label} className="flex min-h-0 flex-1 flex-col">
      {includeHeader && (
        <HomeMobileHeader title={community_bots_privacy_heading()} reserveBackSlot={reserveBackSlot} />
      )}
      <ScrollArea className="min-h-0 flex-1" viewportClassName="min-h-0 flex-1 scroll-fade-y scroll-fade-4" contentClassName="flex min-h-full flex-col p-4 sm:p-8">
        <SkeletonGroup data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex flex-1 flex-col gap-6 sm:gap-8`}>
          <Skeleton className="hidden h-7 w-24 rounded sm:block" />
          <Skeleton className="h-8 w-64 max-w-full rounded-lg" />
          <Skeleton className="h-5 w-80 max-w-full rounded" />
          <Skeleton className="h-12 w-full rounded-md sm:max-w-xs" />
        </SkeletonGroup>
      </ScrollArea>
    </div>
  )
}
