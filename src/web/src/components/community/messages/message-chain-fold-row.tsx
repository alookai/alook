"use client"

import { memo } from "react"
import { ChevronDown } from "@/components/icons/lucide"
import { Avatar } from "../community-avatar"
import { avatarInitial } from "@/lib/community/media/avatar"
import { useCanonicalCommunityIdentity } from "@/lib/community-db/projections"
import type {
  MessageChainParticipant,
  MessageChainReplyTarget,
} from "@/lib/community/messages/message-list-items"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import styles from "./message-chain-fold-row.module.css"

function ChainParticipantAvatar({
  participant,
  expanded,
}: {
  participant: MessageChainParticipant
  expanded: boolean
}) {
  const profile = useCanonicalCommunityIdentity(participant.id)
  const name = profile?.name ?? participant.name
  const label = profile?.avatar ?? participant.avatar ?? avatarInitial(name)
  return (
    <span
      data-slot="message-chain-participant-avatar"
      className={cn(
        "inline-flex shrink-0 rounded-full ring-2",
        expanded
          ? "ring-background dark:ring-card"
          : "ring-muted dark:ring-popover",
      )}
    >
      <Avatar label={label} seed={participant.id} size={20} />
    </span>
  )
}

function ChainRootReplyHeader({
  replyTo,
  gutterWidth,
  onJumpTo,
}: {
  replyTo: MessageChainReplyTarget
  gutterWidth: number
  onJumpTo?: (id: string) => void
}) {
  const profile = useCanonicalCommunityIdentity(replyTo.authorId)
  const authorName = (replyTo.authorId ? profile?.name : undefined) ?? replyTo.authorName
  const avatarLabel = (replyTo.authorId ? profile?.avatar : undefined) ?? replyTo.authorAvatar ?? avatarInitial(authorName)
  const interactive = Boolean(onJumpTo && !replyTo.deleted)

  const content = replyTo.deleted ? (
    <span className="truncate italic text-muted-foreground">Original message was deleted</span>
  ) : (
    <>
      <span aria-hidden="true" className="inline-flex shrink-0">
        <Avatar label={avatarLabel} seed={replyTo.authorId ?? authorName} size={16} />
      </span>
      <span className="max-w-[40%] shrink-0 truncate font-medium text-foreground/80">
        @{authorName}
      </span>
      {" "}
      <span className="min-w-0 truncate">{replyTo.text}</span>
    </>
  )

  return (
    <div
      data-slot="message-chain-reply-row"
      className="relative flex h-5 min-w-0 items-center"
    >
      {gutterWidth > 0 ? (
        <span aria-hidden="true" className="h-5 shrink-0" style={{ width: gutterWidth }} />
      ) : null}
      {interactive ? (
        <button
          type="button"
          data-slot="message-chain-reply-quote"
          aria-label={`Show original message: @${authorName} ${replyTo.text}`}
          onClick={() => onJumpTo?.(replyTo.id)}
          className="relative flex h-5 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded text-left text-xs leading-5 font-normal text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring before:absolute before:-top-2 before:bottom-0 before:inset-x-0 before:content-[''] sm:before:hidden"
        >
          {content}
        </button>
      ) : (
        <div
          data-slot="message-chain-reply-quote"
          className="flex h-5 min-w-0 max-w-full items-center gap-1.5 text-xs leading-5 font-normal text-muted-foreground"
        >
          {content}
        </div>
      )}
    </div>
  )
}

export const MessageChainFoldRow = memo(function MessageChainFoldRow({
  count,
  expanded,
  participants,
  replyTo,
  avatarSize = 40,
  groupId,
  memberIds,
  onToggleGroup,
  onJumpTo,
}: {
  count: number
  expanded: boolean
  participants: readonly MessageChainParticipant[]
  replyTo?: MessageChainReplyTarget
  avatarSize?: number
  groupId: string
  memberIds?: readonly string[]
  onToggleGroup: (groupId: string, memberIds?: readonly string[]) => void
  onJumpTo?: (id: string) => void
}) {
  const primaryLabel = expanded
    ? (count === 1 ? "Hide 1 message" : `Hide ${count} messages`)
    : (count === 1 ? "1 hidden message" : `${count} hidden messages`)
  const gutterWidth = avatarSize > 0 ? avatarSize + 8 : 0
  // Exact integer left coordinate for a 2px stroke centered on `avatarSize / 2`
  // (matches native `MessageReplyPreview` `border-l-2 border-t-2` with zero sub-pixel drift).
  const connectorLeft = avatarSize > 0 ? Math.floor(avatarSize / 2) - 1 : 0
  const hasReplyHeader = Boolean(replyTo)
  const connectorTop = hasReplyHeader ? 9 : 13
  const connectorWidth = hasReplyHeader ? Math.max(12, gutterWidth - connectorLeft - 5) : Math.max(12, gutterWidth - connectorLeft)

  return (
    <div
      data-slot="message-chain-fold"
      data-message-chain-fold={expanded ? "expanded" : "collapsed"}
      className="relative flex min-w-0 flex-col text-xs"
    >
      {avatarSize > 0 ? (
        <span
          aria-hidden="true"
          data-slot="message-chain-fold-connector"
          className={cn(
            "pointer-events-none absolute border-t-2 border-l-2 border-chain-rail",
            expanded ? "-bottom-1" : "-bottom-1.5",
          )}
          style={{
            left: connectorLeft,
            top: connectorTop,
            width: connectorWidth,
            borderTopLeftRadius: hasReplyHeader ? "18px 20px" : "14px 14px",
          }}
        />
      ) : null}

      {replyTo ? (
        <ChainRootReplyHeader
          replyTo={replyTo}
          gutterWidth={gutterWidth}
          onJumpTo={onJumpTo}
        />
      ) : null}

      <div className={cn("relative flex min-w-0 items-center", hasReplyHeader && "mt-1.5")}>
        {avatarSize > 0 ? (
          <span
            aria-hidden="true"
            data-slot="message-chain-fold-gutter"
            className="h-7 shrink-0"
            style={{ width: gutterWidth }}
          />
        ) : null}

        <button
          type="button"
          data-testid={tid.messageChainFold}
          aria-expanded={expanded}
          onClick={() => onToggleGroup(groupId, memberIds)}
          className={cn(
            styles.trigger,
            "-my-2 flex min-h-11 min-w-0 max-w-full cursor-pointer items-center text-left focus-visible:outline-none sm:my-0 sm:h-7 sm:min-h-0",
          )}
        >
          <span
            data-slot="message-chain-fold-surface"
            className={cn(
              "inline-flex h-7 min-w-0 max-w-full items-center gap-2 rounded-full border pl-1.5 pr-2.5 text-xs leading-none text-foreground shadow-xs transition-colors duration-150 motion-reduce:transition-none",
              expanded ? styles.surfaceExpanded : styles.surface,
            )}
          >
            {participants.length > 0 ? (
              <span
                data-slot="message-chain-fold-avatars"
                className="flex shrink-0 items-center -space-x-1.5"
              >
                {participants.map((participant) => (
                  <ChainParticipantAvatar
                    key={participant.id}
                    participant={participant}
                    expanded={expanded}
                  />
                ))}
              </span>
            ) : null}
            <span className="truncate font-semibold text-foreground">
              {primaryLabel}
            </span>
            <ChevronDown
              isAnimated={false}
              aria-hidden="true"
              className={cn(
                "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                expanded ? cn(styles.chevronExpanded, "rotate-180") : styles.chevron,
              )}
            />
          </span>
        </button>
      </div>
    </div>
  )
})
