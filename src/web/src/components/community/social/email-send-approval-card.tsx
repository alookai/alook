"use client"

import { auth_state_sending } from "#paraglide/messages/auth_state_sending"
import {
  community_social_bot_trigger_hide_details,
} from "#paraglide/messages/community_social_bot_trigger_hide_details"
import {
  community_social_bot_trigger_show_details,
} from "#paraglide/messages/community_social_bot_trigger_show_details"
import { community_social_email_attachment_many } from "#paraglide/messages/community_social_email_attachment_many"
import { community_social_email_attachment_one } from "#paraglide/messages/community_social_email_attachment_one"
import { community_social_email_declined_not_sent } from "#paraglide/messages/community_social_email_declined_not_sent"
import { community_social_email_expired_not_sent } from "#paraglide/messages/community_social_email_expired_not_sent"
import { community_social_email_send_label } from "#paraglide/messages/community_social_email_send_label"
import { community_social_email_sent_at } from "#paraglide/messages/community_social_email_sent_at"
import { community_social_request_decline } from "#paraglide/messages/community_social_request_decline"
import { community_social_request_declining } from "#paraglide/messages/community_social_request_declining"
import { community_social_email_to } from "#paraglide/messages/community_social_email_to"
import { community_social_email_to_summary } from "#paraglide/messages/community_social_email_to_summary"
import { community_social_email_approval_aria } from "#paraglide/messages/community_social_email_approval_aria"
import { community_social_email_bcc } from "#paraglide/messages/community_social_email_bcc"
import { community_social_email_cc } from "#paraglide/messages/community_social_email_cc"
import { community_social_email_from } from "#paraglide/messages/community_social_email_from"
import { community_social_email_preview_truncated } from "#paraglide/messages/community_social_email_preview_truncated"
import { community_social_email_requested_by } from "#paraglide/messages/community_social_email_requested_by"
import { community_social_email_status_declined } from "#paraglide/messages/community_social_email_status_declined"
import { community_social_email_status_expired } from "#paraglide/messages/community_social_email_status_expired"
import { community_social_email_status_sent } from "#paraglide/messages/community_social_email_status_sent"
import {
  community_social_waiting_bot_owner_approval,
} from "#paraglide/messages/community_social_waiting_bot_owner_approval"
import {
  community_social_email_approval_err_decline,
} from "#paraglide/messages/community_social_email_approval_err_decline"
import { community_social_email_approval_err_send } from "#paraglide/messages/community_social_email_approval_err_send"
import {
  community_social_email_approval_no_preview,
} from "#paraglide/messages/community_social_email_approval_no_preview"
import {
  community_social_email_approval_no_subject,
} from "#paraglide/messages/community_social_email_approval_no_subject"
import {
  community_social_email_approval_preview_aria,
} from "#paraglide/messages/community_social_email_approval_preview_aria"
import {
  community_social_email_approval_reply_via,
} from "#paraglide/messages/community_social_email_approval_reply_via"
import { getLocale } from "#paraglide/runtime"
import { useState } from "react"
import type { EmailSendApprovalEmbed } from "@alook/shared"
import { Check, CircleCheck, FileText, TriangleAlertIcon, X } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ScrollArea as OverlayScrollArea } from "@/components/ui/scroll-area"
import { DisclosureToggle } from "@/components/community/bots/bot-trigger-shared"
import { WebhookProviderIcon } from "@/components/community/bots/webhook-provider-icon"
import { useEmailSendApprovalDecision } from "@/hooks/community/mutations/bot-trigger-request"
import { getWebhookProviderLabel } from "@/lib/community/bots/webhook-provider-copy"
import { formatRelativeTime } from "@/lib/community/format-time"
import { formatAttachmentSize } from "@/lib/community/media/attachment-presentation"
import { triggerMobileHaptic } from "@/lib/mobile-haptics"
import { tid } from "@/lib/community/testids"
import { isAbortError } from "@/lib/errors"
import { isOwnerSignCancelled } from "@/lib/owner-auth/egress-stub"
import {
  ApprovalHiddenCharsNotice,
  createApprovalTextFormatter,
} from "./approval-hidden-chars-notice"

function EnvelopeRecipientRow({ label, addresses }: { label: string; addresses?: readonly string[] }) {
  if (!addresses?.length) return null
  return (
    <div className="flex items-start gap-2">
      <dt className="w-10 shrink-0 pt-0.5 text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 flex-1 flex-wrap gap-1">
        {addresses.map((address, idx) => (
          <Badge
            key={`${idx}:${address}`}
            variant="outline"
            className="max-w-full truncate font-mono text-xs font-normal"
          >
            {address}
          </Badge>
        ))}
      </dd>
    </div>
  )
}

