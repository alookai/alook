"use client"

import type { ReactNode } from "react"
import { Forward } from "lucide-react"
import { ChevronRight, File, ImageIcon } from "@/components/icons/lucide"
import type { ForwardedMessageEmbed, ForwardedMessageItem } from "@alook/shared"
import { Avatar } from "@/components/community/community-avatar"
import { Card, CardFooter } from "@/components/ui/card"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import type { Attachment } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { useUiHandlers, type ForwardedMessagesPreviewTarget } from "@/stores/community"
import { ForwardedSourceLink } from "./forwarded-message-source"

const PREVIEW_ITEM_LIMIT = 4

function collapseSingleLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim()
}

function formatAttachmentSummaryText(item: ForwardedMessageItem): string {
  const attachments = item.attachments
  if (!attachments || attachments.length === 0) return ""
  if (attachments.length === 1) {
    const first = attachments[0]!
    return first.filename
  }
  return `${attachments.length} attachments`
}

function ForwardedCompactItemRow({ item }: { item: ForwardedMessageItem }) {
  const avatarLabel = item.authorAvatar ?? item.authorName.slice(0, 1).toUpperCase()
  const singleLineText = collapseSingleLine(item.content)
  const attachments = item.attachments ?? []
  const hasAttachments = attachments.length > 0
  const primaryAttachment = attachments[0]
  const primaryIsImage = Boolean(primaryAttachment?.contentType.toLowerCase().startsWith("image/"))
  const AttachmentIcon = primaryIsImage ? ImageIcon : File
  const fallbackText = !singleLineText && hasAttachments
    ? formatAttachmentSummaryText(item)
    : ""

  return (
    <div
      data-slot="forwarded-preview-row"
      className="flex min-w-0 items-center gap-2 text-sm leading-snug"
    >
      <span className="shrink-0">
        <Avatar
          label={avatarLabel}
          seed={item.authorId ?? item.authorName}
          size={18}
        />
      </span>
      <p className="min-w-0 flex-1 truncate text-muted-foreground">
        <span className="mr-1.5 font-semibold text-foreground">{item.authorName}</span>
        {singleLineText ? (
          <span className="text-foreground/85">{singleLineText}</span>
        ) : fallbackText ? (
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <AttachmentIcon className="inline size-3 shrink-0" aria-hidden />
            <span>{fallbackText}</span>
          </span>
        ) : null}
      </p>
      {singleLineText && hasAttachments && (
        <span className="inline-flex max-w-32 shrink-0 items-center gap-1 rounded-md border border-border/60 bg-muted/40 px-1.5 py-0.5 text-xs leading-none text-muted-foreground">
          <AttachmentIcon className="size-3 shrink-0" aria-hidden />
          <span className="truncate">{formatAttachmentSummaryText(item)}</span>
        </span>
      )}
    </div>
  )
}

function ForwardedCardTriggerButton({
  ariaLabel,
  disabled,
  onClick,
  children,
}: {
  ariaLabel: string
  disabled: boolean
  onClick?: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      data-testid={tid.forwardMessageCardTrigger}
      disabled={disabled}
      aria-label={ariaLabel}
      onClick={onClick}
      className={cn(
        "group/forward flex w-full min-w-0 items-center gap-2 alook-rounded-t-inherit alook-rounded-b-inherit-last px-3.5 py-2.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset",
        disabled
          ? "cursor-default"
          : "cursor-pointer hover:bg-accent/40",
      )}
    >
      {children}
      {!disabled && (
        <ChevronRight
          className="size-4 shrink-0 text-muted-foreground/60 transition-transform duration-150 group-hover/forward:translate-x-0.5 group-hover/forward:text-foreground/80"
          aria-hidden
        />
      )}
    </button>
  )
}

function ConnectedForwardedCardTrigger({
  ariaLabel,
  disabled,
  target,
  children,
}: {
  ariaLabel: string
  disabled: boolean
  target: ForwardedMessagesPreviewTarget
  children: ReactNode
}) {
  const ui = useUiHandlers()
  return (
    <ForwardedCardTriggerButton
      ariaLabel={ariaLabel}
      disabled={disabled}
      onClick={() => {
        if (disabled) return
        ui.previewForwardedMessages(target)
      }}
    >
      {children}
    </ForwardedCardTriggerButton>
  )
}

export function ForwardedMessageCard({
  card,
  attachments,
  readOnly = false,
  selectMode = false,
  onOpenSourceRef,
  onOpenForwarded,
  className,
}: {
  card: ForwardedMessageEmbed
  attachments?: readonly Attachment[]
  readOnly?: boolean
  selectMode?: boolean
  onOpenSourceRef?: (ref: string) => void
  onOpenForwarded?: (target: ForwardedMessagesPreviewTarget) => void
  className?: string
}) {
  const hasCommunityDb = useOptionalCommunityDbRegistry() !== null
  const isBundle = card.items.length > 1
  const visibleItems = card.items.slice(0, PREVIEW_ITEM_LIMIT)
  const hiddenCount = Math.max(0, card.items.length - PREVIEW_ITEM_LIMIT)
  const ariaLabel = isBundle
    ? `View ${card.items.length} forwarded messages`
    : "View forwarded message"

  const previewTarget: ForwardedMessagesPreviewTarget = {
    card,
    ...(attachments ? { attachments } : {}),
    ...(readOnly ? { readOnly } : {}),
    ...(onOpenSourceRef ? { onOpenSourceRef } : {}),
  }

  const previewRows = (
    <div className={cn("min-w-0 flex-1", isBundle ? "space-y-1.5" : "")}>
      {visibleItems.map((item, index) => (
        <ForwardedCompactItemRow
          key={`${item.createdAt}-${index}`}
          item={item}
        />
      ))}
      {hiddenCount > 0 && (
        <p className="pt-0.5 text-xs font-medium text-muted-foreground">
          +{hiddenCount} more {hiddenCount === 1 ? "message" : "messages"}
        </p>
      )}
    </div>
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
      {onOpenForwarded ? (
        <ForwardedCardTriggerButton
          ariaLabel={ariaLabel}
          disabled={selectMode}
          onClick={() => {
            if (selectMode) return
            onOpenForwarded(previewTarget)
          }}
        >
          {previewRows}
        </ForwardedCardTriggerButton>
      ) : hasCommunityDb ? (
        <ConnectedForwardedCardTrigger
          ariaLabel={ariaLabel}
          disabled={selectMode}
          target={previewTarget}
        >
          {previewRows}
        </ConnectedForwardedCardTrigger>
      ) : (
        <ForwardedCardTriggerButton
          ariaLabel={ariaLabel}
          disabled
        >
          {previewRows}
        </ForwardedCardTriggerButton>
      )}

      <CardFooter className="flex items-center gap-x-1.5 rounded-none border-t border-border/50 bg-muted/30 px-3.5 py-1.5 text-xs text-muted-foreground group-data-[size=sm]/card:px-3.5 group-data-[size=sm]/card:py-1.5 dark:bg-muted/15">
        <Forward className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        <span className="shrink-0 font-medium text-foreground/80">
          {isBundle ? `Forwarded · ${card.items.length} messages` : "Forwarded"}
        </span>
        <span aria-hidden className="shrink-0 opacity-50">·</span>
        <span className="flex min-w-0 flex-1 items-center">
          <ForwardedSourceLink
            card={card}
            readOnly={readOnly}
            onOpenSourceRef={onOpenSourceRef}
          />
        </span>
      </CardFooter>
    </Card>
  )
}
