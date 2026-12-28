"use client"

import { useCallback, useMemo, useRef } from "react"
import { PinOff } from "lucide-react"
import { messagePreviewText } from "@alook/shared"
import { ChevronDown, FileText, ImageIcon, Pin, X } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { EmptyState } from "@/components/community/empty-state"
import { MessageBody } from "@/components/community/messages/markdown/message-body"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { useEscapeDismiss } from "@/hooks/use-escape-dismiss"
import { useBreakpoint } from "@/hooks/use-mobile"
import {
  resolveEventTargetElement,
  useOutsideDismiss,
} from "@/hooks/use-outside-dismiss"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { useCanonicalIdentitiesByUserId } from "@/lib/community-db/projections"
import { formatRelativeTime } from "@/lib/community/format-time"
import type {
  Attachment,
  FileAttachment,
  ImagePreview,
  Msg,
} from "@/lib/community/models/message"
import type { CommunityProfile } from "@/lib/community/models/people"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { cn } from "@/lib/utils"

const CHILD_OVERLAY_SELECTOR = [
  "[data-slot='dropdown-menu-content']",
  "[data-slot='context-menu-content']",
  "[data-slot='dialog-content']",
  "[data-slot='dialog-overlay']",
  "[data-slot='alert-dialog-content']",
  "[data-slot='sheet-content']",
  "[data-slot='sheet-overlay']",
  "[data-slot='tooltip-content']",
  "[data-sonner-toast]",
].join(",")

const DESKTOP_POPOVER_STYLE = { maxHeight: "min(28rem, calc(100% - 4.5rem))" } as const
const MOBILE_SHEET_STYLE = { maxHeight: "82%" } as const

export type PinnedMessagesBodyProps = {
  pinned: readonly Msg[]
  pinnedLoading?: boolean
  pinnedKnown?: boolean
  pinnedError?: boolean
  onRetryPinned?: () => unknown
  profilesByUserId: ReadonlyMap<string, CommunityProfile>
  canManagePins?: boolean
  mobile?: boolean
  onJumpToMessage?: (seq: number) => void
  onUnpinMessage?: (messageId: string) => void
  onOpenProfile?: OpenProfile
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
}

export type ChannelPinnedBarProps = {
  pinned: readonly Msg[]
  pinnedLoading?: boolean
  pinnedKnown?: boolean
  pinnedError?: boolean
  onRetryPinned?: () => unknown
  open: boolean
  onOpenChange: (open: boolean) => void
  canManagePins?: boolean
  onJumpToMessage?: (seq: number) => void
  onUnpinMessage?: (messageId: string) => void
  onOpenProfile?: OpenProfile
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
}

function trackPinnedAction(action: "open" | "jump" | "unpin") {
  trackAnalyticsEvent({
    kind: "interaction",
    name: `pinned_messages.${action}`,
    surface: "channel_pinned_bar",
  })
}

function formatStripPreview(message: Msg): string {
  const textPreview = message.content?.trim()
    ? messagePreviewText({ content: message.content }).replace(/\s+/gu, " ").trim()
    : ""
  if (textPreview) return textPreview
  const attachments = message.attachments
  if (attachments && attachments.length > 0) {
    if (attachments.length === 1) {
      return attachments[0]!.name || (attachments[0]!.kind === "image" ? "Image" : "Attachment")
    }
    return `${attachments.length} attachments`
  }
  const pages = message.pages
  if (pages && pages.length > 0) {
    return pages.length === 1 ? (pages[0]!.title || "Page") : `${pages.length} pages`
  }
  const fallback = messagePreviewText(message).replace(/\s+/gu, " ").trim()
  return fallback || "Pinned message"
}

function PinnedAttachmentPill({
  attachment,
  onPreviewImage,
  onPreviewAttachment,
}: {
  attachment: Attachment
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
}) {
  const isImage = attachment.kind === "image"
  const sizeLabel = attachment.kind === "file" ? attachment.size : undefined
  const interactive = isImage ? Boolean(onPreviewImage) : Boolean(onPreviewAttachment)
  const content = (
    <>
      {isImage ? (
        <ImageIcon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
      ) : (
        <FileText aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
      )}
      <span className="min-w-0 flex-1 truncate font-medium text-foreground">
        {attachment.name || (isImage ? "Image" : "Attachment")}
      </span>
      {sizeLabel ? (
        <span className="shrink-0 font-sans tabular-nums text-muted-foreground">
          {sizeLabel}
        </span>
      ) : null}
    </>
  )
  const baseClass =
    "flex w-full min-w-0 items-center gap-2 rounded-lg border border-border/60"
    + " bg-background px-2.5 py-1.5 text-left font-sans text-xs"

  if (!interactive) {
    return <div className={baseClass}>{content}</div>
  }
  return (
    <button
      type="button"
      onClick={() => {
        if (attachment.kind === "image") {
          onPreviewImage?.({
            ...(attachment.id ? { attachmentId: attachment.id } : {}),
            originalUrl: attachment.url,
            thumbnailUrl: attachment.thumbnailUrl,
            name: attachment.name,
            width: attachment.width,
            height: attachment.height,
          })
        } else {
          onPreviewAttachment?.(attachment)
        }
      }}
      className={cn(
        baseClass,
        "transition-colors hover:bg-accent/50",
        "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
      )}
    >
      {content}
    </button>
  )
}

