"use client"

import { useState } from "react"
import { BOT_WEBHOOK_PROVIDER_META, type EmailSendApprovalEmbed } from "@alook/shared"
import { Check, CircleCheck, FileText, TriangleAlertIcon, X } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ScrollArea as OverlayScrollArea } from "@/components/ui/scroll-area"
import { WebhookProviderIcon } from "@/components/community/bots/webhook-provider-icon"
import { useEmailSendApprovalDecision } from "@/hooks/community/mutations/bot-trigger-request"
import { formatRelativeTime } from "@/lib/community/format-time"
import { tid } from "@/lib/community/testids"
import { isAbortError } from "@/lib/errors"

function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function EnvelopeRecipientRow({ label, addresses }: { label: string; addresses?: readonly string[] }) {
  if (!addresses?.length) return null
  return (
    <div className="flex items-start gap-2">
      <dt className="w-10 shrink-0 pt-0.5 text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 flex-1 flex-wrap gap-1">
        {addresses.map((address) => (
          <Badge key={address} variant="outline" className="max-w-full truncate font-mono text-xs font-normal">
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

  const { summary, status } = embed
  const providerLabel = BOT_WEBHOOK_PROVIDER_META.gmail.label
  const pending = status === "pending"
  const actionable = pending && canDecide
  const subjectTitle = summary.subject.trim() || "(No subject)"
  const eyebrow = /^re:/i.test(subjectTitle) ? `Reply via ${providerLabel}` : "Send email approval"
  const resolvedLabel = embed.decidedAt ? formatRelativeTime(embed.decidedAt) : null
  const previewText = summary.snippet?.trim() || "(No preview text)"

  const runAction = async (decision: "approve" | "reject") => {
    if (submitting) return
    setError(null)
    setSubmitting(decision)
    try {
      await onDecision?.(decision)
    } catch (cause) {
      if (!isAbortError(cause)) {
        setError(
          cause instanceof Error && cause.message
            ? cause.message
            : decision === "approve"
              ? "Could not send this email. Try again."
              : "Could not decline this request. Try again.",
        )
      }
    } finally {
      setSubmitting(null)
    }
  }

  return (
    <section
      className="flex w-full max-w-100 min-w-0 flex-col gap-2"
      aria-label="Send email approval"
      data-testid={tid.emailSendApprovalCard}
      data-approval-status={status}
    >
      <article className="relative flex w-full min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-3.5" aria-label={subjectTitle}>
        <div className="flex items-start gap-3">
          <div className="grid size-10 shrink-0 place-items-center rounded-xl border border-border/70 bg-secondary/50">
            <WebhookProviderIcon provider="gmail" className="size-5" />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-xs font-medium text-muted-foreground">{eyebrow}</span>
              {status === "approved" ? (
                <Badge variant="secondary" className="shrink-0 gap-1 text-approval-pass">
                  <Check aria-hidden className="size-3" />Sent
                </Badge>
              ) : status === "rejected" ? (
                <Badge variant="secondary" className="shrink-0 gap-1 text-destructive">
                  <X aria-hidden className="size-3" />Declined
                </Badge>
              ) : status === "expired" ? (
                <Badge variant="secondary" className="shrink-0 text-muted-foreground">Expired</Badge>
              ) : null}
            </div>
            <p title={subjectTitle} className="truncate text-base font-semibold leading-snug tracking-tight text-foreground">
              {subjectTitle}
            </p>
            <p className="truncate text-xs text-muted-foreground">Requested by {botName}</p>
          </div>
        </div>

        <dl className="space-y-1.5 rounded-lg bg-muted/40 p-2.5 text-xs">
          <div className="flex items-baseline gap-2">
            <dt className="w-10 shrink-0 text-muted-foreground">From</dt>
            <dd className="min-w-0 flex-1 truncate font-mono text-foreground">{embed.accountEmail}</dd>
          </div>
          <EnvelopeRecipientRow label="To" addresses={summary.to} />
          <EnvelopeRecipientRow label="Cc" addresses={summary.cc} />
          <EnvelopeRecipientRow label="Bcc" addresses={summary.bcc} />
        </dl>

        <OverlayScrollArea
          className="flex min-h-0 flex-col"
          viewportProps={{ tabIndex: 0, "aria-label": "Email message preview" }}
          viewportClassName="max-h-40 overscroll-y-contain rounded-sm pr-1 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <p className="wrap-anywhere whitespace-pre-wrap text-sm leading-relaxed text-foreground/90">{previewText}</p>
        </OverlayScrollArea>

        {summary.bodyTruncated ? (
          <div
            role="note"
            className="flex items-center gap-1.5 rounded-lg border border-warning/35 bg-warning/10 px-2.5 py-1.5 text-xs font-medium text-warning"
          >
            <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
            <span>Preview truncated — {summary.bodyCharLength.toLocaleString()} chars total</span>
          </div>
        ) : null}

        {summary.attachments.length > 0 ? (
          <div className="flex flex-wrap gap-1.5 border-t border-border/60 pt-2.5">
            {summary.attachments.map((file, idx) => (
              <div
                key={`${file.filename}:${file.size}:${idx}`}
                title={`${file.filename} (${file.contentType})`}
                className="flex max-w-full items-center gap-1.5 rounded-lg border border-border/70 bg-muted/30 px-2.5 py-1 text-xs"
              >
                <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate font-medium text-foreground">{file.filename}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground">{formatAttachmentSize(file.size)}</span>
              </div>
            ))}
          </div>
        ) : summary.attachmentCount > 0 ? (
          <div className="flex flex-wrap gap-1.5 border-t border-border/60 pt-2.5">
            <div className="flex items-center gap-1.5 rounded-lg border border-border/70 bg-muted/30 px-2.5 py-1 text-xs">
              <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="font-medium text-foreground">
                {summary.attachmentCount === 1 ? "1 attachment" : `${summary.attachmentCount} attachments`}
              </span>
            </div>
          </div>
        ) : null}

        {status === "approved" ? (
          <div className="flex items-center gap-1.5 border-t border-border/60 pt-2.5 text-xs text-muted-foreground">
            <CircleCheck aria-hidden className="size-3.5 shrink-0 text-status-online" />
            <span>Sent{resolvedLabel ? ` · ${resolvedLabel}` : ""}</span>
          </div>
        ) : status === "rejected" || status === "expired" ? (
          <div className="border-t border-border/60 pt-2.5 text-xs text-muted-foreground">
            {status === "rejected" ? "Declined — email was not sent." : "Approval expired — email was not sent."}
          </div>
        ) : null}
      </article>

      {actionable ? (
        <>
          {error ? <p role="alert" className="wrap-anywhere text-sm text-destructive">{error}</p> : null}
          <div className="flex justify-start gap-2" aria-busy={Boolean(submitting)}>
            <Button type="button" size="lg" disabled={Boolean(submitting)} data-testid={tid.emailSendApprove} onClick={() => { void runAction("approve") }}>
              {submitting === "approve" ? "Sending…" : "Send email"}
            </Button>
            <Button type="button" size="lg" variant="ghost" disabled={Boolean(submitting)} data-testid={tid.emailSendDecline} onClick={() => { void runAction("reject") }}>
              {submitting === "reject" ? "Declining…" : "Decline"}
            </Button>
          </div>
        </>
      ) : pending ? (
        <p role="status" className="text-xs font-medium text-muted-foreground">
          Waiting for your owner&apos;s decision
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
