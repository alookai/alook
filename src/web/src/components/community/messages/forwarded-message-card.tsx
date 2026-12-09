"use client"

import { useState } from "react"
import { Forward } from "lucide-react"
import { ChevronDown, ChevronRight, File, ImageIcon } from "@/components/icons/lucide"
import type { ForwardedMessageEmbed, ForwardedMessageItem } from "@alook/shared"
import { Avatar } from "@/components/community/community-avatar"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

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

function ForwardedAttachmentChips({ item }: { item: ForwardedMessageItem }) {
  if (!item.attachments || item.attachments.length === 0) return null
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {item.attachments.map((att) => {
        const isImage = att.contentType.toLowerCase().startsWith("image/")
        const Icon = isImage ? ImageIcon : File
        return (
          <span
            key={att.id}
            className="inline-flex max-w-full items-center gap-1 rounded bg-background/70 px-1.5 py-0.5 text-xs text-muted-foreground"
          >
            <Icon className="size-3 shrink-0" />
            <span className="max-w-40 truncate">{att.filename}</span>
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
      <div className="flex items-center gap-1.5 text-xs">
        <Avatar
          label={avatarLabel}
          seed={item.authorId ?? item.authorName}
          size={16}
        />
        <span className="min-w-0 truncate font-medium text-foreground/90">
          {item.authorName}
        </span>
        {timeLabel && (
          <span className="shrink-0 text-muted-foreground tabular-nums">
            {timeLabel}
          </span>
        )}
      </div>
      {item.content.trim().length > 0 && (
        <p className="mt-0.5 whitespace-pre-wrap wrap-break-word text-sm leading-snug text-foreground/90">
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
      <div className="flex items-start gap-1.5">
        <span className="mt-0.5 shrink-0">
          <Avatar
            label={avatarLabel}
            seed={item.authorId ?? item.authorName}
            size={16}
          />
        </span>
        <p className="min-w-0 flex-1 whitespace-pre-wrap wrap-break-word text-foreground/90">
          <span className="mr-1.5 font-medium text-foreground">{item.authorName}</span>
          {item.content}
        </p>
      </div>
      <ForwardedAttachmentChips item={item} />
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
  const hiddenCount = card.items.length - COLLAPSED_ITEM_LIMIT
  const sourceLabel = sourceContextLabel(card)
  const canOpenSource = Boolean(card.sourceRef && onOpenSourceRef)

  return (
    <div
      data-slot="forwarded-message-card"
      data-testid={tid.forwardMessageCard}
      className={cn(
        "mt-1 max-w-lg rounded-r-md border-l-2 border-primary/55 bg-muted/35 px-2.5 py-1.5",
        className,
      )}
    >
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Forward className="size-3 shrink-0 text-primary/75" aria-hidden />
        <span className="font-medium text-foreground/75">
          {isBundle ? `Forwarded · ${card.items.length} messages` : "Forwarded"}
        </span>
        <span aria-hidden>·</span>
        {canOpenSource ? (
          <button
            type="button"
            onClick={() => onOpenSourceRef?.(card.sourceRef!)}
            className="min-w-0 truncate text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {sourceLabel}
          </button>
        ) : (
          <span className="min-w-0 truncate">{sourceLabel}</span>
        )}
      </div>

      <div className={cn("mt-1", isBundle ? "space-y-1" : "")}>
        {visibleItems.map((item, index) => (
          isBundle
            ? <BundleForwardedItem key={`${item.createdAt}-${index}`} item={item} />
            : <SingleForwardedItem key={`${item.createdAt}-${index}`} item={item} />
        ))}
      </div>

      {canCollapse && (
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          {expanded ? (
            <>
              <ChevronDown className="size-3" />
              <span>Show fewer</span>
            </>
          ) : (
            <>
              <ChevronRight className="size-3" />
              <span>
                Show {hiddenCount} more {hiddenCount === 1 ? "message" : "messages"}
              </span>
            </>
          )}
        </button>
      )}
    </div>
  )
}
