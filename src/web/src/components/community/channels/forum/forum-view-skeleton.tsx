"use client"

import { community_channels_forum_loading_post_aria } from "#paraglide/messages/community_channels_forum_loading_post_aria"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

export const FORUM_TOOLBAR_CONTAINER_CLASS = "@container/forum-toolbar min-w-0 shrink-0 overflow-hidden border-b border-border"
export const FORUM_TOOLBAR_CLASS = "flex min-w-0 flex-col gap-2 px-4 py-2 @min-[560px]/forum-toolbar:flex-row @min-[560px]/forum-toolbar:items-center"
export const FORUM_TAG_RAIL_WRAP_CLASS = "relative order-2 -mx-4 min-w-0 overflow-x-clip @min-[560px]/forum-toolbar:order-1 @min-[560px]/forum-toolbar:mx-0 @min-[560px]/forum-toolbar:flex-1"
export const FORUM_CONTROLS_CLASS = "order-1 flex w-full min-w-0 items-center gap-1.5 @min-[560px]/forum-toolbar:order-2 @min-[560px]/forum-toolbar:w-auto @min-[560px]/forum-toolbar:shrink-0"
export const FORUM_SEARCH_FIELD_CLASS = "relative min-w-0 flex-1 @min-[560px]/forum-toolbar:w-36 @min-[560px]/forum-toolbar:flex-none @min-[768px]/forum-toolbar:w-44"
const POST_ROW_CLASS = "px-4 py-0"

export function ForumPostSkeleton({ postId, grouped = true }: { postId?: string; grouped?: boolean }) {
  const Container = grouped ? SkeletonGroup : "div"
  return (
    <Container
      data-slot="community-forum-post-skeleton"
      data-testid={postId === undefined ? undefined : tid.forumThreadCard(postId)}
      role="status"
      aria-busy="true"
      aria-label={community_channels_forum_loading_post_aria()}
      className={cn("flex flex-col", POST_ROW_CLASS)}
    >
      <div className="flex min-h-8 items-center"><Skeleton className="h-4 w-2/3 rounded" /></div>
      <div className="mb-2 space-y-2">
        <Skeleton className="h-3 w-full rounded" />
        <Skeleton className="h-3 w-4/5 rounded" />
      </div>
      <div className="flex items-center gap-2">
        <Skeleton className="size-5 rounded-full" />
        <Skeleton className="h-3 w-28 rounded" />
        <Skeleton className="ml-auto h-3 w-10 rounded" />
      </div>
    </Container>
  )
}

export function ForumListSkeleton() {
  return (
    <SkeletonGroup className="flex flex-col">
      {Array.from({ length: 3 }).map((_, i) => (
        <div key={i} data-slot="community-forum-list-item" className="flow-root">
          {i !== 0 && <Separator aria-hidden="true" className="bg-border/50" />}
          <div
            data-slot="community-forum-list-card"
            style={{ paddingBlock: "6.6px" }}
            className="group/card flow-root rounded transition-colors has-data-page-swipe-navigation-row:cursor-pointer has-data-page-swipe-navigation-row:hover:bg-accent/45"
          >
            <ForumPostSkeleton grouped={false} />
          </div>
        </div>
      ))}
    </SkeletonGroup>
  )
}

export function ForumViewSkeleton() {
  return (
    <>
      <SkeletonGroup
        data-testid={tid.forumFilterBar}
        className={FORUM_TOOLBAR_CONTAINER_CLASS}
      >
        <div className={FORUM_TOOLBAR_CLASS}>
          <div className={FORUM_TAG_RAIL_WRAP_CLASS}>
            <div
              aria-hidden
              className="pointer-events-none flex w-full min-w-0 flex-nowrap items-center gap-2 overflow-x-auto overscroll-x-contain scroll-fade-x scroll-fade-4 scroll-px-4 px-4 thin-scrollbar scrollbar-none"
            >
              <Skeleton className="h-7 w-10 shrink-0 rounded-lg" />
              <Skeleton className="h-7 w-16 shrink-0 rounded-lg" />
              <Skeleton className="h-7 w-14 shrink-0 rounded-lg" />
              <Skeleton className="h-7 w-20 shrink-0 rounded-lg" />
            </div>
          </div>
          <div className={FORUM_CONTROLS_CLASS}>
            <Skeleton className={cn(FORUM_SEARCH_FIELD_CLASS, "h-8 rounded-md")} />
            <Skeleton className="h-8 w-25 shrink-0 rounded-md" />
          </div>
        </div>
      </SkeletonGroup>
      <ScrollAreaRoot className="relative flex min-h-0 flex-1 flex-col">
        <ScrollAreaViewport
          render={<main />}
          data-testid={tid.forumPostList}
          className="min-h-0 flex-1 overflow-x-clip overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4 p-0"
        >
          <ScrollAreaContent>
            <ForumListSkeleton />
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar orientation="vertical" />
      </ScrollAreaRoot>
    </>
  )
}
