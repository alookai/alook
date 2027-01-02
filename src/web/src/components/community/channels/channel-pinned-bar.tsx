"use client"

import { common_action_jump } from "#paraglide/messages/common_action_jump"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { community_bots_tasks_close_tooltip } from "#paraglide/messages/community_bots_tasks_close_tooltip"
import { community_channels_pinned_count } from "#paraglide/messages/community_channels_pinned_count"
import { community_channels_pinned_empty } from "#paraglide/messages/community_channels_pinned_empty"
import { community_channels_pinned_menu_item } from "#paraglide/messages/community_channels_pinned_menu_item"
import {
  community_channels_pinned_message_fallback,
} from "#paraglide/messages/community_channels_pinned_message_fallback"
import { community_channels_pinned_load_error } from "#paraglide/messages/community_channels_pinned_load_error"
import { community_channels_pinned_refresh_error } from "#paraglide/messages/community_channels_pinned_refresh_error"
import { community_channels_pinned_retry_aria } from "#paraglide/messages/community_channels_pinned_retry_aria"
import { community_channels_unpin_message } from "#paraglide/messages/community_channels_unpin_message"
import { useMemo, useRef, useState } from "react"
import { PinOff } from "lucide-react"
import { messagePreviewText } from "@alook/shared/message-preview"
import { ChevronDown, Pin, X } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { EmptyState } from "@/components/community/empty-state"
import { MessageAuthorLine } from "@/components/community/messages/message-author-line"
import { MessageBody } from "@/components/community/messages/markdown/message-body"
import { MessageEmbedList } from "@/components/community/messages/message-embed-list"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Sheet, SheetBody, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import {
  hasOpenInboxChildOverlay,
  PORTALED_CHILD_OVERLAY_SELECTOR,
} from "@/hooks/community/use-inbox-outside-dismiss"
import { useBreakpoint } from "@/hooks/use-mobile"
import { resolveEventTargetElement, useOutsideDismiss } from "@/hooks/use-outside-dismiss"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { useCanonicalIdentitiesByUserId } from "@/lib/community-db/projections"
import { formatRelativeTime } from "@/lib/community/format-time"
import { selectEmbeddedPreviewIds } from "@/lib/community/media/embedded-preview-attachments"
import type { FileAttachment, ImagePreview, Msg } from "@/lib/community/models/message"
import type { CommunityProfile } from "@/lib/community/models/people"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { cn } from "@/lib/utils"

type PinnedFeedProps = {
  pinned: readonly Msg[]
  pinnedLoading?: boolean
  pinnedKnown?: boolean
  pinnedError?: boolean
  onRetryPinned?: () => unknown
  canManagePins?: boolean
  onJumpToMessage?: (seq: number) => void
  onUnpinMessage?: (messageId: string) => Promise<unknown> | void
  onOpenProfile?: OpenProfile
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
}

function trackPinned(action: "open" | "jump" | "unpin") {
  trackAnalyticsEvent({ kind: "interaction", name: `pinned_messages.${action}`, surface: "channel_pinned_bar" })
}

function pinnedPreview(message: Msg): string {
  return messagePreviewText(message) || community_channels_pinned_message_fallback()
}

function authorOf(message: Msg, profiles: ReadonlyMap<string, CommunityProfile>) {
  return readCommunityProfile(message.authorId ? profiles.get(message.authorId) : undefined, message.authorId ?? "")
}