export function EmailSendApprovalCard({
  embed,
  botName,
  canDecide,
  onDecision,
}: {
  embed: EmailSendApprovalEmbed
  botName: string
  canDecide: boolean
  onDecision?: (decision: "approve" | "reject") => void | Promise<void>
}) {
  const [submitting, setSubmitting] = useState<"approve" | "reject" | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [expandedApprovalId, setExpandedApprovalId] = useState<string | null>(null)
  const detailsOpen = expandedApprovalId === embed.approvalId

  const { summary, status } = embed
  const safe = createApprovalTextFormatter()
  const providerLabel = getWebhookProviderLabel("gmail")
  const pending = status === "pending"
  const actionable = pending && canDecide
  // Inspect raw strings before trimming so leading/trailing BOM/VT/FF are revealed
  const subjectTitle =
    safe.format(summary.subject).trim() || community_social_email_approval_no_subject()
  const safeBotName = safe.format(botName)
  const safeAccountEmail = safe.format(embed.accountEmail)
  const safeTo = summary.to.map((addr) => safe.format(addr))
  const safeCc = summary.cc.map((addr) => safe.format(addr))
  const safeBcc = summary.bcc.map((addr) => safe.format(addr))
  const safeAttachments = summary.attachments.map((file) => ({
    ...file,
    filename: safe.format(file.filename),
    contentType: safe.format(file.contentType),
  }))
  const eyebrow = /^re:/i.test(subjectTitle)
    ? community_social_email_approval_reply_via({ provider: providerLabel })
    : community_social_email_approval_aria()
  const resolvedLabel = embed.decidedAt ? formatRelativeTime(embed.decidedAt) : null
  const previewText =
    (summary.snippet ? safe.format(summary.snippet).trim() : "") ||
    community_social_email_approval_no_preview()
  const attachmentSummaryLabel =
    summary.attachmentCount === 1
      ? community_social_email_attachment_one()
      : summary.attachmentCount > 1
        ? community_social_email_attachment_many({ count: summary.attachmentCount })
        : null
  const showFullBody = pending || detailsOpen

  const runAction = async (decision: "approve" | "reject") => {
    if (submitting) return
    setError(null)
    setSubmitting(decision)
    try {
      await onDecision?.(decision)
      triggerMobileHaptic(decision === "approve" ? "success" : "warning")
    } catch (cause) {
      if (!isAbortError(cause) && !isOwnerSignCancelled(cause)) {
        setError(
          cause instanceof Error && cause.message
            ? cause.message
            : decision === "approve"
              ? community_social_email_approval_err_send()
              : community_social_email_approval_err_decline(),
        )
      }
    } finally {
      setSubmitting(null)
    }
  }

  return (
    <section
      className="flex w-full max-w-100 min-w-0 flex-col gap-2"
      aria-label={community_social_email_approval_aria()}
      data-testid={tid.emailSendApprovalCard}
      data-approval-status={status}
      data-message-interactive-surface=""
    >
      <article
        className="relative flex w-full min-w-0 flex-col gap-2.5 rounded-xl border border-border bg-card p-3"
        aria-label={subjectTitle}
      >
        <div className="flex items-start gap-2.5">
          <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-secondary/50">
            <WebhookProviderIcon provider="gmail" className="size-4" />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-xs font-medium text-muted-foreground">{eyebrow}</span>
              {status === "approved" ? (
                <Badge variant="secondary" className="shrink-0 gap-1 text-approval-pass">
                  <Check aria-hidden className="size-3" />
                  <span>{community_social_email_status_sent()}</span>
                </Badge>
              ) : status === "rejected" ? (
                <Badge variant="secondary" className="shrink-0 gap-1 text-destructive">
                  <X aria-hidden className="size-3" />
                  <span>{community_social_email_status_declined()}</span>
                </Badge>
              ) : status === "expired" ? (
                <Badge variant="secondary" className="shrink-0 text-muted-foreground">
                  {community_social_email_status_expired()}
                </Badge>
              ) : null}
            </div>
            <p
              title={subjectTitle}
              className="truncate text-sm font-semibold leading-snug tracking-tight text-foreground"
            >
              {subjectTitle}
            </p>
            <p className="truncate text-xs text-muted-foreground">
              {community_social_email_requested_by({ name: safeBotName })}
            </p>
          </div>
        </div>

        {!pending ? (
          <div className="flex flex-wrap items-center justify-between gap-1.5 text-xs text-muted-foreground">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {safeTo.length > 0 ? (
                <span className="max-w-full truncate font-mono text-foreground">
                  {community_social_email_to_summary({ recipients: safeTo.join(", ") })}
                </span>
              ) : null}
              {attachmentSummaryLabel ? (
                <span
                  className={
                    "inline-flex items-center gap-1 rounded-md bg-muted/40 " +
                    "px-1.5 py-0.5 tabular-nums text-foreground"
                  }
                >
                  <FileText aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                  <span>{attachmentSummaryLabel}</span>
                </span>
              ) : null}
            </div>
            <DisclosureToggle
              open={detailsOpen}
              onToggle={() =>
                setExpandedApprovalId((current) =>
                  current === embed.approvalId ? null : embed.approvalId,
                )
              }
              label={
                detailsOpen
                  ? community_social_bot_trigger_hide_details()
                  : community_social_bot_trigger_show_details()
              }
              compact
            />
          </div>
        ) : null}

        {showFullBody ? (
          <>
            <dl className="space-y-1 rounded-lg bg-muted/40 p-2 text-xs">
              <div className="flex items-baseline gap-2">
                <dt className="w-10 shrink-0 text-muted-foreground">{community_social_email_from()}</dt>
                <dd className="min-w-0 flex-1 truncate font-mono text-foreground">{safeAccountEmail}</dd>
              </div>
              <EnvelopeRecipientRow label={community_social_email_to()} addresses={safeTo} />
              <EnvelopeRecipientRow label={community_social_email_cc()} addresses={safeCc} />
              <EnvelopeRecipientRow label={community_social_email_bcc()} addresses={safeBcc} />
            </dl>

            <OverlayScrollArea
              className="flex min-h-0 flex-col"
              viewportProps={{
                tabIndex: 0,
                "aria-label": community_social_email_approval_preview_aria(),
              }}
              viewportClassName={
                "max-h-28 overscroll-y-contain rounded-sm pr-1 outline-none " +
                "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              }
            >
              <p className="wrap-anywhere whitespace-pre-wrap text-xs leading-5 text-foreground/90">
                {previewText}
              </p>
            </OverlayScrollArea>

            {summary.bodyTruncated ? (
              <div
                role="note"
                className={
                  "flex items-center gap-1.5 rounded-lg border border-warning/35 " +
                  "bg-warning/10 px-2.5 py-1.5 text-xs font-medium text-warning"
                }
              >
                <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
                <span>
                  {community_social_email_preview_truncated({
                    count: summary.bodyCharLength.toLocaleString(getLocale()),
                  })}
                </span>
              </div>
            ) : null}

            {safeAttachments.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {safeAttachments.map((file, idx) => (
                  <div
                    key={`${file.filename}:${file.size}:${idx}`}
                    title={`${file.filename} (${file.contentType})`}
                    className="flex max-w-full items-center gap-1.5 rounded-lg bg-muted/40 px-2 py-1 text-xs"
                  >
                    <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 truncate font-medium text-foreground">{file.filename}</span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                      {formatAttachmentSize(file.size)}
                    </span>
                  </div>
                ))}
              </div>
            ) : pending && attachmentSummaryLabel ? (
              <div className="flex flex-wrap gap-1.5">
                <div className="flex items-center gap-1.5 rounded-lg bg-muted/40 px-2 py-1 text-xs">
                  <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="font-medium tabular-nums text-foreground">{attachmentSummaryLabel}</span>
                </div>
              </div>
            ) : null}
          </>
        ) : null}

        <ApprovalHiddenCharsNotice visible={safe.hasHiddenChars} />

        {status === "approved" ? (
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <CircleCheck aria-hidden className="size-3.5 shrink-0 text-status-online" />
            <span>
              {resolvedLabel
                ? community_social_email_sent_at({ time: resolvedLabel })
                : community_social_email_status_sent()}
            </span>
          </div>
        ) : status === "rejected" || status === "expired" ? (
          <div className="text-xs text-muted-foreground">
            {status === "rejected"
              ? community_social_email_declined_not_sent()
              : community_social_email_expired_not_sent()}
          </div>
        ) : null}
      </article>

      {actionable ? (
        <>
          {error ? <p role="alert" className="wrap-anywhere text-sm text-destructive">{error}</p> : null}
          <div className="flex justify-start gap-2" aria-busy={Boolean(submitting)}>
            <Button
              type="button"
              size="default"
              disabled={Boolean(submitting)}
              data-testid={tid.emailSendApprove}
              onClick={() => { void runAction("approve") }}
            >
              {submitting === "approve"
                ? auth_state_sending()
                : community_social_email_send_label()}
            </Button>
            <Button
              type="button"
              size="default"
              variant="ghost"
              disabled={Boolean(submitting)}
              data-testid={tid.emailSendDecline}
              onClick={() => { void runAction("reject") }}
            >
              {submitting === "reject"
                ? community_social_request_declining()
                : community_social_request_decline()}
            </Button>
          </div>
        </>
      ) : pending ? (
        <p role="status" className="text-xs font-medium text-muted-foreground">
          {community_social_waiting_bot_owner_approval()}
        </p>
      ) : null}
    </section>
  )
}

export function LiveEmailSendApprovalCard({
  embed,
  messageId,
  botName,
  canDecide,
}: {
  embed: EmailSendApprovalEmbed
  messageId: string
  botName: string
  canDecide: boolean
}) {
  const decide = useEmailSendApprovalDecision(embed.botId)
  return (
    <EmailSendApprovalCard
      embed={embed}
      botName={botName}
      canDecide={canDecide}
      onDecision={async (decision) => {
        await decide.mutateAsync({ embed, messageId, decision })
      }}
    />
  )
}
