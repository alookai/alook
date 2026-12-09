"use client"

import { useState } from "react"
import { Forward } from "lucide-react"
import { ChevronDown, File, ImageIcon } from "@/components/icons/lucide"
import type { ForwardedMessageEmbed, ForwardedMessageItem } from "@alook/shared"
import { Avatar } from "@/components/community/community-avatar"
import { Card, CardContent, CardFooter } from "@/components/ui/card"
import { useChannelRefTarget } from "@/hooks/community/use-channel-ref-target"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import {
  navigateToChannelRefTarget,
  parseChannelRefDestination,
} from "@/lib/community/messages/channel-ref"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { useCommunityStore, useUiHandlers } from "@/stores/community"
import { useMessagePaneNavigation } from "./message-pane-navigation"

const COLLAPSED_ITEM_LIMIT = 2

function formatCompactTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}

function sourceContextLabel(card: ForwardedMessageEmbed): string {
  if (card.sourceLabel) return card.sourceLabel
  if (card.sourceKind === "dm") return "Direct Message"
  if (card.sourceKind === "group_dm") return "Group Chat"
  if (card.sourceKind === "thread") return "Thread"
  return "Channel"
}

function ConnectedForwardedSourceLink({
  sourceRef,
  label,
}: {
  sourceRef: string
  label: string
}) {
  const currentChannelId = useCommunityStore((s) => s.currentChannelId)
  const ui = useUiHandlers()
  const paneNav = useMessagePaneNavigation()
  const resolution = useChannelRefTarget(sourceRef)
  const { target, state, messageSeq } = resolution
  const canJump = state === "ready" && target !== null

  if (!canJump) {
    return <span className="min-w-0 truncate">{label}</span>
  }

  return (
    <button
      type="button"
      onClick={() => {
        const current = resolution.currentTarget()
        if (!current) return
        if (messageSeq !== undefined && paneNav && paneNav.channelId === current.channel.id) {
          paneNav.jumpToSeq(messageSeq)
          return
        }
        navigateToChannelRefTarget(current, messageSeq, ui, currentChannelId)
      }}
      className="min-w-0 cursor-pointer truncate font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      {label}
    </button>
  )
}

function ForwardedAttachmentChips({ item }: { item: ForwardedMessageItem }) {
  if (!item.attachments || item.attachments.length === 0) return null
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {item.attachments.map((att) => {
        const isImage = att.contentType.toLowerCase().startsWith("image/")
        const Icon = isImage ? ImageIcon : File
        return (
          <span
            key={att.id}
            className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/60 bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground"
          >
            <Icon className="size-3 shrink-0" />
            <span className="max-w-44 truncate">{att.filename}</span>
          </span>
        )
      })}
    </div>
  )
}

function SingleForwardedItem({ item }: { item: ForwardedMessageItem }) {
  const timeLabel = formatCompactTime(item.createdAt)
  const avatarLabel = item.authorAvatar ?? item.authorName.slice(0, 1).toUpperCase()
  return (
    <div className="min-w-0">
      <div className="flex items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 items-center gap-1.5">
          <Avatar
            label={avatarLabel}
            seed={item.authorId ?? item.authorName}
            size={18}
          />
          <span className="min-w-0 truncate font-semibold text-foreground">
            {item.authorName}
          </span>
        </div>
        {timeLabel && (
          <span className="shrink-0 text-muted-foreground tabular-nums">
            {timeLabel}
          </span>
        )}
      </div>
      {item.content.trim().length > 0 && (
        <p className="mt-1 whitespace-pre-wrap wrap-break-word text-sm leading-snug text-foreground/90">
          {item.content}
        </p>
      )}
      <ForwardedAttachmentChips item={item} />
    </div>
  )
}