function PinnedMessagesBody(
  props: PinnedFeedProps & {
    profilesByUserId: ReadonlyMap<string, CommunityProfile>
    pendingUnpinIds: ReadonlySet<string>
    mobile: boolean
  },
) {
  const { pinned, pinnedLoading, pinnedKnown = true, pinnedError, onRetryPinned } = props
  const { profilesByUserId, pendingUnpinIds, canManagePins, mobile, onJumpToMessage, onUnpinMessage } = props

  if (pinnedLoading && pinned.length === 0) {
    return (
      <div className="flex flex-col gap-5">
        <Skeleton className="h-20 w-full rounded-xl" />
        <Skeleton className="h-20 w-full rounded-xl" />
      </div>
    )
  }

  return (
    <>
      {pinnedError && (
        <div role="alert" className="mb-3 flex items-center gap-2 font-sans text-sm text-muted-foreground">
          <span>
            {pinnedKnown
              ? community_channels_pinned_refresh_error()
              : community_channels_pinned_load_error()}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={community_channels_pinned_retry_aria()}
            disabled={!onRetryPinned}
            onClick={() => void onRetryPinned?.()}
          >
            {common_action_retry()}
          </Button>
        </div>
      )}
      {pinnedKnown && pinned.length === 0 && (
        <EmptyState icon={Pin} label={community_channels_pinned_empty()} />
      )}
      {pinned.length > 0 && (
        <div className="flex flex-col gap-5">
          {pinned.map((message) => {
            const author = authorOf(message, profilesByUserId)
            const text = message.content?.trim() ?? ""
            const embeddedIds = selectEmbeddedPreviewIds(text, message.attachments)
            const visibleAttachments = (message.attachments ?? [])
              .map((attachment, index) => ({ attachment, index }))
              .filter(({ attachment }) => !attachment.id || !embeddedIds.has(attachment.id))
            const hasRich = Boolean(visibleAttachments.length || message.pages?.length || message.embeds?.length)
            return (
              <article
                key={message.id}
                data-slot="channel-pinned-card"
                className="min-w-0 rounded-xl border border-border/60 bg-sidebar px-3.5 py-3 dark:bg-muted"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <Avatar label={author.avatar} seed={message.authorId ?? message.id} size={28} />
                    <MessageAuthorLine
                      variant="compact"
                      authorName={author.name}
                      timestamp={message.createdAt ? formatRelativeTime(message.createdAt) : undefined}
                      timestampProps={message.createdAt ? { dateTime: message.createdAt } : undefined}
                    />
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {message.seq != null && onJumpToMessage && (
                      <Button
                        type="button" variant="ghost" size="sm"
                        onClick={() => onJumpToMessage(message.seq!)}
                        className={cn(
                          "font-sans text-xs text-muted-foreground hover:text-foreground",
                          mobile && "min-w-11 px-3",
                        )}
                      >
                        {common_action_jump()}
                      </Button>
                    )}
                    {canManagePins && onUnpinMessage && (
                      <IconButton
                        type="button" variant="ghost" size="icon-sm" tooltip={community_channels_unpin_message()}
                        disabled={pendingUnpinIds.has(message.id)}
                        onClick={() => onUnpinMessage(message.id)}
                        className={cn("text-muted-foreground hover:text-foreground", mobile ? "size-11" : "size-7")}
                      >
                        <PinOff aria-hidden="true" className="size-3.5" />
                      </IconButton>
                    )}
                  </div>
                </div>
                <div className="mt-2.5 flex min-w-0 flex-col gap-2">
                  {text ? (
                    <MessageBody
                      messageId={message.id} authorId={message.authorId}
                      attachments={message.attachments} text={text} onOpenProfile={props.onOpenProfile}
                    />
                  ) : !hasRich ? (
                    <p className="font-sans text-sm leading-relaxed text-muted-foreground">{pinnedPreview(message)}</p>
                  ) : null}
                  {hasRich && (
                    <MessageEmbedList
                      message={{ ...message, grouped: false }} visibleAttachments={visibleAttachments}
                      onPreviewImage={props.onPreviewImage} onPreviewAttachment={props.onPreviewAttachment}
                    />
                  )}
                </div>
              </article>
            )
          })}
        </div>
      )}
    </>
  )
}

