"use client"

import { community_messages_original_deleted } from "#paraglide/messages/community_messages_original_deleted"
import { community_messages_reply_loading_aria } from "#paraglide/messages/community_messages_reply_loading_aria"
import {
  community_messages_reply_show_original_aria,
} from "#paraglide/messages/community_messages_reply_show_original_aria"
import {
  community_messages_reply_show_original_named_aria,
} from "#paraglide/messages/community_messages_reply_show_original_named_aria"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import type { Msg } from "@/lib/community/models/message"

export function MessageReplyPreview({ reply, authorName, onJump, avatarSize = 40, hideAvatar = false }: {
  reply: Msg["replyTo"]
  authorName: string
  onJump?: () => void
  avatarSize?: number
  hideAvatar?: boolean
}) {
  if (!reply) return null
  const loading = !reply.deleted && reply.loading === true
  const gridClass = hideAvatar
    ? "grid grid-cols-[minmax(0,1fr)]"
    : avatarSize === 32
      ? "grid grid-cols-[32px_minmax(0,1fr)] gap-2"
      : "grid grid-cols-[40px_minmax(0,1fr)] gap-2"
  const gridStyle = !hideAvatar && avatarSize !== 40 && avatarSize !== 32
    ? { gridTemplateColumns: `${avatarSize}px minmax(0, 1fr)` }
    : undefined
  const content = <>
    <div className="h-2 w-4 shrink-0 rounded-tl-md border-l-2 border-t-2 border-border" />
    {reply.deleted ? (
      <span className="truncate italic text-muted-foreground">
        {community_messages_original_deleted()}
      </span>
    ) : loading ? (
      <div
        role="status"
        aria-label={community_messages_reply_loading_aria()}
        className="flex min-w-0 flex-1 items-center gap-2"
      >
        <Skeleton aria-hidden className="h-3 w-16 shrink-0" />
        <Skeleton aria-hidden className="h-3 min-w-0 flex-1" />
      </div>
    ) : <>
      <span className="max-w-[40%] shrink-0 truncate text-foreground/80">@{authorName}</span>
      {" "}
      <span className="min-w-0 truncate">{reply.text}</span>
    </>}
  </>
  const baseClass = `${hideAvatar ? "col-start-1" : "col-start-2"} flex h-auto min-w-0 items-center justify-start gap-2 whitespace-nowrap p-0 text-left text-[0.8125rem] leading-snug font-normal text-muted-foreground`
  const interactive = Boolean(onJump && !reply.deleted)
  return <div className={gridClass} style={gridStyle}>
    {interactive ? (
      <Button
        variant="link"
        size="sm"
        aria-label={loading
          ? community_messages_reply_show_original_aria()
          : community_messages_reply_show_original_named_aria({ author: authorName, text: reply.text })}
        aria-busy={loading || undefined}
        onClick={onJump}
        className={`${baseClass} hover:text-foreground hover:no-underline`}
        style={{ height: "1.25rem" }}
      >
        {content}
      </Button>
    ) : (
      <div
        aria-busy={loading || undefined}
        className={baseClass}
        style={{ height: "1.25rem" }}
      >
        {content}
      </div>
    )}
  </div>
}
