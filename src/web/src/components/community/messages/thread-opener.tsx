"use client"

import { common_action_jump } from "#paraglide/messages/common_action_jump"
import { community_settings_channels_deleted_user } from "#paraglide/messages/community_settings_channels_deleted_user"
import { community_messages_author_open_profile_aria } from "#paraglide/messages/community_messages_author_open_profile_aria"
import {
  community_messages_author_open_profile_mention_aria,
} from "#paraglide/messages/community_messages_author_open_profile_mention_aria"
import { community_messages_jump_to_message } from "#paraglide/messages/community_messages_jump_to_message"
import { community_messages_original_deleted } from "#paraglide/messages/community_messages_original_deleted"
import { community_messages_thread_original_unavailable } from "#paraglide/messages/community_messages_thread_original_unavailable"
import { community_messages_thread_retry_original } from "#paraglide/messages/community_messages_thread_retry_original"
import { community_messages_thread_started_from } from "#paraglide/messages/community_messages_thread_started_from"
import { community_messages_thread_started_from_message } from "#paraglide/messages/community_messages_thread_started_from_message"
import { useCallback, useMemo } from "react"
import { withImageGallery } from "./media/image-preview-gallery"

import { Hash, ArrowUpRight } from "@/components/icons/lucide";
import { Avatar } from "../community-avatar"
import { MessageBody } from "./markdown/message-body"
import {
  MessageBlockActionsContext,
  type MessageBlockActionsContextValue,
} from "./markdown/message-block-action-bar"
import type { BlockQuotePayload } from "@/lib/community/messages/message-selection-quote"
import { selectEmbeddedPreviewIds } from "@/lib/community/media/embedded-preview-attachments"
import { MessageAuthorLine } from "./message-author-line"
import { formatMessageTime } from "@/lib/community/format-time"
import { Skeleton } from "@/components/ui/skeleton"
import { avatarInitial } from "@/lib/community/media/avatar"
import { useMessage } from "@/hooks/community/use-message"
import { tid } from "@/lib/community/testids"
import type { FileAttachment, ImagePreview } from "@/lib/community/models/message"
import type { OpenProfile } from "@/components/community/social/profile-types"
import {
  LazyAttachmentCard as AttachmentCard,
  LazyMessageImageAttachment as MessageImageAttachment,
} from "./message-rich-blocks-lazy"
import { useMobileAvatarMention } from "./use-mobile-avatar-mention"
import { useCanonicalCommunityProfile } from "@/lib/community-db/projections"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { MessageReactions } from "./message-reactions"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