export function ChannelPinnedBar(props: PinnedFeedProps & { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { pinned, open, onOpenChange, canManagePins = false, onJumpToMessage, onUnpinMessage, ...rest } = props
  const isMobile = useBreakpoint() === "mobile"
  const latest = pinned[0]
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const pendingUnpinRef = useRef<Set<string>>(new Set())
  const [pendingUnpinIds, setPendingUnpinIds] = useState<ReadonlySet<string>>(() => new Set())
  const [mobileSheetMounted, setMobileSheetMounted] = useState(false)
  if (isMobile && open && !mobileSheetMounted) setMobileSheetMounted(true)

  const authorIds = useMemo(() => {
    const scope = open ? pinned : pinned.slice(0, 1)
    return [...new Set(scope.map((m) => m.authorId).filter((id): id is string => Boolean(id)))]
  }, [open, pinned])
  const profilesByUserId = useCanonicalIdentitiesByUserId(authorIds, authorIds.length > 0)

  useOutsideDismiss(
    open && !isMobile,
    (reason) => {
      onOpenChange(false)
      if (reason === "escape") triggerRef.current?.focus()
    },
    (target) => {
      const el = resolveEventTargetElement(target)
      return !el
        || Boolean(dialogRef.current?.contains(el))
        || Boolean(triggerRef.current?.contains(el))
        || Boolean(el.closest(PORTALED_CHILD_OVERLAY_SELECTOR))
    },
    { escape: true, escapeExempt: () => hasOpenInboxChildOverlay(document) },
  )

  if (!latest && !open && !mobileSheetMounted) return null

  const latestAuthor = latest ? authorOf(latest, profilesByUserId) : null
  const releasePendingUnpin = (id: string) => {
    pendingUnpinRef.current.delete(id)
    setPendingUnpinIds(new Set(pendingUnpinRef.current))
  }
  const handleUnpin = canManagePins && onUnpinMessage
    ? (id: string) => {
        if (pendingUnpinRef.current.has(id)) return
        pendingUnpinRef.current.add(id)
        setPendingUnpinIds(new Set(pendingUnpinRef.current))
        trackPinned("unpin")
        let result: Promise<unknown> | void
        try {
          result = onUnpinMessage(id)
        } catch {
          releasePendingUnpin(id)
          return
        }
        void Promise.resolve(result).catch(() => undefined).finally(() => releasePendingUnpin(id))
      }
    : undefined

  const header = (
    <div className="flex shrink-0 items-center justify-between px-4 pt-3 pb-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <Pin aria-hidden="true" className="size-4 shrink-0 text-primary" />
        {isMobile ? (
          <SheetTitle className="truncate font-sans text-sm font-semibold text-foreground">
            {community_channels_pinned_menu_item()}
          </SheetTitle>
        ) : (
          <h2 className="truncate font-sans text-sm font-semibold text-foreground">
            {community_channels_pinned_menu_item()}
          </h2>
        )}
        {latest && (
          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs tabular-nums text-muted-foreground">
            {pinned.length}
          </span>
        )}
      </div>
      <IconButton
        type="button" variant="ghost" size="icon-sm" tooltip={community_bots_tasks_close_tooltip()}
        onClick={() => {
          onOpenChange(false)
          if (!isMobile) triggerRef.current?.focus()
        }}
        className="size-11 shrink-0 text-muted-foreground hover:text-foreground sm:size-7"
      >
        <X aria-hidden="true" className="size-4" />
      </IconButton>
    </div>
  )

  const body = (
    <PinnedMessagesBody
      {...rest}
      pinned={pinned}
      profilesByUserId={profilesByUserId}
      pendingUnpinIds={pendingUnpinIds}
      canManagePins={canManagePins}
      mobile={isMobile}
      onJumpToMessage={onJumpToMessage && ((seq) => {
        trackPinned("jump")
        onOpenChange(false)
        onJumpToMessage(seq)
      })}
      onUnpinMessage={handleUnpin}
    />
  )

  return (
    <>
      {latest && latestAuthor && (
        <button
          ref={triggerRef}
          type="button"
          data-slot="channel-pinned-bar"
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={() => {
            if (!open) trackPinned("open")
            onOpenChange(!open)
          }}
          className={cn(
            "absolute left-3 right-3 top-2.5 z-20 flex min-h-11 items-center gap-2 rounded-xl",
            "border border-border/80 bg-card px-3 py-2 text-left text-card-foreground shadow-(--e1)",
            "transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring",
            "focus-visible:outline-none sm:min-h-10 sm:py-1.5",
          )}
        >
          <Pin aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
          <Avatar label={latestAuthor.avatar} seed={latest.authorId ?? latest.id} size={20} />
          <p className="min-w-0 flex-1 truncate font-sans text-13 leading-snug">
            <span className="font-semibold text-foreground">{latestAuthor.name}: </span>
            <span className="text-muted-foreground">{pinnedPreview(latest)}</span>
          </p>
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-sidebar px-2 py-0.5",
              "font-sans text-xs font-medium tabular-nums text-foreground/80 ring-1 ring-border/60 dark:bg-muted",
            )}
          >
            <span>{community_channels_pinned_count({ count: pinned.length })}</span>
            <ChevronDown
              aria-hidden="true"
              className={cn(
                "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                open && "rotate-180 text-foreground",
              )}
            />
          </span>
        </button>
      )}
      {isMobile ? (mobileSheetMounted && (
        <Sheet
          open={open}
          onOpenChange={onOpenChange}
          onOpenChangeComplete={(nowOpen) => { if (!nowOpen) setMobileSheetMounted(false) }}
          modal
        >
          <SheetContent
            side="bottom"
            showCloseButton={false}
            data-channel-pinned-dialog=""
            style={{ maxHeight: "82dvh" }}
            className="rounded-t-xl border-t border-border bg-card text-card-foreground"
          >
            <div className="flex justify-center pt-2 pb-1">
              <span aria-hidden="true" className="h-1 w-9 rounded-full bg-border" />
            </div>
            {header}
            <SheetBody className="p-3.5">{body}</SheetBody>
          </SheetContent>
        </Sheet>
      )) : open ? (
        <div
          ref={dialogRef}
          role="dialog"
          aria-label={community_channels_pinned_menu_item()}
          data-slot="channel-pinned-dialog"
          data-channel-pinned-dialog=""
          style={{ maxHeight: "min(28rem, calc(100% - 4.5rem))" }}
          className={cn(
            "absolute left-3 right-3 z-30 flex flex-col overflow-hidden rounded-xl border border-border",
            "bg-card text-card-foreground shadow-(--e2)",
            latest ? "top-14" : "top-2.5",
          )}
        >
          {header}
          <ScrollArea className="min-h-0 flex-1">
            <div className="p-3.5">{body}</div>
          </ScrollArea>
        </div>
      ) : null}
    </>
  )
}
