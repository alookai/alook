import { common_filter_all } from "#paraglide/messages/common_filter_all"
import { community_social_friends_all_loading } from "#paraglide/messages/community_social_friends_all_loading"
import { community_social_friends_blocked_loading } from "#paraglide/messages/community_social_friends_blocked_loading"
import { community_social_friends_loading } from "#paraglide/messages/community_social_friends_loading"
import { community_social_friends_new_tab } from "#paraglide/messages/community_social_friends_new_tab"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"

export function FriendsPageSkeleton({
  reserveBackSlot = false,
}: {
  reserveBackSlot?: boolean
}) {
  return (
    <SkeletonGroup
      aria-busy="true"
      aria-label={community_social_friends_loading()}
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 alook-rounded-inherit"
    >
      <div className="shrink-0 px-4">
        <header
          data-slot="home-tab-column"
          className={`${HOME_TAB_COLUMN_CLASS} flex h-12 items-center gap-2 sm:h-auto sm:min-h-12 sm:pt-4 sm:pb-2.5`}
        >
          {reserveBackSlot && (
            <Skeleton data-slot="loading-back-placeholder" aria-hidden className="size-7 shrink-0 rounded-md sm:hidden" />
          )}
          <div aria-hidden className="inline-flex h-9 items-center gap-1 text-muted-foreground">
            <span className="inline-flex h-full items-center px-3.5 text-sm font-medium">{common_filter_all()}</span>
            <span className="inline-flex h-full items-center px-3.5 text-sm font-medium">
              {community_social_friends_new_tab()}
            </span>
          </div>
        </header>
      </div>
      <ScrollArea className="min-h-0 flex-1" viewportClassName="scroll-fade-y scroll-fade-4" contentClassName="flex min-h-full flex-col p-4">
        <div data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex flex-1 flex-col`}>
          <Skeleton className="mb-4 h-11 w-full rounded-md" />
          <div className="flex min-h-0 flex-col">
            <div className="mb-2 text-xs font-semibold text-muted-foreground">{community_social_friends_all_loading()}</div>
            <FriendRowsSkeleton />
          </div>
          <div className="mt-8 flex min-h-0 flex-col">
            <div className="mb-2 text-xs font-semibold text-muted-foreground">{community_social_friends_blocked_loading()}</div>
            <FriendRowsSkeleton withActions />
          </div>
        </div>
      </ScrollArea>
      <span className="sr-only">{community_social_friends_loading()}</span>
    </SkeletonGroup>
  )
}

export function FriendRowsSkeleton({ withActions = false }: { withActions?: boolean }) {
  return (
    <SkeletonGroup className="flex flex-col gap-1">
      {Array.from({ length: 5 }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 rounded-md px-2 py-2">
          <Skeleton className="size-8 shrink-0 rounded-full" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton className="h-3.5 w-2/5 rounded" />
            <Skeleton className="h-3 w-3/5 rounded" />
          </div>
          {withActions ? (
            <div className="flex gap-2">
              <Skeleton className="size-8 shrink-0 rounded-full" />
              <Skeleton className="size-8 shrink-0 rounded-full" />
            </div>
          ) : (
            <Skeleton className="size-8 shrink-0 rounded-full" />
          )}
        </div>
      ))}
    </SkeletonGroup>
  )
}
