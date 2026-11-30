"use client"

import { Check, TriangleAlertIcon } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/avatar"
import { AttachmentCard } from "@/components/community/messages/attachment-card"
import { MessageAuthorLine } from "@/components/community/messages/message-author-line"
import { MessageBody } from "@/components/community/messages/message-body"
import { MessageImageAttachment } from "@/components/community/messages/message-image-attachment"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { formatMessageTime } from "@/lib/community/format-time"
import { selectHtmlPreviews } from "@/lib/community/html-preview-markdown"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { ScheduleActorAvatar } from "./schedule-actor"
import { formatOccurrenceTime, resolveOccurrenceAck } from "./schedule-date"
import {
  ScheduleBotDot,
  ScheduleRecurrenceBadge,
  ScheduleRunStatusBadge,
  ScheduleSourceRefPill,
  ScheduleSourceStatusBadge,
  ScheduleStatusDot,
} from "./schedule-status"
import type {
  ScheduleBoundMessage,
  ScheduleBoundMessageState,
  ScheduleOccurrenceItem,
  ScheduleSourceMessage,
} from "./schedule-types"
import styles from "./schedule.module.css"

function formatFullDateTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat(undefined, {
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
  return new Intl.DateTimeFormat(undefined, {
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
      aria-label="Loading bound message"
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
  const htmlPreviews = selectHtmlPreviews(visibleContent, message.attachments)
  const visibleAttachments = (message.attachments ?? []).filter(
    (attachment) => !(attachment.id && htmlPreviews.has(attachment.id)),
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
          <p className="text-sm italic text-muted-foreground">Empty message</p>
        ) : null}
      </div>
    </div>
  )
}

function BoundMessageSection({
  source,
  boundMessage,
}: {
  source: ScheduleSourceMessage
  boundMessage?: ScheduleBoundMessageState
}) {
  const unavailable = !source.accessible || boundMessage?.status === "unavailable"

  return (
    <section className="flex flex-col gap-3 px-4 py-4 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">
          Where it replies
        </h3>
        {!unavailable ? (
          <div className="text-xs">
            <ScheduleSourceRefPill
              source={source}
              testId={tid.scheduleSourceLink}
            />
          </div>
        ) : null}
      </div>

      {unavailable ? (
        <div role="status" className="flex items-start gap-2.5 text-sm">
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
          <div className="flex min-w-0 flex-col gap-1">
            <span className="font-medium text-foreground">
              Original message is unavailable
            </span>
            <span className="text-xs leading-relaxed text-muted-foreground">
              {source.unavailableReason
                ?? "Access to the bound conversation was lost or the message was removed. Content is hidden and automatic replies cannot be posted."}
            </span>
          </div>
        </div>
      ) : boundMessage?.status === "loading" ? (
        <BoundMessageSkeleton />
      ) : boundMessage?.status === "ready" && boundMessage.message ? (
        <BoundMessageRendered message={boundMessage.message} />
      ) : (
        <div className="flex flex-col gap-2">
          {source.excerpt ? (
            <p className="max-w-[65ch] text-[15px] leading-snug whitespace-pre-wrap text-foreground">
              {source.excerpt}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              Scheduled tasks reply to this message.
            </p>
          )}
          {boundMessage?.status === "error" ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>Couldn’t load the full message.</span>
              {boundMessage.onRetry ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-11 px-2 text-xs sm:h-7"
                  onClick={boundMessage.onRetry}
                >
                  Retry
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
  onAskBot,
  askingBot = false,
}: {
  occurrence: ScheduleOccurrenceItem | null
  open: boolean
  onOpenChange: (open: boolean) => void
  boundMessage?: ScheduleBoundMessageState
  onAskBot?: (botId: string, prompt?: string) => void
  askingBot?: boolean
}) {
  const event = occurrence?.event ?? null
  const runStatus = occurrence?.runStatus ?? event?.lastExecution?.status ?? null
  const occurrenceAck = occurrence ? resolveOccurrenceAck(occurrence) : null
  const showLastRunAckInline = Boolean(
    event?.lastExecution?.ackResult
    && !(occurrenceAck?.isFromThisOccurrence && occurrenceAck.ackResult),
  )
  const scheduleSummary = event && occurrence
    ? `${formatDateOnly(occurrence.startAt)} · ${formatOccurrenceTime(occurrence)}${event.timeZone ? ` · ${event.timeZone}` : ""}`
    : undefined
  const canAskBot = Boolean(event && event.creator.kind === "bot" && onAskBot)
  const sourceUnavailable = Boolean(event && !event.sourceMessage.accessible)

  return (
    <CommunitySheet
      open={open}
      onOpenChange={onOpenChange}
      desktopWidth={500}
      contentTestId={tid.scheduleDetailSheet}
      title={event?.title ?? "Scheduled task"}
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
          className="h-11 w-full sm:h-9 sm:w-auto"
          disabled={askingBot}
          aria-busy={askingBot}
          onClick={() => {
            const prompt = sourceUnavailable
              ? `The linked chat for your scheduled task "${event.title}" is unavailable. Please update it to reply in an active conversation, or cancel it if no longer needed.`
              : `Help me update or cancel your scheduled task "${event.title}". First ask me what I want to change (time, schedule, destination, or cancel).`
            onAskBot?.(event.creator.id, prompt)
          }}
        >
          {askingBot
            ? "Opening chat…"
            : sourceUnavailable
              ? `Ask ${event.creator.name} to re-link chat`
              : `Ask ${event.creator.name} to update or cancel`}
        </Button>
      ) : undefined}
    >
      {event && occurrence ? (
        <div className="flex flex-col divide-y divide-border/50">
          <section className="flex flex-col gap-4 px-4 py-4 sm:px-6">
            <div className="flex flex-wrap items-center gap-1.5">
              <ScheduleRecurrenceBadge recurrence={event.recurrence} />
              <ScheduleSourceStatusBadge source={event.sourceMessage} runStatus={runStatus} />
              <ScheduleRunStatusBadge status={runStatus} />
            </div>

            {event.description ? (
              <p className="max-w-[65ch] text-sm leading-relaxed whitespace-pre-wrap text-foreground/90">
                {event.description}
              </p>
            ) : null}

            {occurrenceAck?.ackResult ? (
              <div
                data-schedule-ack-result="sheet"
                className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/45 px-3.5 py-2.5 dark:bg-white/5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <Check className="size-3.5 shrink-0 text-approval-pass" aria-hidden />
                    <span>Result</span>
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

            <dl className="grid grid-cols-1 gap-3 sm:grid-cols-[7.25rem_minmax(0,1fr)] sm:gap-x-4 sm:gap-y-3">
              <dt className="text-xs font-medium text-muted-foreground sm:pt-0.5">
                Scheduled by
              </dt>
              <dd className="flex min-w-0 items-center gap-2">
                <ScheduleActorAvatar actor={event.creator} size={20} />
                <ScheduleBotDot actorId={event.creator.id} size="sm" />
                <span className="truncate text-sm font-medium text-foreground">
                  {event.creator.name}
                </span>
                {event.creator.handle ? (
                  <span className="truncate font-mono text-xs text-muted-foreground">
                    {event.creator.handle}
                  </span>
                ) : null}
              </dd>

              {event.recurrence.recurring ? (
                <>
                  <dt className="text-xs font-medium text-muted-foreground sm:pt-0.5">
                    Repeats
                  </dt>
                  <dd className="flex min-w-0 flex-col gap-0.5 text-sm">
                    <span className="font-medium text-foreground">{event.recurrence.label}</span>
                    {event.recurrence.ruleText ? (
                      <span className="font-mono text-xs text-muted-foreground">
                        {event.recurrence.ruleText}
                      </span>
                    ) : null}
                    {event.recurrence.nextRunAt ? (
                      <span className="font-mono text-xs tabular-nums text-muted-foreground">
                        Next run: {formatFullDateTime(event.recurrence.nextRunAt)}
                      </span>
                    ) : null}
                  </dd>
                </>
              ) : null}

              {event.lastExecution ? (
                <>
                  <dt className="text-xs font-medium text-muted-foreground sm:pt-0.5">
                    Last run
                  </dt>
                  <dd className="flex min-w-0 flex-col gap-1.5 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      {event.lastExecution.status !== runStatus ? (
                        <ScheduleRunStatusBadge status={event.lastExecution.status} />
                      ) : (
                        <ScheduleStatusDot status={event.lastExecution.status} size="sm" />
                      )}
                      {event.lastExecution.ackedAt ?? event.lastExecution.updatedAt ?? event.lastExecution.scheduledAt ? (
                        <span className="font-mono tabular-nums text-foreground/85">
                          {formatFullDateTime(
                            (event.lastExecution.ackedAt ?? event.lastExecution.updatedAt ?? event.lastExecution.scheduledAt)!,
                          )}
                        </span>
                      ) : null}
                    </div>
                    {event.lastExecution.ackedAt ? (
                      <p className="text-muted-foreground">
                        Completed at {formatFullDateTime(event.lastExecution.ackedAt)}.
                      </p>
                    ) : null}
                    {showLastRunAckInline && event.lastExecution.ackResult ? (
                      <p
                        data-schedule-ack-result="last-run"
                        className="rounded-md border border-border/55 bg-muted/40 px-2.5 py-1.5 leading-relaxed whitespace-pre-wrap wrap-break-word text-foreground/85 dark:bg-white/5"
                      >
                        {event.lastExecution.ackResult}
                      </p>
                    ) : null}
                    {event.lastExecution.lastError ? (
                      <p className="text-warning">{event.lastExecution.lastError}</p>
                    ) : null}
                  </dd>
                </>
              ) : null}
            </dl>
          </section>

          <BoundMessageSection
            source={event.sourceMessage}
            boundMessage={boundMessage}
          />
        </div>
      ) : null}
    </CommunitySheet>
  )
}
