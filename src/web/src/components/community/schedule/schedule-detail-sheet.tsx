"use client"

import { common_action_retry } from "#paraglide/messages/common_action_retry"
import {
  community_bots_local_trigger_opening_chat,
} from "#paraglide/messages/community_bots_local_trigger_opening_chat"
import { community_schedule_ask_bot_pick_chat } from "#paraglide/messages/community_schedule_ask_bot_pick_chat"
import { community_schedule_ask_bot_update } from "#paraglide/messages/community_schedule_ask_bot_update"
import { community_schedule_default_title } from "#paraglide/messages/community_schedule_default_title"
import {
  community_schedule_detail_degraded_prompt,
} from "#paraglide/messages/community_schedule_detail_degraded_prompt"
import { community_schedule_detail_empty_message } from "#paraglide/messages/community_schedule_detail_empty_message"
import { community_schedule_detail_load_error } from "#paraglide/messages/community_schedule_detail_load_error"
import {
  community_schedule_detail_loading_message_aria,
} from "#paraglide/messages/community_schedule_detail_loading_message_aria"
import { community_schedule_detail_next_run } from "#paraglide/messages/community_schedule_detail_next_run"
import { community_schedule_detail_repeats } from "#paraglide/messages/community_schedule_detail_repeats"
import {
  community_schedule_detail_replies_here_hint,
} from "#paraglide/messages/community_schedule_detail_replies_here_hint"
import { community_schedule_detail_result_label } from "#paraglide/messages/community_schedule_detail_result_label"
import { community_schedule_detail_scheduled_by } from "#paraglide/messages/community_schedule_detail_scheduled_by"
import {
  community_schedule_detail_update_prompt,
} from "#paraglide/messages/community_schedule_detail_update_prompt"
import {
  community_schedule_detail_where_it_replies,
} from "#paraglide/messages/community_schedule_detail_where_it_replies"
import {
  community_schedule_source_cannot_post_body,
} from "#paraglide/messages/community_schedule_source_cannot_post_body"
import {
  community_schedule_source_cannot_post_heading,
} from "#paraglide/messages/community_schedule_source_cannot_post_heading"
import { community_schedule_source_deleted_badge } from "#paraglide/messages/community_schedule_source_deleted_badge"
import { community_messages_original_deleted } from "#paraglide/messages/community_messages_original_deleted"
import { community_schedule_source_lost_badge } from "#paraglide/messages/community_schedule_source_lost_badge"
import { community_schedule_source_lost_body } from "#paraglide/messages/community_schedule_source_lost_body"
import { community_schedule_source_private_body } from "#paraglide/messages/community_schedule_source_private_body"
import { getLocale } from "#paraglide/runtime"
import { useState } from "react"
import { assertNever } from "@alook/shared"
import { Check, TriangleAlertIcon } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { AttachmentCard } from "@/components/community/messages/media/attachment-card"
import { MentionPill } from "@/components/community/messages/markdown/inline-marks"
import { MessageAuthorLine } from "@/components/community/messages/message-author-line"
import { MessageBody } from "@/components/community/messages/markdown/message-body"
import { MessageImageAttachment } from "@/components/community/messages/media/message-image-attachment"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import {
  isScheduleSourceDegraded,
  resolveScheduleSourceKind,
} from "@/lib/community/bots/schedule"
import { formatMessageTime } from "@/lib/community/format-time"
import { selectEmbeddedPreviewIds } from "@/lib/community/media/embedded-preview-attachments"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { formatOccurrenceTime, resolveOccurrenceAck } from "./schedule-date"
import {
  SchedulePrivateChatPill,
  ScheduleRecurrenceBadge,
  ScheduleRunStatusBadge,
  ScheduleSourceRefPill,
  ScheduleSourceStatusBadge,
} from "./schedule-status"
import type {
  ScheduleBoundMessage,
  ScheduleBoundMessageState,
  ScheduleOccurrenceItem,
  ScheduleSourceKind,
  ScheduleSourceMessageView,
} from "./schedule-types"
import styles from "./schedule.module.css"

const detailDtfCache = new Map<string, Intl.DateTimeFormat>()

