"use client"

import * as m from "#paraglide/messages"
import { community_messages_forwarded_many_title } from "#paraglide/messages/community_messages_forwarded_many_title"
import { community_messages_forwarded_more_count } from "#paraglide/messages/community_messages_forwarded_more_count"
import { useOpenDesktopPane } from "@/contexts/community/desktop-pane-context"
import type { ReactNode } from "react"
import { BarChart3, ChevronRight, File, FileText, Gamepad2, ImageIcon, Presentation } from "@/components/icons/lucide"
import {
  messagePreviewCoreText,
  type ForwardedMessageEmbed,
  type ForwardedMessageItem,
} from "@alook/shared"
import { Avatar } from "@/components/community/community-avatar"
import { Card } from "@/components/ui/card"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { describePageType } from "@/lib/community/media/open-artifact-meta"
import type { Attachment } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { useUiHandlers, type ForwardedMessagesPreviewTarget } from "@/stores/community"

function useForwardedPane() {
  const open = useOpenDesktopPane()
  return (target: ForwardedMessagesPreviewTarget, fallback: (target: ForwardedMessagesPreviewTarget) => void) => {
    if (!open || !target.messageId) return fallback(target)
    open({
      key: `message:forwarded:${target.messageId}`,
      title: community_messages_forwarded_many_title(),
      icon: "forwarded",
      forwarded: target,
    })
  }
}

const PREVIEW_ITEM_LIMIT = 5

function formatAttachmentFallbackText(item: ForwardedMessageItem): string {
  const attachments = item.attachments
  if (!attachments || attachments.length === 0) return ""
  if (attachments.length === 1) {
    return attachments[0]!.contentType.toLowerCase().startsWith("image/")
      ? m.community_messages_share_image_short()
      : m.community_messages_attachment_fallback_title()
  }
  return m.community_social_email_attachment_many({ count: String(attachments.length) })
}

function formatPageFallbackText(item: ForwardedMessageItem): string {
  const pages = item.pages
  if (!pages || pages.length === 0) return ""
  if (pages.length === 1) {
    return describePageType(pages[0]!.type).label
  }
  return `${pages.length} pages`
}

function ForwardedCompactItemRow({ item }: { item: ForwardedMessageItem }) {
  const avatarLabel = item.authorAvatar ?? item.authorName.slice(0, 1).toUpperCase()
  const singleLineText = messagePreviewCoreText({ content: item.content })
  const attachments = item.attachments ?? []
  const pages = item.pages ?? []
  const hasAttachments = attachments.length > 0
  const primaryAttachment = attachments[0]
  const primaryIsImage = Boolean(primaryAttachment?.contentType.toLowerCase().startsWith("image/"))
  const primaryPageKind = pages[0] ? describePageType(pages[0].type).kind : null
  const FallbackIcon = hasAttachments
    ? (primaryIsImage ? ImageIcon : File)
    : primaryPageKind === "docs"
      ? FileText
      : primaryPageKind === "slides"
        ? Presentation
        : primaryPageKind === "dashboard"
          ? BarChart3
          : primaryPageKind === "game"
            ? Gamepad2
            : File
  const fallbackText = !singleLineText
    ? [formatAttachmentFallbackText(item), formatPageFallbackText(item)].filter(Boolean).join(" · ")
    : ""

  return (
    <div
      data-slot="forwarded-preview-row"
      className="flex min-w-0 items-center gap-2 text-sm leading-5"
    >
      <span className="flex size-5 shrink-0 items-center justify-center">
        <Avatar
          label={avatarLabel}
          seed={item.authorId ?? item.authorName}
          size={20}
        />
      </span>
      {singleLineText ? (
        <p className="min-w-0 flex-1 truncate leading-5 text-muted-foreground">
          <span className="mr-1 font-semibold text-foreground">{item.authorName}:</span>
          <span className="text-foreground/85">{singleLineText}</span>
        </p>
      ) : fallbackText ? (
        <div className="flex min-w-0 flex-1 items-center gap-1 leading-5 text-muted-foreground">
          <span className="shrink-0 font-semibold text-foreground">{item.authorName}:</span>
          <FallbackIcon className="size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 truncate">{fallbackText}</span>
        </div>
      ) : (
        <p className="min-w-0 flex-1 truncate leading-5 font-semibold text-foreground">
          {item.authorName}
        </p>
      )}
    </div>
  )
}

function ForwardedCardTriggerButton({
  ariaLabel,
  disabled,
  onClick,
  onIntent,
  children,
}: {
  ariaLabel: string
  disabled: boolean
  onClick?: () => void
  onIntent?: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      data-testid={tid.forwardMessageCardTrigger}
      disabled={disabled}
      aria-label={ariaLabel}
      onClick={onClick}
      onPointerEnter={onIntent}
      onFocus={onIntent}
      onTouchStart={onIntent}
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
  const open = useForwardedPane()
  const ui = useUiHandlers()
  return (
    <ForwardedCardTriggerButton
      ariaLabel={ariaLabel}
      disabled={disabled}
      onIntent={disabled ? undefined : ui.preloadMediaOverlays}
      onClick={() => {
        if (disabled) return
        open(target, ui.previewForwardedMessages)
      }}
    >
      {children}
    </ForwardedCardTriggerButton>
  )
}

export function ForwardedMessageCard({
  messageId,
  card,
  attachments,
  readOnly = false,
  selectMode = false,
  scopeServerId,
  onOpenSourceRef,
  onOpenForwarded,
  className,
}: {
  messageId?: string
  card: ForwardedMessageEmbed
  attachments?: readonly Attachment[]
  readOnly?: boolean
  selectMode?: boolean
  scopeServerId?: string | null
  onOpenSourceRef?: (ref: string) => void
  onOpenForwarded?: (target: ForwardedMessagesPreviewTarget) => void
  className?: string
}) {
  const open = useForwardedPane()
  const hasCommunityDb = useOptionalCommunityDbRegistry() !== null
  const isBundle = card.items.length > 1
  const hasOverflow = card.items.length > PREVIEW_ITEM_LIMIT
  const visibleItems = hasOverflow
    ? card.items.slice(0, PREVIEW_ITEM_LIMIT - 1)
    : card.items
  const hiddenCount = card.items.length - visibleItems.length
  const ariaLabel = isBundle
    ? m.community_messages_forward_view_many_aria({ count: String(card.items.length) })
    : m.community_messages_forward_view_one_aria()

  const previewTarget: ForwardedMessagesPreviewTarget = {
    ...(messageId ? { messageId } : {}),
    card,
    ...(attachments ? { attachments } : {}),
    ...(readOnly ? { readOnly } : {}),
    ...(scopeServerId !== undefined ? { scopeServerId } : {}),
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
          {community_messages_forwarded_more_count({ count: hiddenCount })}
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
            open(previewTarget, onOpenForwarded)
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
    </Card>
  )
}
