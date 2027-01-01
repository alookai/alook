"use client"

import { community_social_email_status_declined } from "#paraglide/messages/community_social_email_status_declined"
import { community_social_email_status_expired } from "#paraglide/messages/community_social_email_status_expired"
import { community_social_request_approved } from "#paraglide/messages/community_social_request_approved"
import { community_social_request_decline } from "#paraglide/messages/community_social_request_decline"
import { community_social_request_declining } from "#paraglide/messages/community_social_request_declining"
import {
  community_social_waiting_bot_owner_approval,
} from "#paraglide/messages/community_social_waiting_bot_owner_approval"
import type { ReactNode } from "react"
import { Check, X } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"

type OwnerApprovalBadgeStatus = "pending" | "approved" | "declined" | "rejected" | "expired"

function StatusBadge({ status, approvedLabel }: { status: OwnerApprovalBadgeStatus; approvedLabel?: string }) {
  if (status === "pending") return null
  if (status === "expired") {
    return (
      <Badge variant="secondary" className="shrink-0 text-muted-foreground">
        {community_social_email_status_expired()}
      </Badge>
    )
  }
  const approved = status === "approved"
  const Icon = approved ? Check : X
  const label = approved
    ? (approvedLabel ?? community_social_request_approved())
    : community_social_email_status_declined()
  return (
    <Badge variant="secondary" className={`shrink-0 gap-1 ${approved ? "text-approval-pass" : "text-destructive"}`}>
      <Icon aria-hidden className="size-3" />
      <span>{label}</span>
    </Badge>
  )
}

export interface OwnerApprovalCardHeaderProps {
  icon: ReactNode
  eyebrow: string
  status: OwnerApprovalBadgeStatus
  approvedLabel?: string
  title: string
  titleTooltip?: string
  titleSuffix?: ReactNode
  subtitle?: ReactNode
}

export function OwnerApprovalCardHeader(p: OwnerApprovalCardHeaderProps) {
  return (
    <div className="flex items-start gap-2.5">
      {p.icon}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-xs font-medium text-muted-foreground">{p.eyebrow}</span>
          <StatusBadge status={p.status} approvedLabel={p.approvedLabel} />
        </div>
        <p
          title={p.titleTooltip ?? p.title}
          className="flex min-w-0 items-baseline text-sm font-semibold leading-snug tracking-tight text-foreground"
        >
          <span className="min-w-0 truncate">{p.title}</span>
          {p.titleSuffix}
        </p>
        {p.subtitle}
      </div>
    </div>
  )
}

export interface OwnerApprovalCardShellProps {
  ariaLabel: string
  cardAriaLabel?: string
  testId: string
  className?: string
  requestStatus?: string
  approvalStatus?: string
  requestAction?: string
  pending: boolean
  actionable: boolean
  form?: { onSubmit: () => void }
  preActionNotice?: ReactNode
  error?: string | null
  actionBar?: {
    busy: boolean
    declining: boolean
    approveLabel: string
    approveTestId: string
    approveVariant?: "default" | "destructive"
    approveType?: "button" | "submit"
    onApprove?: () => void
    declineTestId: string
    onDecline: () => void
  }
  children: ReactNode
}

export function OwnerApprovalCardShell(p: OwnerApprovalCardShellProps) {
  const { actionBar } = p
  const body = p.cardAriaLabel ? (
    <article
      className="relative flex w-full min-w-0 flex-col gap-2.5 rounded-xl border border-border bg-card p-3"
      aria-label={p.cardAriaLabel}
    >
      {p.children}
    </article>
  ) : (
    p.children
  )

  const actionControls =
    p.actionable && actionBar ? (
      <>
        {p.preActionNotice}
        {p.error ? <p role="alert" className="wrap-anywhere text-sm text-destructive">{p.error}</p> : null}
        <div className="flex justify-start gap-2" aria-busy={actionBar.busy}>
          <Button
            type={actionBar.approveType ?? "button"}
            size="default"
            variant={actionBar.approveVariant ?? "default"}
            disabled={actionBar.busy}
            data-testid={actionBar.approveTestId}
            onClick={actionBar.onApprove}
          >
            {actionBar.approveLabel}
          </Button>
          <Button
            type="button"
            size="default"
            variant="ghost"
            disabled={actionBar.busy}
            data-testid={actionBar.declineTestId}
            onClick={actionBar.onDecline}
          >
            {actionBar.declining ? community_social_request_declining() : community_social_request_decline()}
          </Button>
        </div>
      </>
    ) : null

  return (
    <section
      className={p.className ?? "flex w-full max-w-100 min-w-0 flex-col gap-2"}
      aria-label={p.ariaLabel}
      data-testid={p.testId}
      data-request-status={p.requestStatus}
      data-approval-status={p.approvalStatus}
      data-request-action={p.requestAction}
      data-message-interactive-surface=""
    >
      {p.actionable && p.form ? (
        <form
          className="flex flex-col gap-2"
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            p.form!.onSubmit()
          }}
        >
          {body}
          {actionControls}
        </form>
      ) : (
        <>
          {body}
          {actionControls ? (
            <div className="flex flex-col gap-2">{actionControls}</div>
          ) : p.pending ? (
            <p role="status" className="text-xs font-medium text-muted-foreground">
              {community_social_waiting_bot_owner_approval()}
            </p>
          ) : null}
        </>
      )}
    </section>
  )
}
