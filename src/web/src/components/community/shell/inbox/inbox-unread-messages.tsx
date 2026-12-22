"use client"

import { useCallback, useMemo, useRef, useState } from "react"
import { FORUM_ARCHIVE_TAG, isHiddenWorkTurn, messagePreviewText } from "@alook/shared"
import { useInboxArrivalMotion } from "@/hooks/community/use-inbox-arrival-motion"
import { useInboxChannelMessages } from "@/hooks/community/use-inbox-channel-messages"
import { useMessageChainFoldPreference } from "@/hooks/community/use-message-chain-fold-preference"
import { useScopedBotAuthorIds } from "@/hooks/community/use-scoped-bot-author-ids"
import { useCanonicalIdentitiesByUserId, useCanonicalMessagesById, useChannelsByIds } from "@/lib/community-db/projections"
import { projectForumThread } from "@/lib/community/channels/forum-feed-window"
import type { InboxUnreadMessagesInput } from "@/lib/community/models/inbox"
import {
  flattenMessageItems,
  MESSAGE_ROW_VERTICAL_PADDING_PX,
  type FlatItem,
} from "@/lib/community/messages/message-list-items"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { ForumPostItem } from "../../channels/forum/forum-post-item"
import { ForumPostListItem } from "../../channels/forum/forum-post-list"
import { ForumPostSkeleton } from "../../channels/forum/forum-view-skeleton"
import { MessageChainFoldRow } from "../../messages/message-chain-fold-row"
import { MessageOverlayHostProvider } from "../../messages/message-overlay-host"
import { InboxMessagePreview, InboxTodoReferenceRow } from "./inbox-message-preview"
import styles from "./community-inbox-popover.module.css"

const noopOpenForumPost = () => {}
const MAX_REMEMBERED_INBOX_CHAIN_GROUPS = 200
const rememberedInboxChainGroups = new Set<string>()

