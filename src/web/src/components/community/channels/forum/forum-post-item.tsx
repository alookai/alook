"use client"

import { common_label_pinned } from "#paraglide/messages/common_label_pinned"
import { community_channels_dm_pin_to_top } from "#paraglide/messages/community_channels_dm_pin_to_top"
import { community_channels_dm_unpin_from_top } from "#paraglide/messages/community_channels_dm_unpin_from_top"
import { community_channels_forum_active_at } from "#paraglide/messages/community_channels_forum_active_at"
import { community_channels_forum_archived } from "#paraglide/messages/community_channels_forum_archived"
import { community_channels_forum_more_tags_aria } from "#paraglide/messages/community_channels_forum_more_tags_aria"
import {
  community_channels_forum_post_archived_aria,
} from "#paraglide/messages/community_channels_forum_post_archived_aria"
import { memo, useCallback, useState, type ReactNode } from "react"
import { PinOff } from "lucide-react"
import { Archive, MessagesSquare, Pin } from "@/components/icons/lucide"
import { AvatarGroup, AvatarGroupCount } from "@/components/ui/avatar"
import { Button } from "@/components/ui/button"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { avatarInitial } from "@/lib/community/media/avatar"
import { formatRelativeTime } from "@/lib/community/format-time"
import type { ForumThread } from "@/lib/community/models/message"
import type { CommunityProfile } from "@/lib/community/models/people"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { tid } from "@/lib/community/testids"
import { isPrimaryUnmodifiedPointerDown } from "@/lib/analytics-foundation"
import { startThreadOpenTimer } from "@/lib/community/navigation/channel-switch-telemetry"
import { cn } from "@/lib/utils"
import { FORUM_ARCHIVE_TAG } from "@alook/shared"
import { Avatar } from "../../community-avatar"
import { InlineMarkdown } from "../../messages/markdown/inline-marks"

const MAX_AVATARS = 5
const MAX_VISIBLE_TAGS = 2

export function shouldActivateForumRow(event: {
  key: string
  target: EventTarget | null
  currentTarget: EventTarget | null
}) {
  return event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")
}

