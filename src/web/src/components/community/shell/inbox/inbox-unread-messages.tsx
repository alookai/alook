"use client"

import { Fragment, useCallback, useMemo, useRef, type ReactNode } from "react"
import { FORUM_ARCHIVE_TAG, messagePreviewText } from "@alook/shared"
import { LoaderCircle } from "@/components/icons/lucide"
import { useInboxArrivalMotion } from "@/hooks/community/use-inbox-arrival-motion"
import { useInboxChannelMessages } from "@/hooks/community/use-inbox-channel-messages"
import { useCanonicalIdentitiesByUserId, useCanonicalMessagesById, useChannelsByIds } from "@/lib/community-db/projections"
import { projectForumThread } from "@/lib/community/channels/forum-feed-window"
import type { InboxUnreadMessagesInput } from "@/lib/community/models/inbox"
import { flattenMessageItems } from "@/lib/community/messages/message-list-items"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { ForumPostItem } from "../../channels/forum/forum-post-item"
import { ForumPostListItem } from "../../channels/forum/forum-post-list"
import { ForumPostSkeleton } from "../../channels/forum/forum-view-skeleton"
import { MessageOverlayHostProvider } from "../../messages/message-overlay-host"
import { InboxMessagePreview, InboxTodoReferenceRow } from "./inbox-message-preview"
import styles from "./community-inbox-popover.module.css"

const noopOpenForumPost = () => {}

function InboxJumpBanner({
  slot,
  label,
  onOpenChannel,
  className,
}: {
  slot: string
  label: string
  onOpenChannel?: () => void
  className?: string
}) {
  const baseClass = cn(
    "rounded-lg bg-muted/60 px-2.5 text-center text-xs font-medium text-muted-foreground",
    className,
  )
  return onOpenChannel ? (
    <button
      type="button"
      data-slot={slot}
      onClick={onOpenChannel}
      className={cn(baseClass, "w-full cursor-pointer transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none")}
    >
      {label}
    </button>
  ) : (
    <div data-slot={slot} className={baseClass}>
      {label}
    </div>
  )
}

