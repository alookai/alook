"use client"

import { useCallback, useMemo, useRef } from "react"
import { messagePreviewText } from "@alook/shared"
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

export function InboxUnreadMessages({
  channelId,
  throughSeq,
  mentions,
  openForumPosts,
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
  activeTodosByMessageId,
  onSelectTodo,
}: InboxUnreadMessagesInput) {
  const query = useInboxChannelMessages(channelId, throughSeq)
  const mentionById = useMemo(() => new Map(mentions.map(mention => [mention.m.id, mention])), [mentions])
  const messages = useMemo(() => [...new Map([...query.messages, ...mentions.map(mention => mention.m)].map(message => [message.id, message])).values()]
    .sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0)), [mentions, query.messages])
  const channelIds = useMemo(() => {
    const ids = new Set<string>([channelId])
    for (const message of messages) {
      if (openForumPosts?.has(message.id) && message.thread) ids.add(message.thread.id)
    }
    return [...ids]
  }, [channelId, messages, openForumPosts])
  const channels = useChannelsByIds(channelIds)
  const profileIds = useMemo(() => {
    const ids = new Set<string>()
    for (const message of messages) {
      if (message.authorId) ids.add(message.authorId)
      for (const reaction of message.reactions ?? []) {
        for (const userId of reaction.userIds ?? []) ids.add(userId)
      }
      if (!openForumPosts?.has(message.id) || !message.thread) continue
      for (const participant of message.thread.participants ?? []) ids.add(participant.id)
    }
    return [...ids]
  }, [messages, openForumPosts])
  const profiles = useCanonicalIdentitiesByUserId(profileIds, profileIds.length > 0)
  const resolveUserName = useCallback((userId: string) => (
    profiles.get(userId)?.name ?? "Unknown user"
  ), [profiles])
  const previewIds = useMemo(() => messages.flatMap(message => {
    if (!openForumPosts?.has(message.id) || !message.thread) return []
    const firstMessageId = channels.get(message.thread.id)?.firstMessageId
    return firstMessageId ? [firstMessageId] : []
  }), [channels, messages, openForumPosts])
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
  const isForumSkeleton = channels.get(channelId)?.type === "forum" && !continuation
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
    {query.hasEarlierUnread && (
      <div
        data-slot="inbox-earlier-unread-banner"
        className="cursor-pointer rounded-lg bg-muted/60 px-2.5 py-1.5 text-center text-xs font-medium text-muted-foreground transition-colors hover:bg-muted"
      >
        Jump to channel for earlier unread messages
      </div>
    )}
    {flattened.length > 0 && (
        <MessageOverlayHostProvider>
          <div ref={messagesContainerRef} data-slot="inbox-card-messages" className={cn("flex min-w-0 flex-col gap-1", styles.messagesReveal)}>
            {flattened.map((item, index) => {
              const mention = mentionById.get(item.m.id)
              const openForumPost = openForumPosts?.get(item.m.id)
              const postChannel = openForumPost && item.m.thread ? channels.get(item.m.thread.id) : undefined
              if (openForumPost && postChannel?.parentChannelId === channelId && postChannel.parentMessageId === item.m.id) {
                const first = postChannel.firstMessageId ? previewMessages?.get(postChannel.firstMessageId) : undefined
                const post = projectForumThread(postChannel, item.m, first, item.m.thread?.participants)
                return <div key={item.key} data-inbox-message-key={item.key} className={cn("-mx-1", item.m.id === lastMessageId && "pb-1")}
                  data-testid={mention ? tid.inboxMention(mention.id) : undefined}
                  onClick={event => event.stopPropagation()}>
                  <ForumPostListItem first={index === 0} onActivate={openForumPost}>
                    <ForumPostItem post={post} profilesByUserId={profiles} onOpen={openForumPost} />
                  </ForumPostListItem>
                </div>
              }
              const activeTodo = item.m.decisionCard ? activeTodosByMessageId?.get(item.m.id) : undefined
              if (activeTodo) {
                return (
                  <InboxTodoReferenceRow
                    key={item.key}
                    todo={activeTodo}
                    onSelect={onSelectTodo}
                    first={index === 0}
                  />
                )
              }
              const resolvedAuthorName = (item.m.authorId ? profiles.get(item.m.authorId)?.name : undefined)
                ?? item.m.authorName
                ?? "Unknown user"
              return <InboxMessagePreview key={item.key} rowKey={item.key} message={item.m} continuation={continuation}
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
            })}
          </div>
        </MessageOverlayHostProvider>
    )}
    {query.empty && messages.length === 0 && <p className="py-1.5 text-sm text-muted-foreground">No unread messages</p>}
  </div>
}