function ForumTagSummary({ tags }: { tags: string[] }) {
  const ordinaryTags = tags.filter((tag) => tag !== FORUM_ARCHIVE_TAG)
  const shown = ordinaryTags.slice(0, MAX_VISIBLE_TAGS)
  const hidden = ordinaryTags.slice(MAX_VISIBLE_TAGS)
  if (shown.length === 0) return null

  return (
    <div
      className="flex min-w-0 items-center gap-2 max-sm:order-last max-sm:basis-full max-sm:pl-7"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {shown.map((tag) => <span key={tag} className="max-w-24 truncate py-0.5 -my-0.5">#{tag}</span>)}
      {hidden.length > 0 && (
        <Popover>
          <PopoverTrigger
            render={(
              <Button variant="ghost" size="sm"
                type="button"
                className="h-auto shrink-0 px-1 py-0.5 text-xs"
                aria-label={community_channels_forum_more_tags_aria({ count: hidden.length })}
                onClick={(event) => event.stopPropagation()}
              >
                +{hidden.length}
              </Button>
            )}
          />
          <PopoverContent
            side="top"
            align="start"
            className="flex w-52 flex-wrap gap-2 p-2"
            onClick={(event) => event.stopPropagation()}
          >
            {ordinaryTags.map((tag) => (
              <span key={tag} className="rounded-md bg-muted px-1.5 py-1 text-xs text-muted-foreground">#{tag}</span>
            ))}
          </PopoverContent>
        </Popover>
      )}
    </div>
  )
}

const ForumPostTitle = memo(function ForumPostTitle({
  name,
  postId,
  seq,
  pinned,
  archived,
}: {
  name: string
  postId: string
  seq?: number
  pinned?: boolean
  archived?: boolean
}) {
  const titleWithSeq = `${name}${seq === undefined ? "" : ` #${seq}`}`
  return (
    <h3
      data-testid={tid.forumThreadTitle(postId)}
      aria-label={
        archived
          ? community_channels_forum_post_archived_aria({ title: titleWithSeq })
          : titleWithSeq
      }
      title={name}
      className="w-full min-w-0 max-w-full self-center text-base font-semibold leading-snug"
    >
      <span className="flex min-w-0 max-w-full items-baseline">
        {pinned && (
          <Pin
            data-testid={tid.forumPostPinnedBadge(postId)}
            aria-label={common_label_pinned()}
            className="mr-1.5 size-3.5 shrink-0 self-center text-primary"
          />
        )}
        <span
          data-testid={tid.forumThreadTitleText(postId)}
          className={cn("min-w-0 truncate py-0.5 -my-0.5", archived && "text-muted-foreground")}
        >
          <InlineMarkdown text={name} />
        </span>
        {seq === undefined ? null : (
          <span
            data-testid={tid.forumThreadSeq(postId)}
            className="ml-1.5 shrink-0 whitespace-nowrap font-mono text-13 font-medium tabular-nums text-muted-foreground"
          >
            <span className="opacity-60">#</span>{seq}
          </span>
        )}
        {archived && (
          <span
            data-slot="community-forum-post-archived"
            data-testid={tid.forumPostArchivedBadge(postId)}
            className="ml-2 inline-flex h-5 shrink-0 items-center gap-1 self-center rounded-md border border-border/70 bg-muted/80 px-1.5 text-xs font-medium text-muted-foreground"
          >
            <Archive aria-hidden="true" className="size-3 shrink-0" />
            {community_channels_forum_archived()}
          </span>
        )}
      </span>
    </h3>
  )
})

export const ForumPostItem = memo(function ForumPostItem({ post: p, profilesByUserId, onOpen, onTogglePin, actions, showArchivedBadge = false }: {
  post: ForumThread
  profilesByUserId: ReadonlyMap<string, CommunityProfile>
  onOpen: (postId: string) => void
  onTogglePin?: (post: ForumThread) => void
  actions?: ReactNode
  showArchivedBadge?: boolean
}) {
  const [menuActivated, setMenuActivated] = useState(false)
  const activateMenu = useCallback(() => {
    if (!menuActivated) setMenuActivated(true)
  }, [menuActivated])
  const isArchived = Boolean(p.archived || p.tags.includes(FORUM_ARCHIVE_TAG))
  const showArchived = showArchivedBadge && isArchived
  const isPinned = Boolean(p.pinnedAt)
  const canPin = Boolean(onTogglePin && !isArchived)
  const handleTogglePin = useCallback(() => {
    onTogglePin?.(p)
  }, [onTogglePin, p])
  const hasPreview = p.preview.trim().length > 0
  const hasOrdinaryTags = p.tags.some((tag) => tag !== FORUM_ARCHIVE_TAG)
  const author = readCommunityProfile(
    profilesByUserId.get(p.authorId),
    p.authorId,
  )
  const others = p.participants.filter((m) => m.id !== p.authorId)
  const shown = others.slice(0, MAX_AVATARS)
  const participantTotal = p.participantCount ?? others.length + 1
  const overflow = Math.max(0, participantTotal - 1 - shown.length)
  const postBody = (
    <div
      role="button"
      tabIndex={0}
      data-slot="community-forum-post"
      data-page-swipe-navigation-row=""
      data-msg-id={p.openerMessageId || undefined}
      data-pinned={isPinned ? "true" : undefined}
      data-archived={isArchived ? "true" : undefined}
      data-testid={tid.forumThreadCard(p.id)}
      onPointerDown={(event) => {
        if (isPrimaryUnmodifiedPointerDown(event)) startThreadOpenTimer(p.id, { pointerDown: true })
      }}
      onClick={() => onOpen(p.id)}
      onKeyDown={(event) => {
        if (!shouldActivateForumRow(event)) return
        event.preventDefault()
        onOpen(p.id)
      }}
      className="relative cursor-pointer rounded px-4 py-0 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className={cn(
        "mb-2 grid gap-x-2",
        hasPreview ? "grid-rows-[minmax(2rem,max-content)_auto]" : "grid-rows-[minmax(2rem,max-content)]",
        actions ? "grid-cols-[minmax(0,1fr)_auto]" : "grid-cols-1",
      )}>
        <ForumPostTitle name={p.name} postId={p.id} seq={p.parentSeq} pinned={isPinned} archived={showArchived} />
        {actions}

        {hasPreview && (
          <p data-slot="community-forum-post-preview" className="col-span-full row-start-2 line-clamp-2 text-13 text-muted-foreground">{p.preview}</p>
        )}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Avatar label={author.avatar} seed={p.authorId} size={20} />
        <span data-slot="community-forum-post-author" title={author.name} className="min-w-0 max-w-[min(12rem,40%)] shrink-0 truncate py-0.5 -my-0.5 font-medium text-foreground" suppressHydrationWarning>{author.name}</span>
        <span className="shrink-0" aria-hidden>·</span>
        <span className="shrink-0 tabular-nums" suppressHydrationWarning>
          {community_channels_forum_active_at({ time: formatRelativeTime(p.lastMessageAt) })}
        </span>
        {hasOrdinaryTags && <span className="shrink-0 max-sm:hidden" aria-hidden>·</span>}
        <ForumTagSummary tags={p.tags} />
        <span className="ml-auto flex shrink-0 items-center gap-2">
          {others.length > 0 && (
            <AvatarGroup className="-space-x-1.25" data-testid={tid.forumThreadAvatars(p.id)}>
              {shown.map((member) => {
                const canonical = profilesByUserId.get(member.id)
                const avatar = canonical
                  ? readCommunityProfile(canonical, member.id).avatar
                  : (member.avatar || avatarInitial(member.name))
                return (
                  <Avatar key={member.id} label={avatar} seed={member.id} size={19} ringColor="var(--background)" />
                )
              })}
              {overflow > 0 && <AvatarGroupCount className="size-4.75 text-[0.625rem] tabular-nums">+{overflow}</AvatarGroupCount>}
            </AvatarGroup>
          )}
          <span className="flex items-center gap-1 tabular-nums">
            <MessagesSquare className="size-3.5" /> {Math.max(0, p.messageCount)}
          </span>
        </span>
      </div>
    </div>
  )

  if (!canPin) return postBody

  return (
    <ContextMenu>
      <ContextMenuTrigger
        onPointerEnter={activateMenu}
        onFocusCapture={activateMenu}
        onContextMenuCapture={activateMenu}
        onPointerDownCapture={activateMenu}
        onTouchStartCapture={activateMenu}
        onKeyDownCapture={activateMenu}
        render={<div className="w-full" />}
      >
        {postBody}
      </ContextMenuTrigger>
      {menuActivated && (
        <ContextMenuContent className="w-44">
          <ContextMenuItem
            onClick={(event) => {
              event.stopPropagation()
              handleTogglePin()
            }}
          >
            {isPinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
            <span>{isPinned ? community_channels_dm_unpin_from_top() : community_channels_dm_pin_to_top()}</span>
          </ContextMenuItem>
        </ContextMenuContent>
      )}
    </ContextMenu>
  )
})