export function InboxUnreadMessages({
  channelId,
  channelType,
  throughSeq,
  mentions,
  mentionsOnly,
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
  activeTodosByMessageId,
  onSelectTodo,
}: InboxUnreadMessagesInput) {
  const query = useInboxChannelMessages(channelId, throughSeq, { enabled: !mentionsOnly })
  const mentionById = useMemo(() => new Map(mentions.map(mention => [mention.m.id, mention])), [mentions])
  const messages = useMemo(() => [...new Map([...(mentionsOnly ? [] : query.messages), ...mentions.map(mention => mention.m)].map(message => [message.id, message])).values()]
    .filter((message) => message.type !== "system" && !(
      message.workTurn
      && isHiddenWorkTurn({
        status: message.workTurn.status,
        finalText: message.content ?? "",
        blocks: message.workTurn.blocks,
        error: message.workTurn.error,
        attachmentCount: message.attachments?.length ?? 0,
      })
    ))
    .sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0)), [mentions, mentionsOnly, query.messages])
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
  const resolvedChannelType = channelType ?? channels.get(channelId)?.type
  const isForumChannel = resolvedChannelType === "forum" && !continuation
  const isDmChannel = resolvedChannelType === "dm"
  const defaultExpandMemoryUpdate = isDmChannel
    && (mentionsOnly || !query.loading)
    && messages.length > 0
    && messages.every((message) => Boolean(message.botMemoryUpdate))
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
  const { enabled: foldMessageChains } = useMessageChainFoldPreference(viewerUserId)
  const [foldRevision, setFoldRevision] = useState(0)
  const expandedChainGroups = useMemo(() => {
    void foldRevision
    const prefix = `${channelId}:`
    const ids = new Set<string>()
    for (const entry of rememberedInboxChainGroups) {
      if (entry.startsWith(prefix)) ids.add(entry.slice(prefix.length))
    }
    return ids
  }, [channelId, foldRevision])
  const toggleMessageChainGroup = useCallback((groupId: string, memberIds?: readonly string[]) => {
    const prefix = `${channelId}:`
    const keys = (memberIds && memberIds.length > 0 ? memberIds : [groupId]).map((id) => `${prefix}${id}`)
    const isExpanded = keys.some((key) => rememberedInboxChainGroups.has(key))
    if (isExpanded) {
      for (const key of keys) rememberedInboxChainGroups.delete(key)
    } else {
      for (const entry of [...rememberedInboxChainGroups]) {
        if (entry.startsWith(prefix)) rememberedInboxChainGroups.delete(entry)
      }
      rememberedInboxChainGroups.add(`${prefix}${groupId}`)
      if (rememberedInboxChainGroups.size > MAX_REMEMBERED_INBOX_CHAIN_GROUPS) {
        rememberedInboxChainGroups.delete(rememberedInboxChainGroups.values().next().value!)
      }
    }
    setFoldRevision((v) => v + 1)
  }, [channelId])
  const resolvedServerId = channels.get(channelId)?.serverId ?? null
  const botAuthorIds = useScopedBotAuthorIds({
    channelId,
    serverId: resolvedServerId,
    authorProfiles: profiles,
    viewerUserId,
    enabled: foldMessageChains && !isForumChannel && !mentionsOnly && messages.length >= 3,
  })
  const unfoldableMessageIds = useMemo(
    () => (mentionById.size > 0 ? new Set(mentionById.keys()) : undefined),
    [mentionById],
  )
  const messageChainFoldConfig = useMemo(
    () => (
      foldMessageChains && !isForumChannel && !mentionsOnly && botAuthorIds && botAuthorIds.size > 0
        ? {
            enabled: true,
            botAuthorIds,
            expandedGroups: expandedChainGroups,
          }
        : undefined
    ),
    [botAuthorIds, expandedChainGroups, foldMessageChains, isForumChannel, mentionsOnly],
  )
  const flattened = useMemo(
    () => messages.length > 0
      ? flattenMessageItems(
          messages,
          undefined,
          false,
          false,
          false,
          viewerUserId ?? undefined,
          undefined,
          undefined,
          false,
          undefined,
          unfoldableMessageIds,
          true,
          messageChainFoldConfig,
        ).filter(
          (item): item is Extract<FlatItem, { kind: "message" | "message_chain_fold" }> =>
            item.kind === "message" || item.kind === "message_chain_fold",
        )
      : [],
    [messageChainFoldConfig, messages, unfoldableMessageIds, viewerUserId],
  )
  const effectiveAvatarSize = continuation ? 0 : 32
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
    {query.failed && messages.length === 0 && (
      <div role="alert" data-slot="inbox-unread-error" className="flex items-center justify-between gap-2 rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive">
        <span>Couldn&apos;t load unread messages</span>
        <Button type="button" variant="ghost" size="sm" className="min-h-11 px-2 text-xs text-destructive hover:bg-destructive/12 hover:text-destructive sm:h-7 sm:min-h-0" onClick={() => { void query.retry() }}>
          Retry
        </Button>
      </div>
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
              if (item.kind === "message_chain_fold") {
                return (
                  <div
                    key={item.key}
                    data-inbox-message-key={item.key}
                    data-message-controls=""
                    className="flow-root min-w-0"
                    style={{
                      paddingBlock: `${index === 0 ? 8 : (item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX)}px 0px`,
                    }}
                    onClick={(event) => event.stopPropagation()}
                  >
                    <MessageChainFoldRow
                      count={item.count}
                      expanded={item.expanded}
                      participants={item.participants}
                      replyTo={item.replyTo}
                      avatarSize={effectiveAvatarSize}
                      groupId={item.groupId}
                      memberIds={item.memberIds}
                      onToggleGroup={toggleMessageChainGroup}
                      onJumpTo={onOpenReplyTarget}
                    />
                  </div>
                )
              }
              const mention = mentionById.get(item.m.id)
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
                  return <div key={item.key} data-inbox-message-key={item.key} className={cn("-mx-1", item.m.id === lastMessageId && "pb-1")}
                    data-testid={mention ? tid.inboxMention(mention.id) : undefined}
                    onClick={activateForumPost ? event => event.stopPropagation() : undefined}>
                    <ForumPostListItem first={index === 0} onActivate={activateForumPost}>
                      <ForumPostItem post={post} profilesByUserId={profiles} onOpen={activateForumPost ?? noopOpenForumPost} showArchivedBadge />
                    </ForumPostListItem>
                  </div>
                }
                return <div key={item.key} data-inbox-message-key={item.key} className={cn("-mx-1", item.m.id === lastMessageId && "pb-1")}
                  data-testid={mention ? tid.inboxMention(mention.id) : undefined}>
                  <ForumPostListItem first={index === 0}>
                    <ForumPostSkeleton postId={item.m.id} />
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
                defaultExpandMemoryUpdate={defaultExpandMemoryUpdate}
                chainRole={item.chainRole}
                paddingTop={item.paddingTop}
                paddingBottom={item.paddingBottom} />
            })}
          </div>
        </MessageOverlayHostProvider>
    )}
    {query.empty && messages.length === 0 && <p className="py-1.5 text-sm text-muted-foreground">No unread messages</p>}
  </div>
}