function PinnedMessageCard({
  message,
  author,
  canManagePins,
  mobile,
  onJumpToMessage,
  onUnpinMessage,
  onOpenProfile,
  onPreviewImage,
  onPreviewAttachment,
}: {
  message: Msg
  author: { name: string; avatar: string }
  canManagePins: boolean
  mobile: boolean
  onJumpToMessage?: (seq: number) => void
  onUnpinMessage?: (messageId: string) => void
  onOpenProfile?: OpenProfile
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
}) {
  const text = message.content?.trim() ?? ""
  const attachments = message.attachments ?? []
  const pages = message.pages ?? []
  const fallbackPreview = !text && attachments.length === 0 && pages.length === 0
    ? formatStripPreview(message)
    : ""

  return (
    <article
      data-slot="channel-pinned-card"
      className="min-w-0 rounded-xl border border-border/60 bg-sidebar px-3.5 py-3 dark:bg-muted"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0">
            <Avatar label={author.avatar} seed={message.authorId ?? message.id} size={28} />
          </span>
          <div className="flex min-w-0 items-baseline gap-1.5">
            <span
              title={author.name}
              className="truncate font-sans text-sm font-semibold leading-snug text-foreground"
            >
              {author.name}
            </span>
            {message.createdAt ? (
              <time
                dateTime={message.createdAt}
                className="shrink-0 whitespace-nowrap font-sans text-xs tabular-nums text-muted-foreground"
                suppressHydrationWarning
              >
                {formatRelativeTime(message.createdAt)}
              </time>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {message.seq != null && onJumpToMessage ? (
            <button
              type="button"
              onClick={() => onJumpToMessage(message.seq!)}
              className={cn(
                "inline-flex items-center justify-center rounded-md font-sans text-xs font-medium",
                "text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
                "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                mobile ? "min-h-11 min-w-11 px-3" : "h-7 px-2",
              )}
            >
              Jump
            </button>
          ) : null}
          {canManagePins && onUnpinMessage ? (
            <IconButton
              type="button"
              variant="ghost"
              size="icon-sm"
              tooltip="Unpin message"
              onClick={() => onUnpinMessage(message.id)}
              className={cn(
                "text-muted-foreground hover:text-foreground",
                mobile ? "size-11" : "size-7",
              )}
            >
              <PinOff aria-hidden="true" className="size-3.5" />
            </IconButton>
          ) : null}
        </div>
      </div>

      <div className="mt-2.5 min-w-0">
        {text ? (
          <div className="min-w-0 text-sm">
            <MessageBody
              messageId={message.id}
              authorId={message.authorId}
              attachments={message.attachments}
              text={text}
              onOpenProfile={onOpenProfile}
            />
          </div>
        ) : fallbackPreview ? (
          <p className="font-sans text-sm leading-relaxed text-muted-foreground">
            {fallbackPreview}
          </p>
        ) : null}

        {attachments.length > 0 ? (
          <div className="mt-2 flex flex-col gap-1.5">
            {attachments.map((attachment, index) => (
              <PinnedAttachmentPill
                key={attachment.id ?? `${message.id}:att:${index}`}
                attachment={attachment}
                onPreviewImage={onPreviewImage}
                onPreviewAttachment={onPreviewAttachment}
              />
            ))}
          </div>
        ) : null}

        {pages.length > 0 ? (
          <div className="mt-2 flex flex-col gap-1.5">
            {pages.map((page) => (
              <div
                key={page.id}
                className={cn(
                  "flex min-w-0 items-center gap-2 rounded-lg border border-border/60",
                  "bg-background px-2.5 py-1.5 font-sans text-xs",
                )}
              >
                <FileText aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                  {page.title || "Page"}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </article>
  )
}

export function PinnedMessagesSkeleton() {
  return (
    <div className="flex flex-col gap-4.5">
      {Array.from({ length: 2 }).map((_, index) => (
        <div
          key={index}
          className="rounded-xl border border-border/60 bg-sidebar px-3.5 py-3 dark:bg-muted"
        >
          <div className="flex items-center gap-2">
            <Skeleton className="size-7 shrink-0 rounded-full" />
            <Skeleton className="h-3.5 w-24 rounded" />
            <Skeleton className="h-3 w-12 rounded" />
          </div>
          <div className="mt-2.5 flex flex-col gap-1.5">
            <Skeleton className="h-3.5 w-full rounded" />
            <Skeleton className="h-3.5 w-4/5 rounded" />
          </div>
        </div>
      ))}
    </div>
  )
}

export function PinnedMessagesBody({
  pinned,
  pinnedLoading = false,
  pinnedKnown = true,
  pinnedError = false,
  onRetryPinned,
  profilesByUserId,
  canManagePins = false,
  mobile = false,
  onJumpToMessage,
  onUnpinMessage,
  onOpenProfile,
  onPreviewImage,
  onPreviewAttachment,
}: PinnedMessagesBodyProps) {
  if (pinnedLoading && pinned.length === 0) {
    return <PinnedMessagesSkeleton />
  }

  return (
    <>
      {pinnedError ? (
        <div role="alert" className="mb-3 flex items-center gap-2 font-sans text-sm text-muted-foreground">
          <span>Could not {pinnedKnown ? "refresh" : "load"} pinned messages.</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Retry pinned messages"
            disabled={!onRetryPinned}
            onClick={() => { void onRetryPinned?.() }}
          >
            Retry
          </Button>
        </div>
      ) : null}

      {pinnedKnown && pinned.length === 0 ? (
        <EmptyState icon={Pin} label="No pinned messages yet" />
      ) : null}

      {pinned.length > 0 ? (
        <div className="flex flex-col gap-4.5">
          {pinned.map((message) => {
            const author = readCommunityProfile(
              message.authorId ? profilesByUserId.get(message.authorId) : undefined,
              message.authorId ?? "",
            )
            return (
              <PinnedMessageCard
                key={message.id}
                message={message}
                author={author}
                canManagePins={canManagePins}
                mobile={mobile}
                onJumpToMessage={onJumpToMessage}
                onUnpinMessage={onUnpinMessage}
                onOpenProfile={onOpenProfile}
                onPreviewImage={onPreviewImage}
                onPreviewAttachment={onPreviewAttachment}
              />
            )
          })}
        </div>
      ) : null}
    </>
  )
}

export function ChannelPinnedBar({
  pinned,
  pinnedLoading = false,
  pinnedKnown = true,
  pinnedError = false,
  onRetryPinned,
  open,
  onOpenChange,
  canManagePins = false,
  onJumpToMessage,
  onUnpinMessage,
  onOpenProfile,
  onPreviewImage,
  onPreviewAttachment,
}: ChannelPinnedBarProps) {
  const breakpoint = useBreakpoint()
  const isMobile = breakpoint === "mobile"
  const hasPins = pinned.length > 0
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)

  const authorIds = useMemo(() => {
    if (!hasPins && !open) return []
    const ids = new Set<string>()
    if (open) {
      for (const message of pinned) {
        if (message.authorId) ids.add(message.authorId)
      }
    } else if (pinned[0]?.authorId) {
      ids.add(pinned[0].authorId)
    }
    return [...ids]
  }, [hasPins, open, pinned])

  const profilesByUserId = useCanonicalIdentitiesByUserId(authorIds, authorIds.length > 0)

  const handleClose = useCallback(() => {
    onOpenChange(false)
  }, [onOpenChange])

  const isExemptOutside = useCallback((target: EventTarget | null) => {
    const element = resolveEventTargetElement(target)
    if (!element) return true
    if (dialogRef.current?.contains(element)) return true
    if (triggerRef.current?.contains(element)) return true
    if (element.closest(CHILD_OVERLAY_SELECTOR)) return true
    return false
  }, [])

  useOutsideDismiss(open, handleClose, isExemptOutside)
  useEscapeDismiss(open, handleClose)

  const handleToggle = useCallback(() => {
    const nextOpen = !open
    if (nextOpen) trackPinnedAction("open")
    onOpenChange(nextOpen)
  }, [onOpenChange, open])

  const handleJump = useCallback((seq: number) => {
    trackPinnedAction("jump")
    onOpenChange(false)
    onJumpToMessage?.(seq)
  }, [onJumpToMessage, onOpenChange])

  const handleUnpin = useCallback((messageId: string) => {
    trackPinnedAction("unpin")
    onUnpinMessage?.(messageId)
  }, [onUnpinMessage])

  if (!hasPins && !open) return null

  const latest = pinned[0]
  const latestAuthor = latest
    ? readCommunityProfile(
        latest.authorId ? profilesByUserId.get(latest.authorId) : undefined,
        latest.authorId ?? "",
      )
    : null

  const dialogHeader = (
    <div className="flex shrink-0 items-center justify-between border-b border-border/65 px-4 py-2.5">
      <div className="flex min-w-0 items-center gap-2">
        <Pin aria-hidden="true" className="size-4 shrink-0 text-primary" />
        <h2 className="truncate font-sans text-sm font-semibold text-foreground">
          Pinned Messages
        </h2>
        {hasPins ? (
          <span
            className={cn(
              "shrink-0 rounded-full bg-muted px-2 py-0.5 font-sans text-xs font-medium",
              "tabular-nums text-muted-foreground",
            )}
          >
            {pinned.length}
          </span>
        ) : null}
      </div>
      <IconButton
        type="button"
        variant="ghost"
        size="icon-sm"
        tooltip="Close"
        onClick={handleClose}
        className="size-11 shrink-0 text-muted-foreground hover:text-foreground sm:size-7"
      >
        <X aria-hidden="true" className="size-4" />
      </IconButton>
    </div>
  )

  const body = (
    <ScrollArea className="min-h-0 flex-1">
      <div className="p-3.5 pb-5 sm:pb-3.5">
        <PinnedMessagesBody
          pinned={pinned}
          pinnedLoading={pinnedLoading}
          pinnedKnown={pinnedKnown}
          pinnedError={pinnedError}
          onRetryPinned={onRetryPinned}
          profilesByUserId={profilesByUserId}
          canManagePins={canManagePins}
          mobile={isMobile}
          onJumpToMessage={onJumpToMessage ? handleJump : undefined}
          onUnpinMessage={canManagePins && onUnpinMessage ? handleUnpin : undefined}
          onOpenProfile={onOpenProfile}
          onPreviewImage={onPreviewImage}
          onPreviewAttachment={onPreviewAttachment}
        />
      </div>
    </ScrollArea>
  )

  return (
    <>
      {hasPins && latest && latestAuthor ? (
        <button
          ref={triggerRef}
          type="button"
          data-slot="channel-pinned-bar"
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={handleToggle}
          className={cn(
            "absolute inset-x-3 top-2.5 z-20 flex min-h-11 items-center gap-2 rounded-xl",
            "border border-border/80 bg-card px-3 py-2 text-left text-card-foreground",
            "shadow-(--e1) transition-colors hover:bg-sidebar dark:hover:bg-muted",
            "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            "sm:min-h-10 sm:py-1.5",
          )}
        >
          <Pin aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
          <span className="shrink-0">
            <Avatar label={latestAuthor.avatar} seed={latest.authorId ?? latest.id} size={20} />
          </span>
          <p className="min-w-0 flex-1 truncate font-sans text-13 leading-snug">
            <span className="font-semibold text-foreground">{latestAuthor.name}: </span>
            <span className="text-muted-foreground">{formatStripPreview(latest)}</span>
          </p>
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded-full bg-sidebar px-2 py-0.5",
              "font-sans text-xs font-medium tabular-nums text-muted-foreground ring-1 ring-border/60",
              "dark:bg-muted dark:text-foreground/80",
            )}
          >
            <span>{pinned.length} pinned</span>
            <ChevronDown
              aria-hidden="true"
              className={cn(
                "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                open && "rotate-180 text-foreground",
              )}
            />
          </span>
        </button>
      ) : null}

      {open ? (
        isMobile ? (
          <div
            data-slot="channel-pinned-sheet-backdrop"
            className="absolute inset-0 z-30 flex flex-col justify-end bg-black/35 dark:bg-black/60"
          >
            <div
              ref={dialogRef}
              role="dialog"
              aria-label="Pinned Messages"
              data-slot="channel-pinned-dialog"
              style={MOBILE_SHEET_STYLE}
              className={cn(
                "flex w-full min-w-0 flex-col overflow-hidden rounded-t-2xl border-t border-border",
                "bg-card text-card-foreground shadow-(--e2)",
              )}
            >
              <div className="flex justify-center pt-2 pb-1">
                <span aria-hidden="true" className="h-1 w-9 rounded-full bg-border" />
              </div>
              {dialogHeader}
              {body}
            </div>
          </div>
        ) : (
          <div
            ref={dialogRef}
            role="dialog"
            aria-label="Pinned Messages"
            data-slot="channel-pinned-dialog"
            style={DESKTOP_POPOVER_STYLE}
            className={cn(
              "absolute inset-x-3 z-30 flex flex-col overflow-hidden rounded-xl",
              "border border-border bg-card text-card-foreground shadow-(--e2)",
              hasPins ? "top-14" : "top-2.5",
            )}
          >
            {dialogHeader}
            {body}
          </div>
        )
      ) : null}
    </>
  )
}
