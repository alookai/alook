"use client"

import dynamic from "next/dynamic"
import { useState } from "react"
import { Forward } from "lucide-react"
import { ChevronRight, File, ImageIcon } from "@/components/icons/lucide"
import type { ForwardedMessageEmbed, ForwardedMessageItem } from "@alook/shared"
import { Avatar } from "@/components/community/community-avatar"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { Card, CardFooter } from "@/components/ui/card"
import { useChannelRefTarget } from "@/hooks/community/use-channel-ref-target"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import {
  navigateToChannelRefTarget,
  parseChannelRefDestination,
} from "@/lib/community/messages/channel-ref"
import type { Attachment, FileAttachment, ImagePreview } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { useCommunityStore, useUiHandlers } from "@/stores/community"
import { useMessagePaneNavigation } from "./message-pane-navigation"

const ForwardedMessagesSheet = dynamic(
  () => import("./forwarded-messages-sheet").then((module) => module.ForwardedMessagesSheet),
  { loading: () => null },
)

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
  onNavigate,
}: {
  sourceRef: string
  label: string
  onNavigate?: () => void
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
        onNavigate?.()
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

export function ForwardedMessageCard({
  card,
  attachments,
  readOnly = false,
  selectMode = false,
  onOpenSourceRef,
  onOpenProfile,
  onPreviewImage,
  onPreviewAttachment,
  className,
}: {
  card: ForwardedMessageEmbed
  attachments?: readonly Attachment[]
  readOnly?: boolean
  selectMode?: boolean
  onOpenSourceRef?: (ref: string) => void
  onOpenProfile?: OpenProfile
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  className?: string
}) {
  const [sheetOpen, setSheetOpen] = useState(false)
  const [sheetMounted, setSheetMounted] = useState(false)
  const hasCommunityDb = useOptionalCommunityDbRegistry() !== null
  const isBundle = card.items.length > 1
  const visibleItems = card.items.slice(0, PREVIEW_ITEM_LIMIT)
  const hiddenCount = Math.max(0, card.items.length - PREVIEW_ITEM_LIMIT)
  const sourceLabel = sourceContextLabel(card)
  const canOpenViaCallback = Boolean(!readOnly && card.sourceRef && onOpenSourceRef)
  const canOpenViaRouter = Boolean(
    !readOnly
      && !onOpenSourceRef
      && hasCommunityDb
      && card.sourceRef
      && parseChannelRefDestination(card.sourceRef) !== null,
  )

  const openSheet = () => {
    if (selectMode) return
    setSheetMounted(true)
    setSheetOpen(true)
  }

  const renderSourceLink = (onNavigate?: () => void) => {
    if (canOpenViaCallback) {
      return (
        <button
          type="button"
          onClick={() => {
            onNavigate?.()
            onOpenSourceRef?.(card.sourceRef!)
          }}
          className="min-w-0 cursor-pointer truncate font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          {sourceLabel}
        </button>
      )
    }
    if (canOpenViaRouter && card.sourceRef) {
      return (
        <ConnectedForwardedSourceLink
          sourceRef={card.sourceRef}
          label={sourceLabel}
          onNavigate={onNavigate}
        />
      )
    }
    return <span className="min-w-0 truncate">{sourceLabel}</span>
  }

  return (
    <>
      <Card
        size="sm"
        data-testid={tid.forwardMessageCard}
        className={cn(
          "mt-1.5 w-full max-w-104 gap-0 py-0 data-[size=sm]:gap-0 data-[size=sm]:py-0",
          className,
        )}
      >
        <button
          type="button"
          data-testid={tid.forwardMessageCardTrigger}
          disabled={selectMode}
          aria-label={
            isBundle
              ? `View ${card.items.length} forwarded messages`
              : "View forwarded message"
          }
          onClick={openSheet}
          className={cn(
            "group/forward flex w-full min-w-0 items-center gap-2 px-3.5 py-2.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset",
            selectMode
              ? "cursor-default"
              : "cursor-pointer hover:bg-accent/40",
          )}
        >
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
          {!selectMode && (
            <ChevronRight
              className="size-4 shrink-0 text-muted-foreground/60 transition-transform duration-150 group-hover/forward:translate-x-0.5 group-hover/forward:text-foreground/80"
              aria-hidden
            />
          )}
        </button>

        <CardFooter className="flex items-center gap-x-1.5 rounded-none border-t border-border/50 bg-muted/30 px-3.5 py-1.5 text-xs text-muted-foreground group-data-[size=sm]/card:px-3.5 group-data-[size=sm]/card:py-1.5 dark:bg-muted/15">
          <Forward className="size-3 shrink-0 text-muted-foreground" aria-hidden />
          <span className="shrink-0 font-medium text-foreground/80">
            {isBundle ? `Forwarded · ${card.items.length} messages` : "Forwarded"}
          </span>
          <span aria-hidden className="shrink-0 opacity-50">·</span>
          <span className="flex min-w-0 flex-1 items-center">
            {renderSourceLink()}
          </span>
        </CardFooter>
      </Card>

      {sheetMounted && (
        <ForwardedMessagesSheet
          open={sheetOpen}
          onOpenChange={setSheetOpen}
          onOpenChangeComplete={(nextOpen) => {
            if (!nextOpen) setSheetMounted(false)
          }}
          card={card}
          sourceLabel={sourceLabel}
          sourceAction={renderSourceLink(() => setSheetOpen(false))}
          parentAttachments={attachments}
          readOnly={readOnly}
          onOpenProfile={onOpenProfile}
          onPreviewImage={onPreviewImage}
          onPreviewAttachment={onPreviewAttachment}
        />
      )}
    </>
  )
}