// Thread opener — the parent message the thread was created from, pinned at
// the top of the thread's message list. Deliberately styled like a REGULAR
// message row (same 40px avatar, same name/timestamp/body scale as
// `Message`) rather than a boxed-off card — `/c` never wraps
// messages in cards, so a tinted, bordered box here would read as a
// foreign component instead of "the message this thread grew out of." A
// plain caption above it is enough to mark it as context, not part of the
// thread's own reply timeline.
//
export function ThreadOpener({
  parentMessageId,
  parentChannelId,
  serverId,
  viewerUserId,
  onOpenProfile,
  onPreviewImage,
  onPreviewAttachment,
  onJump,
  onToggleReaction,
  resolveUserName,
  resolveAuthorMentionText,
  onInsertMentionText,
  onQuoteBlock,
}: {
  parentMessageId: string
  parentChannelId: string | null
  serverId: string | null
  viewerUserId: string
  onOpenProfile?: OpenProfile
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onToggleReaction?: (emoji: string) => void
  resolveUserName?: (userId: string) => string
  resolveAuthorMentionText?: (authorId: string) => string | null
  onInsertMentionText?: (text: string) => void
  onQuoteBlock?: (messageId: string, block: BlockQuotePayload, seq?: number) => void

  onJump?: (seq?: number | null) => void
}) {
  const hoverCapable = useHoverCapable()
  const { message: msg, isLoading, refetch, isFetching } = useMessage(parentMessageId, {
    ...(parentChannelId ? { channelId: parentChannelId } : {}),
    serverId,
  })
  const authorProfile = useCanonicalCommunityProfile(msg?.authorId)
  const mentionText = msg ? resolveAuthorMentionText?.(msg.authorId) ?? null : null
  const avatarMention = useMobileAvatarMention({
    onMention: mentionText && onInsertMentionText
      ? () => onInsertMentionText(mentionText)
      : undefined,
    onProfileClick: (event) => {
      if (msg) {
        const fallback = community_settings_channels_deleted_user()
        const name = msg.authorId
          ? (authorProfile?.name ?? msg.authorName ?? fallback)
          : (msg.authorName ?? fallback)
        onOpenProfile?.(name, event, undefined, msg.authorId)
      }
    },
  })

  const openerMsgId = msg?.id
  const openerMsgSeq = msg?.seq
  const openerAuthorId = msg?.authorId
  const deletedUserLabel = community_settings_channels_deleted_user()
  const openerAuthorName = msg?.authorId
    ? (authorProfile?.name ?? msg.authorName ?? deletedUserLabel)
    : (msg?.authorName ?? deletedUserLabel)
  const handleQuoteBlock = useCallback(
    (block: BlockQuotePayload) => {
      if (openerMsgId) onQuoteBlock?.(openerMsgId, block, openerMsgSeq)
    },
    [onQuoteBlock, openerMsgId, openerMsgSeq],
  )
  const blockActions = useMemo<MessageBlockActionsContextValue>(() => ({
    enabled: true,
    ...(openerMsgId ? { messageId: openerMsgId } : {}),
    ...(typeof openerMsgSeq === "number" ? { messageSeq: openerMsgSeq } : {}),
    ...(parentChannelId ? { channelId: parentChannelId } : {}),
    ...(openerAuthorId ? { authorId: openerAuthorId } : {}),
    ...(openerAuthorName ? { authorName: openerAuthorName } : {}),
    ...(onQuoteBlock && openerMsgId ? { onQuoteBlock: handleQuoteBlock } : {}),
  }), [handleQuoteBlock, onQuoteBlock, openerAuthorId, openerAuthorName, openerMsgId, openerMsgSeq, parentChannelId])

  if (isLoading && !msg) return <ThreadOpenerSkeleton />

  if (msg?.deletedAt) {
    return (
      <div data-thread-opener data-msg-deleted="true" className="flex flex-col gap-2">
        <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
          <Hash className="size-3.5" />
          <span>{community_messages_thread_started_from_message()}</span>
        </div>
        <p className="text-sm italic text-muted-foreground">{community_messages_original_deleted()}</p>
      </div>
    )
  }

  if (!msg) {
    // The parent lives in the outer channel; if it was deleted (or the caller
    // lost access) we don't fail the thread view — just render a minimal
    // placeholder so the opener slot doesn't collapse the layout.
    return (
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
          <Hash className="size-3.5" />
          <span>{community_messages_thread_started_from_message()}</span>
        </div>
        <p className="text-sm italic text-muted-foreground">{community_messages_thread_original_unavailable()}</p>
        <Button
          variant="ghost"
          size="sm"
          className="h-11 self-start sm:h-8"
          disabled={isFetching}
          onClick={() => { void refetch({ cancelRefetch: false }) }}
        >
          {community_messages_thread_retry_original()}
        </Button>
      </div>
    )
  }

  const authorName = msg.authorId
    ? (authorProfile?.name ?? msg.authorName ?? deletedUserLabel)
    : (msg.authorName ?? deletedUserLabel)
  const avatarLabel = msg.authorId
    ? (authorProfile?.avatar ?? avatarInitial(authorName))
    : (msg.authorAvatar ?? avatarInitial(authorName))
  const visibleContent = msg.content ?? ""
  const embeddedPreviewIds = selectEmbeddedPreviewIds(visibleContent, msg.attachments)

  return (
    <div data-thread-opener className="group relative flex flex-col gap-2">
      <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <Hash className="size-3.5" />
        <span>{community_messages_thread_started_from()}</span>
      </div>

      {onJump && (
        <Button variant="ghost" size="sm"
          type="button"
          onClick={() => onJump(msg.seq)}
          className={cn(
            "absolute right-0 top-0 flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            hoverCapable ? "opacity-0 group-hover:opacity-100" : "opacity-100",
          )}
          aria-label={community_messages_jump_to_message()}
          title={community_messages_jump_to_message()}
        >
          <ArrowUpRight className="size-3.5" />
          {common_action_jump()}
        </Button>
      )}

      <div className="flex gap-2">
        <button
          type="button"
          {...avatarMention}
          className="shrink-0 self-start rounded-full outline-none select-none [-webkit-touch-callout:none] [-webkit-user-drag:none] focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={mentionText && onInsertMentionText
            ? community_messages_author_open_profile_mention_aria({ author: authorName })
            : community_messages_author_open_profile_aria({ author: authorName })}
        >
          <Avatar label={avatarLabel} seed={msg.authorId} size={40} />
        </button>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <MessageAuthorLine
            authorName={authorName}
            onAuthorClick={(e) => onOpenProfile?.(authorName, e, undefined, msg.authorId)}
            timestamp={formatMessageTime(msg.createdAt)}
            timestampProps={{ dateTime: msg.createdAt }}
          />

          <MessageBlockActionsContext value={blockActions}>
            {visibleContent && (
              <MessageBody
                key={msg.id}
                messageId={msg.id}
                authorId={msg.authorId}
                text={visibleContent}
                attachments={msg.attachments}
                onOpenProfile={onOpenProfile}
                perspective={msg.authorId === viewerUserId ? "sender" : "recipient"}
              />
            )}

            {msg.attachments && msg.attachments.length > 0 && (
              <div className="flex flex-col gap-2">
                {msg.attachments.map((a, i) => {
                  if (a.id && embeddedPreviewIds.has(a.id)) return null
                  if (a.kind === "image") {
                    return (
                      <MessageImageAttachment
                        key={`${msg.id}:${i}`}
                        sourceKey={`${msg.id}:${i}`}
                        testId={tid.threadOpenerImage(i)}
                        attachment={a}
                        onOpen={onPreviewImage && (() => onPreviewImage(withImageGallery({
                          key: `${msg.id}:${i}`,
                          originalUrl: a.url,
                          thumbnailUrl: a.thumbnailUrl,
                          name: a.name,
                          width: a.width,
                          height: a.height,
                        }, [msg])))}
                      />
                    )
                  }
                  return <AttachmentCard key={i} attachment={a} onPreview={onPreviewAttachment} />
                })}
              </div>
            )}
          </MessageBlockActionsContext>

          {msg.reactions && msg.reactions.length > 0 && (
            <div>
              <MessageReactions
                messageId={msg.id}
                authorId={msg.authorId}
                authorName={authorName}
                authorAvatar={avatarLabel}
                createdAt={msg.createdAt}
                messagePreview={visibleContent}
                attachments={msg.attachments}
                onOpenProfile={onOpenProfile}
                perspective={msg.authorId === viewerUserId ? "sender" : "recipient"}
                reactions={msg.reactions}
                hoverCapable={hoverCapable}
                tooltipActive
                onToggleReaction={onToggleReaction}
                resolveUserName={resolveUserName}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function ThreadOpenerSkeleton() {
  return (
    <div data-thread-opener="loading" className="flex flex-col gap-2">
      <Skeleton className="h-4 w-32 rounded" />
      <div className="flex gap-2">
        <Skeleton className="size-10 shrink-0 rounded-full" />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <Skeleton className="h-5 w-32 rounded" />
          <Skeleton className="h-4 w-full max-w-80 rounded" />
          <Skeleton className="h-4 w-48 rounded" />
        </div>
      </div>
    </div>
  )
}
