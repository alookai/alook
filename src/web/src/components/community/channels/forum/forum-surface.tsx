"use client"

import { useCallback, useMemo, useRef } from "react"
import type { ConversationListScope } from "@/lib/community/navigation/conversation-qualification"
import { useAtom, useCreateAtom } from "@tanstack/react-store";

import type { NewForumThread } from "./create-forum-thread"
import type { ComposerProps } from "../../messages/composer/composer"
import type { ForumThread } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"
import { ForumView } from "./forum-view"
import { useForumFeed } from "@/hooks/community/use-forum-feed"
import { useConversationEntry } from "@/hooks/community/use-conversation-entry"
import { ConversationResourceProvider } from "@/hooks/community/conversation-resource-context"
import { useTimelineReadObserver } from "@/hooks/community/use-read-observer"
import { useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import { useReportSkeletonVisibility } from "@/hooks/use-pending-skeleton-host"
import { useConversationActivity, useConversationPresentation } from "@/contexts/view-activity"
import { isConversationAccessError } from "@/lib/community/navigation/conversation-read"
import { ConversationResolutionErrorFrame } from "../conversation-resolution-error-frame"

type ForumSurfaceProps = {
  serverId: string
  forumChannelId: string
  routeTag?: string | null
  onSelectTag?: (tag: string) => void
  members: Member[]
  mentionCandidates?: ComposerProps["mentionCandidates"]
  channelRefCandidates?: ComposerProps["channelRefCandidates"]
  channelRefCandidateSource?: ComposerProps["channelRefCandidateSource"]
  onOpenPost: (id: string) => void
  readOnly?: boolean
  onCreatePost?: (post: NewForumThread) => Promise<void>
  onEditPostTags?: (post: ForumThread, tags: string[]) => Promise<void> | void
  canEditPostTags?: (post: ForumThread) => boolean | undefined
  savingTagsFor?: string | null
  onDeletePost?: (post: ForumThread) => void
  canDeletePost?: (post: ForumThread) => boolean | undefined
  deletingPost?: string | null
  onTogglePinPost?: (post: ForumThread) => void
}

export function ForumSurface({ serverId, forumChannelId, routeTag, onSelectTag, ...props }: ForumSurfaceProps) {
  const feed = useForumFeed(serverId, forumChannelId, { routeTag, onSelectTag })
  return (
    <ConversationResourceProvider value={feed.sharedResource}>
      <ForumSurfaceContent serverId={serverId} forumChannelId={forumChannelId} feed={feed} {...props} />
    </ConversationResourceProvider>
  )
}

function ForumSurfaceContent({
  serverId,
  forumChannelId,
  feed,
  ...props
}: Omit<ForumSurfaceProps, "routeTag" | "onSelectTag"> & {
  feed: ReturnType<typeof useForumFeed>
}) {
  const selectedTag = feed.tag === "All" ? null : feed.tag
  const entryTarget = useMemo(
    () => (feed.selectionReady ? { channelId: forumChannelId, serverId, tag: selectedTag } : null),
    [feed.selectionReady, forumChannelId, selectedTag, serverId],
  )
  const readState = useConversationEntry(entryTarget)
  const proof = readState.scope?.proof
  const positionScope = useMemo<ConversationListScope | undefined>(() => readState.canRead && proof
    ? { proof, tag: selectedTag } : undefined, [readState.canRead, proof, selectedTag])
  const scrollRootAtom = useCreateAtom<HTMLDivElement | null>(null)
  const setScrollRootEl = useCallback((node: HTMLDivElement | null) => {
    scrollRootAtom.set(node)
  }, [scrollRootAtom])
  const retryScope = JSON.stringify([forumChannelId, feed.tag])
  const [retryAttempt, setRetryAttempt] = useAtom(useCreateAtom<{ scope: string } | null>(null))
  const retryRef = useRef<{ scope: string } | null>(null)
  const retrying = retryAttempt?.scope === retryScope
  const accessError = isConversationAccessError(feed.error) || isConversationAccessError(readState.error)
  const initialLoadError = accessError || (!feed.displayReady && (
    feed.isError || !!feed.initialLoadError || !!readState.error || retrying
  ))
  const presented = useConversationPresentation()
  useReportSkeletonVisibility(!initialLoadError && feed.posts.length === 0 && (!feed.selectionReady || feed.isPending))
  const forumPaintReady = feed.displayReady || (feed.selectionReady && !feed.isPending)
  useFinishAnalyticsTimerOnPaint("nav", presented && forumPaintReady, forumChannelId, {
    matchId: forumChannelId,
    waiting: presented && !forumPaintReady,
  })
  const readMessages = useMemo(
    () =>
      feed.posts.flatMap((post) => (
        post.openerMessageId && post.parentSeq
          ? [{
              id: post.openerMessageId,
              seq: post.parentSeq,
              authorId: post.authorId,
              createdAt: post.openerCreatedAt,
            }]
          : []
      )),
    [feed.posts],
  )
  const feedRefetch = feed.refetch
  const catchUp = useCallback(() => feedRefetch(), [feedRefetch])
  const retryTags = feed.retryTags
  const onRetryTags = useCallback(() => { void retryTags() }, [retryTags])
  const onEditPostTagsProp = props.onEditPostTags
  const onEditPostTags = useCallback((threadId: string, tags: string[]) => {
    const post = feed.posts.find((candidate) => candidate.id === threadId)
    if (post) return onEditPostTagsProp?.(post, tags)
  }, [feed.posts, onEditPostTagsProp])

  const active = useConversationActivity()
  useTimelineReadObserver({
    channelId: active ? forumChannelId : null,
    messages: readMessages,
    scrollRootEl: scrollRootAtom,
    snapshotStatus: isConversationAccessError(readState.error)
      ? "error"
      : !readState.snapshot || !readState.resource || readState.isFetching || readState.entryBoundaryPending
      ? "pending"
      : "ready",
    feedStatus: feed.isPending
      ? "pending"
      : feed.isError
        ? "error"
        : "ready",
    tailAttached: true,
    confirmedSeq: Math.max(
      readState.snapshot?.lastReadSeq ?? 0,
      readState.resource?.readStateAtEntry.lastReadSeq ?? 0,
    ),
    catchUp,
  })
  if (initialLoadError) {
    return <ConversationResolutionErrorFrame as="div" source="forum_feed" error={feed.error ?? feed.initialLoadError ?? readState.error} retrying={retrying || feed.isFetching || readState.retrying} onRetry={() => {
      if (retrying || retryRef.current?.scope === retryScope || feed.isFetching || readState.retrying) return
      const attempt = { scope: retryScope }
      retryRef.current = attempt
      setRetryAttempt(attempt)
      void Promise.all([feed.refetch({ cancelRefetch: false }), readState.refetch({ cancelRefetch: false })]).finally(() => {
        if (retryRef.current === attempt) retryRef.current = null
        setRetryAttempt((current) => current === attempt ? null : current)
      })
    }} />
  }
  return <ForumView
    forumChannelId={forumChannelId}
    positionScope={positionScope}
    {...props}
    posts={feed.posts}
    loading={!feed.selectionReady || feed.isPending}
    tag={feed.selectionReady ? feed.tag : ""}
    availableTags={feed.availableTags}
    tagsKnown={feed.tagsKnown}
    tagsError={feed.tagsError}
    onRetryTags={onRetryTags}
    onTagChange={feed.selectTag}
    hasMore={feed.hasMoreOlder}
    loadingMore={feed.isFetchingOlder}
    isFetching={feed.isFetching}
    isError={feed.isError}
    onLoadMore={feed.fetchOlder}
    onScrollRoot={setScrollRootEl}
    onEditPostTags={onEditPostTags}
  />
}