export function InboxUnreadMessages({
  channelId,
  channelType,
  throughSeq,
  mentions,
  openForumPosts,
  onOpenForumPost,
  continuation,
  viewerUserId,
  onSubmitDecisionCard,
  onToggleReaction,
  onReact,
  onCopyMessage,
  onReplyMessage,
  onOpenReplyTarget,
  onPreviewImage,
  onPreviewAttachment,
  onOpenPage,
  onOpenChannel,
  activeTodosByMessageId,
  onSelectTodo,
}: InboxUnreadMessagesInput) {
  const query = useInboxChannelMessages(channelId, throughSeq)
  const mentionById = useMemo(() => new Map(mentions.map(mention => [mention.m.id, mention])), [mentions])
  const messages = useMemo(() => [...new Map([...query.messages, ...mentions.map(mention => mention.m)].map(message => [message.id, message])).values()]
    .sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0)), [mentions, query.messages])
  const firstWindowSeq = query.messages[0]?.seq
  const channelIds = useMemo(() => {
    const ids = new Set<string>([channelId])
    for (const message of messages) {
      if (message.thread && (channelType === "forum" || openForumPosts?.has(message.id) || !continuation)) {
        ids.add(message.thread.id)
      }
    }
    return [...ids]
  }, [channelId, channelType, continuation, messages, openForumPosts])
  const channels = useChannelsByIds(channelIds)
  const isForumChannel = (channelType ?? channels.get(channelId)?.type) === "forum" && !continuation
  const profileIds = useMemo(() => {
    const ids = new Set<string>()
    for (const message of messages) {
      if (message.authorId) ids.add(message.authorId)
      for (const reaction of message.reactions ?? []) {
        for (const userId of reaction.userIds ?? []) ids.add(userId)
      }
      if ((!isForumChannel && !openForumPosts?.has(message.id)) || !message.thread) continue
      for (const participant of message.thread.participants ?? []) ids.add(participant.id)
    }
    return [...ids]
  }, [isForumChannel, messages, openForumPosts])
  const profiles = useCanonicalIdentitiesByUserId(profileIds, profileIds.length > 0)
  const resolveUserName = useCallback((userId: string) => (
    profiles.get(userId)?.name ?? "Unknown user"
  ), [profiles])
  const previewIds = useMemo(() => messages.flatMap(message => {
    if ((!isForumChannel && !openForumPosts?.has(message.id)) || !message.thread) return []
    const firstMessageId = channels.get(message.thread.id)?.firstMessageId ?? message.thread.firstMessageId
    return firstMessageId ? [firstMessageId] : []
  }), [channels, isForumChannel, messages, openForumPosts])
  const previewMessages = useCanonicalMessagesById(previewIds)
  const lastMessageId = messages.at(-1)?.id
  const flattened = useMemo(
    () => messages.length > 0
      ? flattenMessageItems(messages, undefined, false, false, false)
        .filter((item): item is Extract<ReturnType<typeof flattenMessageItems>[number], { kind: "message" }> => item.kind === "message")
      : [],
    [messages],
  )
  const messageKeys = useMemo(() => flattened.map(item => item.key), [flattened])
  const messagesContainerRef = useRef<HTMLDivElement | null>(null)
  useInboxArrivalMotion(channelId, messageKeys, messagesContainerRef)
  const isForumSkeleton = isForumChannel
  if (!query.accessAllowed) return <p className="py-1.5 text-sm text-muted-foreground">This conversation is unavailable</p>
  return <div className="flex flex-col gap-1" data-testid={tid.inboxUnreadMessages(channelId)}>
    {query.loading && messages.length === 0 && (
      isForumSkeleton
        ? <div role="status" aria-label="Loading unread messages" className="-mx-1 flex flex-col gap-2 pb-1">
            <ForumPostListItem first>
              <ForumPostSkeleton />
            </ForumPostListItem>
            <div className="opacity-65">
              <ForumPostListItem first={false}>
                <ForumPostSkeleton />
              </ForumPostListItem>
            </div>
          </div>
        : continuation
          ? <SkeletonGroup role="status" aria-label="Loading unread messages" className="flex flex-col gap-4 py-2">
              <div className="flex min-w-0 flex-col gap-2">
                <Skeleton className="h-2.5 w-14 rounded opacity-70" />
                <Skeleton className="h-3.5 w-11/12 rounded" />
                <Skeleton className="h-3.5 w-3/4 rounded" />
              </div>
              <div className="flex min-w-0 flex-col gap-2 opacity-70">
                <Skeleton className="h-3.5 w-5/6 rounded" />
                <Skeleton className="h-3.5 w-2/3 rounded" />
              </div>
              <div className="flex min-w-0 flex-col gap-2 opacity-40">
                <Skeleton className="h-2.5 w-12 rounded opacity-70" />
                <Skeleton className="h-3.5 w-1/2 rounded" />
              </div>
            </SkeletonGroup>
          : <SkeletonGroup role="status" aria-label="Loading unread messages" className="flex flex-col gap-4 py-2">
              <div className="flex items-start gap-2">
                <Skeleton className="size-8 shrink-0 rounded-full" />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="flex items-center gap-2">
                    <Skeleton className="h-3 w-24 rounded" />
                    <Skeleton className="h-2.5 w-10 rounded opacity-70" />
                  </div>
                  <Skeleton className="h-3.5 w-11/12 rounded" />
                  <Skeleton className="h-3.5 w-3/4 rounded" />
                </div>
              </div>
              <div className="flex items-start gap-2 opacity-70">
                <Skeleton className="size-8 shrink-0 rounded-full" />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="flex items-center gap-2">
                    <Skeleton className="h-3 w-20 rounded" />
                    <Skeleton className="h-2.5 w-9 rounded opacity-70" />
                  </div>
                  <Skeleton className="h-3.5 w-5/6 rounded" />
                  <Skeleton className="h-3.5 w-2/3 rounded" />
                </div>
              </div>
              <div className="flex items-start gap-2 opacity-40">
                <div className="w-8 shrink-0" />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <Skeleton className="h-3.5 w-1/2 rounded" />
                </div>
              </div>
            </SkeletonGroup>
    )}
    {query.loading && messages.length > 0 && !isForumSkeleton && (
      <div
        role="status"
        data-slot="inbox-context-loading"
        className="flex items-center justify-center gap-1.5 rounded-lg bg-muted/50 px-2.5 py-1 text-xs text-muted-foreground"
      >
        <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        <span>Loading unread messages…</span>
      </div>
    )}
    {query.hasEarlierUnread && (
      <InboxJumpBanner
        slot="inbox-earlier-unread-banner"
        label="Jump to channel for earlier unread messages"
        onOpenChannel={onOpenChannel}
        className="py-1.5"
      />
    )}
    {flattened.length > 0 && (
        <MessageOverlayHostProvider>
          <div ref={messagesContainerRef} data-slot="inbox-card-messages" className={cn("flex min-w-0 flex-col gap-1", styles.messagesReveal)}>
            {flattened.map((item, index) => {
              const mention = mentionById.get(item.m.id)
              const nextItem = flattened[index + 1]
              const hasGapAfter = Boolean(
                query.hasEarlierUnread
                && firstWindowSeq !== undefined
                && item.m.seq !== undefined
                && item.m.seq < firstWindowSeq
                && nextItem?.m.seq !== undefined
                && nextItem.m.seq > item.m.seq + 1,
              )
              const gapBanner = hasGapAfter ? (
                <InboxJumpBanner
                  slot="inbox-mention-gap-banner"
                  label="Earlier messages omitted — Jump to channel"
                  onOpenChannel={onOpenChannel}
                  className="my-1 py-1"
                />
              ) : null
              const openForumPost = openForumPosts?.get(item.m.id)
              const rawThread = item.m.thread
              const postChannel = rawThread ? channels.get(rawThread.id) : undefined
              const hasCanonicalPostChannel = postChannel?.parentChannelId === channelId && postChannel.parentMessageId === item.m.id
              const fallbackOpenForumPost = !openForumPost && isForumChannel && rawThread && onOpenForumPost
                ? () => onOpenForumPost({
                    channelId: rawThread.id,
                    channelName: rawThread.name ?? item.m.content ?? "Post",
                    openerMessageId: item.m.id,
                    ...(item.m.seq === undefined ? {} : { openerSeq: item.m.seq }),
                    lastMessageAt: postChannel?.lastMessageAt ?? rawThread.lastReplyAt ?? item.m.createdAt ?? "",
                  })
                : undefined
              const activateForumPost = openForumPost ?? fallbackOpenForumPost
              const activeTodo = item.m.decisionCard ? activeTodosByMessageId?.get(item.m.id) : undefined
              const resolvedAuthorName = (item.m.authorId ? profiles.get(item.m.authorId)?.name : undefined)
                ?? item.m.authorName
                ?? "Unknown user"
              let row: ReactNode
              if ((openForumPost && hasCanonicalPostChannel) || isForumChannel) {
                const effectiveChannel = hasCanonicalPostChannel
                  ? postChannel
                  : rawThread
                    ? {
                        id: rawThread.id,
                        serverId: channels.get(channelId)?.serverId ?? null,
                        categoryId: null,
                        name: rawThread.name ?? null,
                        type: "thread" as const,
                        topic: "",
                        position: 0,
                        parentChannelId: channelId,
                        parentMessageId: item.m.id,
                        creatorId: item.m.authorId ?? null,
                        messageCount: rawThread.messageCount ?? 0,
                        archived: Boolean(rawThread.tags?.includes(FORUM_ARCHIVE_TAG)),
                        lastMessageAt: rawThread.lastReplyAt ?? item.m.createdAt ?? null,
                        createdAt: item.m.createdAt ?? "",
                        muted: false,
                        tags: rawThread.tags ?? [],
                        firstMessageId: rawThread.firstMessageId ?? null,
                        participantCount: rawThread.participantCount ?? rawThread.participants?.length ?? 0,
                        pinnedAt: rawThread.pinnedAt ?? null,
                        pending: false,
                      }
                    : undefined
                if (effectiveChannel) {
                  const firstMessageId = effectiveChannel.firstMessageId ?? rawThread?.firstMessageId
                  const first = firstMessageId ? previewMessages?.get(firstMessageId) : undefined
                  const post = projectForumThread(effectiveChannel, item.m, first, rawThread?.participants)
                  row = <div data-inbox-message-key={item.key} className={cn("-mx-1", item.m.id === lastMessageId && "pb-1")}
                    data-testid={mention ? tid.inboxMention(mention.id) : undefined}
                    onClick={activateForumPost ? event => event.stopPropagation() : undefined}>
                    <ForumPostListItem first={index === 0} onActivate={activateForumPost}>
                      <ForumPostItem post={post} profilesByUserId={profiles} onOpen={activateForumPost ?? noopOpenForumPost} showArchivedBadge />
                    </ForumPostListItem>
                  </div>
                } else {
                  row = <div data-inbox-message-key={item.key} className={cn("-mx-1", item.m.id === lastMessageId && "pb-1")}
                    data-testid={mention ? tid.inboxMention(mention.id) : undefined}>
                    <ForumPostListItem first={index === 0}>
                      <ForumPostSkeleton postId={item.m.id} />
                    </ForumPostListItem>
                  </div>
                }
              } else if (activeTodo) {
                row = (
                  <InboxTodoReferenceRow
                    todo={activeTodo}
                    onSelect={onSelectTodo}
                    first={index === 0}
                  />
                )
              } else {
                row = <InboxMessagePreview rowKey={item.key} message={item.m} continuation={continuation}
                  first={index === 0}
                  testId={mention ? tid.inboxMention(mention.id) : undefined}
                  onOpenThread={openForumPost}
                  onJumpReply={onOpenReplyTarget && item.m.replyTo && !item.m.replyTo.deleted
                    ? () => onOpenReplyTarget(item.m.replyTo!.id)
                    : undefined}
                  viewerUserId={viewerUserId}
                  onSubmitDecisionCard={onSubmitDecisionCard
                    ? (messageId, content, nonce) => onSubmitDecisionCard(channelId, messageId, content, nonce)
                    : undefined}
                  onToggleReaction={onToggleReaction ? (emoji) => onToggleReaction(item.m.id, emoji) : undefined}
                  onReact={onReact ? (emoji) => onReact(item.m.id, emoji) : undefined}
                  onCopy={onCopyMessage ? (selectedText) => onCopyMessage(item.m, selectedText) : undefined}
                  onReply={onReplyMessage ? () => onReplyMessage({
                    id: item.m.id,
                    ...(item.m.authorId ? { authorId: item.m.authorId } : {}),
                    authorName: resolvedAuthorName,
                    text: messagePreviewText(item.m),
                  }) : undefined}
                  onPreviewImage={onPreviewImage}
                  onPreviewAttachment={onPreviewAttachment}
                  onOpenPage={onOpenPage}
                  resolveUserName={resolveUserName}
                  paddingTop={item.paddingTop}
                  paddingBottom={item.paddingBottom} />
              }
              return <Fragment key={item.key}>{row}{gapBanner}</Fragment>
            })}
          </div>
        </MessageOverlayHostProvider>
    )}
    {query.empty && messages.length === 0 && <p className="py-1.5 text-sm text-muted-foreground">No unread messages</p>}
  </div>
}
