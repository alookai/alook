"use client"

import { useState } from "react"
import { Forward } from "lucide-react"
import { ChevronDown, ChevronRight, File, ImageIcon } from "@/components/icons/lucide"
import type { ForwardedMessageEmbed, ForwardedMessageItem } from "@alook/shared"
import { Avatar } from "@/components/community/community-avatar"
import { Badge } from "@/components/ui/badge"
import { Separator } from "@/components/ui/separator"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

const COLLAPSED_ITEM_LIMIT = 3

function formatForwardedTimestamp(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}

function sourceBadgeLabel(card: ForwardedMessageEmbed): string {
  if (card.sourceLabel) return card.sourceLabel
  if (card.sourceKind === "dm") return "Direct Message"
  if (card.sourceKind === "group_dm") return "Group Chat"
  if (card.sourceKind === "thread") return "Thread"
  return "Channel"
}

function ForwardedItemRow({ item }: { item: ForwardedMessageItem }) {
  const timeLabel = formatForwardedTimestamp(item.createdAt)
  const avatarLabel = item.authorAvatar ?? item.authorName.slice(0, 1).toUpperCase()
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5 text-xs">
        <Avatar
          label={avatarLabel}
          seed={item.authorId ?? item.authorName}
          size={18}
        />
        <span className="min-w-0 truncate font-medium text-foreground">
          {item.authorName}
        </span>
        {timeLabel && (
          <span className="shrink-0 text-muted-foreground tabular-nums">
            {timeLabel}
          </span>
        )}
      </div>
      {item.content.trim().length > 0 && (
        <p className="whitespace-pre-wrap wrap-break-word text-sm leading-relaxed text-foreground/95">
          {item.content}
        </p>
      )}
      {item.attachments && item.attachments.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {item.attachments.map((att) => {
            const isImage = att.contentType.toLowerCase().startsWith("image/")
            const Icon = isImage ? ImageIcon : File
            return (
              <span
                key={att.id}
                className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/60 bg-muted/50 px-2 py-0.5 text-xs text-muted-foreground"
              >
                <Icon className="size-3 shrink-0" />
                <span className="max-w-44 truncate">{att.filename}</span>
              </span>
            )
          })}
        </div>
      )}
    </div>
  )
}

export function ForwardedMessageCard({
  card,
  onOpenSourceRef,
  className,
}: {
  card: ForwardedMessageEmbed
  onOpenSourceRef?: (ref: string) => void
  className?: string
}) {
  const [expanded, setExpanded] = useState(false)
  const isBundle = card.items.length > 1
  const canCollapse = card.items.length > COLLAPSED_ITEM_LIMIT
  const visibleItems = canCollapse && !expanded
    ? card.items.slice(0, COLLAPSED_ITEM_LIMIT)
    : card.items
  const hiddenCount = card.items.length - visibleItems.length
  const sourceText = sourceBadgeLabel(card)

  return (
    <div
      data-slot="forwarded-message-card"
      data-testid={tid.forwardMessageCard}
      className={cn(
        "mt-1.5 max-w-xl overflow-hidden rounded-lg border border-border/75 border-l-2 border-l-primary/70 bg-card/85 shadow-xs",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/50 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <Forward className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span className="truncate">
            {isBundle ? `Forwarded · ${card.items.length} messages` : "Forwarded"}
          </span>
        </div>
        {card.sourceRef && onOpenSourceRef ? (
          <button
            type="button"
            onClick={() => onOpenSourceRef(card.sourceRef!)}
            className="shrink-0 rounded-full border border-border/70 bg-background/80 px-2 py-0.5 text-xs font-medium text-primary transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {sourceText}
          </button>
        ) : (
          <Badge variant="secondary" className="h-5 shrink-0 px-2 py-0 text-xs font-normal text-muted-foreground">
            {sourceText}
          </Badge>
        )}
      </div>

      <div className="space-y-2.5 px-3 py-2.5">
        {visibleItems.map((item, index) => (
          <div key={`${item.authorId ?? item.authorName}:${item.createdAt}:${index}`}>
            {index > 0 && <Separator className="mb-2.5" />}
            <ForwardedItemRow item={item} />
          </div>
        ))}

        {canCollapse && (
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1 pt-0.5 text-xs font-medium text-primary transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {expanded ? (
              <>
                <ChevronDown className="size-3.5" />
                Show fewer
              </>
            ) : (
              <>
                <ChevronRight className="size-3.5" />
                Show {hiddenCount} more {hiddenCount === 1 ? "message" : "messages"}
              </>
            )}
          </button>
        )}
      </div>
    </div>
  )
}