function BundleForwardedItem({ item }: { item: ForwardedMessageItem }) {
  const avatarLabel = item.authorAvatar ?? item.authorName.slice(0, 1).toUpperCase()
  return (
    <div className="min-w-0 text-sm leading-snug">
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0">
          <Avatar
            label={avatarLabel}
            seed={item.authorId ?? item.authorName}
            size={18}
          />
        </span>
        <p className="min-w-0 flex-1 whitespace-pre-wrap wrap-break-word text-foreground/90">
          <span className="mr-1.5 font-semibold text-foreground">{item.authorName}</span>
          {item.content}
        </p>
      </div>
      <ForwardedAttachmentChips item={item} />
    </div>
  )
}

export function ForwardedMessageCard({
  card,
  readOnly = false,
  onOpenSourceRef,
  className,
}: {
  card: ForwardedMessageEmbed
  readOnly?: boolean
  onOpenSourceRef?: (ref: string) => void
  className?: string
}) {
  const [expanded, setExpanded] = useState(false)
  const hasCommunityDb = useOptionalCommunityDbRegistry() !== null
  const isBundle = card.items.length > 1
  const canCollapse = card.items.length > COLLAPSED_ITEM_LIMIT
  const visibleItems = canCollapse && !expanded
    ? card.items.slice(0, COLLAPSED_ITEM_LIMIT)
    : card.items
  const hiddenCount = card.items.length - COLLAPSED_ITEM_LIMIT
  const sourceLabel = sourceContextLabel(card)
  const canOpenViaCallback = Boolean(!readOnly && card.sourceRef && onOpenSourceRef)
  const canOpenViaRouter = Boolean(
    !readOnly
      && !onOpenSourceRef
      && hasCommunityDb
      && card.sourceRef
      && parseChannelRefDestination(card.sourceRef) !== null,
  )

  return (
    <Card
      size="sm"
      data-testid={tid.forwardMessageCard}
      className={cn(
        "mt-1.5 w-full max-w-104 gap-0 py-0 data-[size=sm]:gap-0 data-[size=sm]:py-0",
        className,
      )}
    >
      <CardContent
        className={cn(
          "px-3.5 py-2.5 group-data-[size=sm]/card:px-3.5",
          isBundle ? "space-y-1.5" : "",
        )}
      >
        {visibleItems.map((item, index) => (
          isBundle
            ? <BundleForwardedItem key={`${item.createdAt}-${index}`} item={item} />
            : <SingleForwardedItem key={`${item.createdAt}-${index}`} item={item} />
        ))}
        {canCollapse && (
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex cursor-pointer items-center gap-1 pt-0.5 text-xs font-medium text-primary transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <span>
              {expanded
                ? "Show fewer"
                : `Show ${hiddenCount} more ${hiddenCount === 1 ? "message" : "messages"}`}
            </span>
            <ChevronDown
              className={cn(
                "size-3 transition-transform duration-150",
                expanded && "rotate-180",
              )}
              aria-hidden
            />
          </button>
        )}
      </CardContent>

      <CardFooter className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-none border-t border-border/50 bg-muted/30 px-3.5 py-1.5 text-xs text-muted-foreground group-data-[size=sm]/card:px-3.5 group-data-[size=sm]/card:py-1.5 dark:bg-muted/15">
        <Forward className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        <span className="shrink-0 font-medium text-foreground/80">
          {isBundle ? `Forwarded · ${card.items.length} messages` : "Forwarded"}
        </span>
        <span aria-hidden className="shrink-0 opacity-50">·</span>
        {canOpenViaCallback ? (
          <button
            type="button"
            onClick={() => onOpenSourceRef?.(card.sourceRef!)}
            className="min-w-0 cursor-pointer truncate font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {sourceLabel}
          </button>
        ) : canOpenViaRouter && card.sourceRef ? (
          <ConnectedForwardedSourceLink sourceRef={card.sourceRef} label={sourceLabel} />
        ) : (
          <span className="min-w-0 truncate">{sourceLabel}</span>
        )}
      </CardFooter>
    </Card>
  )
}