function getDetailDtf(kind: "full" | "date", options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const locale = getLocale()
  const key = `${locale}:${kind}`
  let fmt = detailDtfCache.get(key)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, options)
    detailDtfCache.set(key, fmt)
  }
  return fmt
}

function formatFullDateTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return getDetailDtf("full", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date)
}

function formatDateOnly(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return getDetailDtf("date", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(date)
}

function BoundMessageSkeleton() {
  return (
    <div
      role="status"
      aria-label={community_schedule_detail_loading_message_aria()}
      data-schedule-bound-message="loading"
      className="flex items-start gap-2.5"
    >
      <Skeleton aria-hidden className="size-10 shrink-0 rounded-full" />
      <div className="flex min-w-0 flex-1 flex-col gap-2 pt-0.5">
        <div className="flex items-center gap-2">
          <Skeleton aria-hidden className="h-4 w-24 rounded-md" />
          <Skeleton aria-hidden className="h-3 w-14 rounded-md" />
        </div>
        <Skeleton aria-hidden className="h-4 w-full max-w-88 rounded-md" />
        <Skeleton aria-hidden className="h-4 w-3/4 max-w-64 rounded-md" />
      </div>
    </div>
  )
}

function BoundMessageRendered({ message }: { message: ScheduleBoundMessage }) {
  const visibleContent = message.content ?? ""
  const embeddedPreviewIds = selectEmbeddedPreviewIds(visibleContent, message.attachments)
  const visibleAttachments = (message.attachments ?? []).filter(
    (attachment) => !(attachment.id && embeddedPreviewIds.has(attachment.id)),
  )

  return (
    <div
      data-schedule-bound-message="ready"
      className={cn(styles.contentFadeIn, "flex items-start gap-2.5")}
    >
      <Avatar
        label={message.authorAvatar}
        seed={message.authorId}
        size={40}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <MessageAuthorLine
          authorName={message.authorName}
          timestamp={message.createdAt ? formatMessageTime(message.createdAt) : undefined}
          timestampProps={message.createdAt ? { dateTime: message.createdAt } : undefined}
        />

        {visibleContent ? (
          <MessageBody
            key={message.id}
            authorId={message.authorId}
            text={visibleContent}
            attachments={message.attachments}
          />
        ) : null}

        {visibleAttachments.length > 0 ? (
          <div className="flex flex-col gap-2 pt-0.5">
            {visibleAttachments.map((attachment, index) => {
              if (attachment.kind === "image") {
                return (
                  <MessageImageAttachment
                    key={`${message.id}:${index}`}
                    testId={`community-schedule-bound-image-${index}`}
                    attachment={attachment}
                  />
                )
              }
              return <AttachmentCard key={`${message.id}:${index}`} attachment={attachment} />
            })}
          </div>
        ) : null}

        {!visibleContent && visibleAttachments.length === 0 ? (
          <p className="text-sm italic text-muted-foreground">{community_schedule_detail_empty_message()}</p>
        ) : null}
      </div>
    </div>
  )
}

function sourceWarningCopy(
  kind: "lost_access" | "cannot_post" | "message_deleted",
  botName: string,
): { heading: string; body: string } {
  switch (kind) {
    case "lost_access":
      return {
        heading: community_schedule_source_lost_badge(),
        body: community_schedule_source_lost_body({ botName }),
      }
    case "cannot_post":
      return {
        heading: community_schedule_source_cannot_post_heading(),
        body: community_schedule_source_cannot_post_body({ botName }),
      }
    case "message_deleted":
      return {
        heading: community_schedule_source_deleted_badge(),
        body: community_messages_original_deleted(),
      }
    default:
      return assertNever(kind, "DegradedScheduleSourceKind")
  }
}

function BoundMessageSection({
  source,
  botName,
  boundMessage,
  onOpenSource,
}: {
  source: ScheduleSourceMessageView
  botName: string
  boundMessage?: ScheduleBoundMessageState
  onOpenSource?: (source: ScheduleSourceMessageView) => void
}) {
  const rawKind = resolveScheduleSourceKind(source)
  const effectiveKind: ScheduleSourceKind =
    rawKind === "accessible" && boundMessage?.status === "unavailable"
      ? "lost_access"
      : rawKind
  const showLinkPill =
    source.accessible
    && effectiveKind !== "message_deleted"
    && boundMessage?.status !== "unavailable"
  const warningCopy =
    effectiveKind === "lost_access"
    || effectiveKind === "cannot_post"
    || effectiveKind === "message_deleted"
      ? sourceWarningCopy(effectiveKind, botName)
      : null

  return (
    <section className="flex flex-col gap-3 px-4 py-4 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">
          {community_schedule_detail_where_it_replies()}
        </h3>
        {showLinkPill ? (
          <div className="text-xs">
            <ScheduleSourceRefPill
              source={source}
              onOpenSource={onOpenSource}
              testId={tid.scheduleSourceLink}
            />
          </div>
        ) : effectiveKind === "private_active" ? (
          <SchedulePrivateChatPill />
        ) : null}
      </div>

      {effectiveKind === "private_active" ? (
        <p role="status" className="text-xs leading-relaxed text-muted-foreground">
          <span>{community_schedule_source_private_body({ botName })}</span>
        </p>
      ) : warningCopy ? (
        <div role="status" className="flex min-w-0 flex-col gap-1 text-sm">
          <span className="font-medium text-foreground">
            <TriangleAlertIcon
              className="mr-1.5 inline-block size-4 align-[-0.2em] text-warning"
              aria-hidden
            />
            <span>{warningCopy.heading}</span>
          </span>
          <span className="text-xs leading-relaxed text-muted-foreground">
            <span>{warningCopy.body}</span>
          </span>
        </div>
      ) : boundMessage?.status === "loading" ? (
        <BoundMessageSkeleton />
      ) : boundMessage?.status === "ready" && boundMessage.message ? (
        <BoundMessageRendered message={boundMessage.message} />
      ) : (
        <div className="flex flex-col gap-2">
          {source.excerpt ? (
            <p className="max-w-[65ch] text-base leading-relaxed whitespace-pre-wrap text-foreground">
              {source.excerpt}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              {community_schedule_detail_replies_here_hint()}
            </p>
          )}
          {boundMessage?.status === "error" ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>{community_schedule_detail_load_error()}</span>
              {boundMessage.onRetry ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-11 px-2 text-xs sm:h-7"
                  onClick={boundMessage.onRetry}
                >
                  {common_action_retry()}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </section>
  )
}

export function ScheduleDetailSheet({
  occurrence,
  open,
  onOpenChange,
  boundMessage,
  onOpenSource,
  onAskBot,
  askingBot = false,
}: {
  occurrence: ScheduleOccurrenceItem | null
  open: boolean
  onOpenChange: (open: boolean) => void
  boundMessage?: ScheduleBoundMessageState
  onOpenSource?: (source: ScheduleSourceMessageView) => void
  onAskBot?: (botId: string, prompt?: string) => void
  askingBot?: boolean
}) {
  const [retained, setRetained] = useState<ScheduleOccurrenceItem | null>(null)
  if (open && occurrence && retained !== occurrence) setRetained(occurrence)
  const displayed = (open ? occurrence : null) ?? retained
  const event = displayed?.event ?? null
  const runStatus = displayed?.runStatus ?? event?.lastExecution?.status ?? null
  const occurrenceAck = displayed ? resolveOccurrenceAck(displayed) : null
  const scheduleSummary = event && displayed
    ? `${formatDateOnly(displayed.startAt)} · ${formatOccurrenceTime(displayed)}${event.timeZone ? ` · ${event.timeZone}` : ""}`
    : undefined
  const canAskBot = Boolean(event && event.creator.kind === "bot" && onAskBot)
  const sourceDegraded = Boolean(event && isScheduleSourceDegraded(event.sourceMessage))
  const showRunBadge = !(sourceDegraded && runStatus === "blocked_access")
  const creatorMentionLabel = event
    ? event.creator.handle
      ? (event.creator.handle.startsWith("@") ? event.creator.handle : `@${event.creator.handle}`)
      : `@${event.creator.name}`
    : ""

  return (
    <CommunitySheet
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) setRetained(null)
      }}
      desktopWidth={500}
      contentTestId={tid.scheduleDetailSheet}
      title={event?.title ?? community_schedule_default_title()}
      description={
        scheduleSummary ? (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {scheduleSummary}
          </span>
        ) : undefined
      }
      bodyClassName="px-0 py-0"
      footer={canAskBot && event ? (
        <Button
          type="button"
          variant="outline"
          size="lg"
          className="w-full sm:w-auto"
          disabled={askingBot}
          aria-busy={askingBot}
          onClick={() => {
            const prompt = sourceDegraded
              ? community_schedule_detail_degraded_prompt({ title: event.title })
              : community_schedule_detail_update_prompt({ title: event.title })
            onAskBot?.(event.creator.id, prompt)
          }}
        >
          {askingBot
            ? community_bots_local_trigger_opening_chat()
            : sourceDegraded
              ? community_schedule_ask_bot_pick_chat({ name: event.creator.name })
              : community_schedule_ask_bot_update({ name: event.creator.name })}
        </Button>
      ) : undefined}
    >
      {event && displayed ? (
        <div className="flex flex-col gap-7 py-2">
          <section className="flex flex-col gap-4 px-4 py-2 sm:px-6">
            <div className="flex flex-wrap items-center gap-1.5">
              <ScheduleRecurrenceBadge recurrence={event.recurrence} />
              <ScheduleSourceStatusBadge source={event.sourceMessage} />
              {showRunBadge ? <ScheduleRunStatusBadge status={runStatus} /> : null}
            </div>

            {event.description ? (
              <p className="max-w-[65ch] text-sm leading-relaxed whitespace-pre-wrap text-foreground/90">
                {event.description}
              </p>
            ) : null}

            {occurrenceAck?.ackResult ? (
              <div
                data-schedule-ack-result="sheet"
                className="flex flex-col gap-1.5 rounded-r-lg border-l-2 border-approval-pass/60 bg-muted/35 px-3.5 py-2.5 dark:bg-white/5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <Check className="size-3.5 shrink-0 text-approval-pass" aria-hidden />
                    <span>{community_schedule_detail_result_label()}</span>
                  </span>
                  {occurrenceAck.ackedAt ? (
                    <span className="font-mono text-xs tabular-nums text-muted-foreground">
                      {formatFullDateTime(occurrenceAck.ackedAt)}
                    </span>
                  ) : null}
                </div>
                <p className="max-w-[65ch] text-sm leading-relaxed whitespace-pre-wrap wrap-break-word text-foreground/90">
                  {occurrenceAck.ackResult}
                </p>
              </div>
            ) : null}

            <dl className="grid grid-cols-[6.25rem_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2.5 text-sm">
              <dt className="text-xs font-medium text-muted-foreground">
                {community_schedule_detail_scheduled_by()}
              </dt>
              <dd className="min-w-0">
                <MentionPill label={creatorMentionLabel}>
                  @{event.creator.name}
                </MentionPill>
              </dd>

              {event.recurrence.recurring ? (
                <>
                  <dt className="text-xs font-medium text-muted-foreground">
                    {community_schedule_detail_repeats()}
                  </dt>
                  <dd className="min-w-0 text-sm font-medium text-foreground">
                    {event.recurrence.ruleText || event.recurrence.label}
                  </dd>
                </>
              ) : null}

              {event.recurrence.recurring && event.recurrence.nextRunAt ? (
                <>
                  <dt className="text-xs font-medium text-muted-foreground">
                    {community_schedule_detail_next_run()}
                  </dt>
                  <dd className="min-w-0 text-sm tabular-nums text-foreground">
                    {formatFullDateTime(event.recurrence.nextRunAt)}
                  </dd>
                </>
              ) : null}
            </dl>
          </section>

          <BoundMessageSection
            source={event.sourceMessage}
            botName={event.creator.name}
            boundMessage={boundMessage}
            onOpenSource={onOpenSource}
          />
        </div>
      ) : null}
    </CommunitySheet>
  )
}
