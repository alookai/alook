"use client"

import { useState } from "react"
import * as m from "#paraglide/messages"
import { Check, ChevronDown, Copy, ShieldAlert } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useIsMobile } from "@/hooks/use-mobile"
import { useTransientState } from "@/hooks/use-transient-state"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { copyTextToClipboard } from "@/lib/clipboard"
import { formatRelativeTime } from "@/lib/community/format-time"
import type {
  OwnerSecurityBlockCategory,
  OwnerSecurityBlockEvent,
  OwnerSecurityBlockHint,
} from "@/lib/owner-auth/security-blocks"
import { cn } from "@/lib/utils"
import { renderHighlightedEntity } from "./trusted-devices-dialogs"

export type OwnerSecurityBlockItem = OwnerSecurityBlockEvent

const PANEL_SURFACE = "rounded-2xl bg-muted/45 p-3.5"
const INLINE_ACTION_CLASS = [
  "relative inline-flex items-center rounded-sm text-xs font-medium",
  "transition-colors motion-reduce:transition-none",
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
  "before:absolute before:-inset-y-2 before:-inset-x-1.5 before:content-[''] sm:before:hidden",
].join(" ")

type BlockInteractionName =
  | "owner_security.block_notice_view_log"
  | "owner_security.block_notice_copy_log"
  | "owner_security.block_notice_retry"
  | "owner_security.block_notice_go_to_message"
  | "owner_security.block_notice_approve_device"
  | "owner_security.block_notice_clear"

function trackBlock(
  name: BlockInteractionName,
  surface: "chat" | "privacy" | "security_block_dialog",
  target?: OwnerSecurityBlockCategory,
) {
  trackAnalyticsEvent({ kind: "interaction", name, surface, ...(target ? { target } : {}) })
}

const CAUSE_COPY: Record<OwnerSecurityBlockHint, () => string> = {
  unexpected: m.community_machines_security_block_cause_unexpected,
  device_reapproval: m.community_machines_security_block_cause_reapproval,
  clock_or_sync: m.community_machines_security_block_cause_clock,
}

const CATEGORY_COPY: Record<
  OwnerSecurityBlockCategory,
  { title: () => string; label: () => string }
> = {
  message: {
    title: m.community_machines_security_block_kind_chat_message_title,
    label: m.community_machines_security_block_kind_chat_message,
  },
  bot_settings: {
    title: m.community_machines_security_block_kind_bot_settings_title,
    label: m.community_machines_security_block_kind_bot_settings,
  },
  schedule: {
    title: m.community_machines_security_block_kind_schedule_title,
    label: m.community_machines_security_block_kind_schedule,
  },
  trigger: {
    title: m.community_machines_security_block_kind_trigger_title,
    label: m.community_machines_security_block_kind_trigger,
  },
  remote_machine: {
    title: m.community_machines_security_block_kind_remote_machine_title,
    label: m.community_machines_security_block_kind_remote_machine,
  },
  security_sync: {
    title: m.community_machines_security_block_kind_security_sync_title,
    label: m.community_machines_security_block_kind_security_sync,
  },
}

function reasonDescription(
  item: Pick<OwnerSecurityBlockItem, "category" | "hint">,
): string {
  if (item.hint === "unexpected") {
    return m.community_machines_security_block_reason_unexpected()
  }
  if (item.hint === "clock_or_sync") {
    return m.community_machines_security_block_reason_clock()
  }
  return item.category === "message"
    ? m.community_machines_security_block_reason_reapproval_chat()
    : m.community_machines_security_block_reason_reapproval_other()
}

const pad2 = (n: number) => String(n).padStart(2, "0")

function formatTimeParts(item: OwnerSecurityBlockItem) {
  const d = new Date(item.occurredAt)
  if (Number.isNaN(d.getTime())) return { clock: "", timestamp: "", ago: "" }
  const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  const datePart = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  return {
    clock,
    timestamp: `${datePart} ${clock}:${pad2(d.getSeconds())}`,
    ago: formatRelativeTime(d.toISOString()),
  }
}

function resolveActionSummary(item: OwnerSecurityBlockItem): string {
  if (item.targetLabel?.trim()) return item.targetLabel.trim()
  const base = CATEGORY_COPY[item.category].label()
  return item.channelRef ? `${base} · ${item.channelRef}` : base
}

function getLogEntries(
  item: OwnerSecurityBlockItem,
): ReadonlyArray<readonly [string, string]> {
  return [
    [m.community_machines_security_block_field_time(), formatTimeParts(item).timestamp],
    [m.community_machines_security_block_field_computer(), item.machineLabel],
    [m.community_machines_security_block_field_action(), resolveActionSummary(item)],
    [m.community_machines_security_block_field_count(), String(item.count)],
    [m.community_machines_security_block_field_check(), CAUSE_COPY[item.hint]()],
    [m.community_machines_security_block_field_ref(), item.referenceId],
  ]
}

function buildSecurityBlockLog(item: OwnerSecurityBlockItem): string {
  return getLogEntries(item)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n")
}

function CopyLogButton({
  item,
  surface,
  className,
}: {
  item: OwnerSecurityBlockItem
  surface: "privacy" | "security_block_dialog"
  className?: string
}) {
  const [copied, setCopied] = useTransientState<boolean>(1800, item.eventId)
  const isCopied = copied === true
  const label = isCopied
    ? m.common_state_copied()
    : m.community_machines_security_block_action_copy_log()

  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      aria-label={label}
      onClick={() => {
        trackBlock("owner_security.block_notice_copy_log", surface, item.category)
        void copyTextToClipboard(buildSecurityBlockLog(item))
          .then(() => setCopied(true))
          .catch(() => {})
      }}
      className={cn(
        "gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground",
        className,
      )}
    >
      {isCopied
        ? <Check isAnimated={false} className="size-3.5 text-foreground" aria-hidden="true" />
        : <Copy isAnimated={false} className="size-3.5" aria-hidden="true" />}
      <span>{label}</span>
    </Button>
  )
}

function LogToggleButton({
  expanded,
  variant,
  className,
  onClick,
}: {
  expanded: boolean
  variant: "outline" | "ghost"
  className?: string
  onClick: () => void
}) {
  return (
    <Button
      type="button"
      variant={variant}
      size="sm"
      aria-expanded={expanded}
      onClick={onClick}
      className={className}
    >
      <span>
        {expanded
          ? m.community_machines_security_block_action_hide_log()
          : m.community_machines_security_block_action_view_log()}
      </span>
      <ChevronDown
        isAnimated={false}
        aria-hidden="true"
        className={cn(
          "size-3.5 text-muted-foreground transition-transform duration-150",
          "motion-reduce:transition-none",
          expanded && "rotate-180",
        )}
      />
    </Button>
  )
}

function SecurityBlockLogPanel({
  item,
  className,
  showFooterActions = false,
  onJump,
  onApproveDevice,
}: {
  item: OwnerSecurityBlockItem
  className?: string
  showFooterActions?: boolean
  onJump?: (item: OwnerSecurityBlockItem) => void
  onApproveDevice?: (item: OwnerSecurityBlockItem) => void
}) {
  const showApprove = showFooterActions
    && item.hint === "device_reapproval"
    && Boolean(onApproveDevice)
  const showJump = showFooterActions
    && !showApprove
    && item.category === "message"
    && Boolean(item.channelRef)
    && Boolean(onJump)

  return (
    <div
      data-slot="security-block-log"
      className={cn(
        "rounded-xl bg-background/70 p-3 font-mono text-xs tabular-nums dark:bg-background/45",
        className,
      )}
    >
      <dl className="grid grid-cols-[4.75rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 leading-relaxed">
        {getLogEntries(item).map(([key, value]) => (
          <div key={key} className="contents">
            <dt className="text-muted-foreground">{key}</dt>
            <dd className="min-w-0 wrap-break-word text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
      {showFooterActions ? (
        <div
          data-slot="security-block-log-actions"
          className="mt-3 flex flex-wrap items-center gap-2 font-sans"
        >
          {showApprove || showJump ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                trackBlock(
                  showApprove
                    ? "owner_security.block_notice_approve_device"
                    : "owner_security.block_notice_go_to_message",
                  "privacy",
                  item.category,
                )
                if (showApprove) onApproveDevice?.(item)
                else onJump?.(item)
              }}
              className="h-9 shrink-0 px-3 @sm:h-8"
            >
              {showApprove
                ? m.community_machines_security_block_action_approve()
                : m.community_machines_security_block_action_go_to_message()}
            </Button>
          ) : null}
          <CopyLogButton
            item={item}
            surface="privacy"
            className={cn("h-9 @sm:h-8", !(showApprove || showJump) && "-ml-2.5")}
          />
        </div>
      ) : null}
    </div>
  )
}

/** Surface A: Owner-only inline notice inside a Message footer slot. */
export function OwnerMessageBlockedNotice({
  item,
  onRetry,
  onApproveDevice,
  onViewDetails,
  className,
}: {
  item: OwnerSecurityBlockItem
  onRetry?: (item: OwnerSecurityBlockItem) => void
  onApproveDevice?: (item: OwnerSecurityBlockItem) => void
  onViewDetails?: (item: OwnerSecurityBlockItem) => void
  className?: string
}) {
  const isReapproval = item.hint === "device_reapproval"
  const primaryAction = isReapproval ? onApproveDevice : onRetry

  return (
    <div
      role="status"
      data-slot="owner-message-blocked-notice"
      className={cn(
        "mt-1.5 w-full max-w-116 rounded-xl bg-warning/10 px-3 py-2 text-left dark:bg-warning/12",
        className,
      )}
    >
      <p className="text-xs leading-snug text-muted-foreground">
        <ShieldAlert
          aria-hidden="true"
          className="mr-1.5 inline-block size-3.5 shrink-0 align-[-2px] text-warning"
        />
        <span className="font-medium text-foreground">
          {m.community_machines_security_block_not_delivered()}
        </span>
        <span aria-hidden="true">{" · "}</span>
        {renderHighlightedEntity(
          m.community_machines_security_block_blocked_by({ computer: "\u0000" }),
          item.machineLabel,
        )}
      </p>
      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
        {reasonDescription(item)}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        {primaryAction ? (
          <button
            type="button"
            onClick={() => {
              trackBlock(
                isReapproval
                  ? "owner_security.block_notice_approve_device"
                  : "owner_security.block_notice_retry",
                "chat",
                item.category,
              )
              primaryAction(item)
            }}
            className={cn(INLINE_ACTION_CLASS, "text-foreground hover:underline")}
          >
            {isReapproval
              ? m.community_machines_security_block_action_approve()
              : m.common_action_retry()}
          </button>
        ) : null}
        {onViewDetails ? (
          <button
            type="button"
            onClick={() => {
              trackBlock("owner_security.block_notice_view_log", "chat", item.category)
              onViewDetails(item)
            }}
            className={cn(INLINE_ACTION_CLASS, "text-muted-foreground hover:text-foreground")}
          >
            {m.community_machines_security_block_action_view_log()}
          </button>
        ) : null}
      </div>
    </div>
  )
}

/** Surface C: Recent security blocks list inside TrustedDevicesSection. */
export function RecentSecurityBlocksSection({
  blocks,
  defaultExpandedEventId,
  onClear,
  onJump,
  onApproveDevice,
  onViewDetails,
}: {
  blocks: readonly OwnerSecurityBlockItem[]
  defaultExpandedEventId?: string
  onClear?: () => void
  onJump?: (item: OwnerSecurityBlockItem) => void
  onApproveDevice?: (item: OwnerSecurityBlockItem) => void
  onViewDetails?: (item: OwnerSecurityBlockItem) => void
}) {
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(
    () => new Set(defaultExpandedEventId ? [defaultExpandedEventId] : []),
  )
  if (blocks.length === 0) return null

  const toggleExpanded = (item: OwnerSecurityBlockItem) => {
    if (!expandedIds.has(item.eventId)) {
      trackBlock("owner_security.block_notice_view_log", "privacy", item.category)
    }
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(item.eventId)) next.delete(item.eventId)
      else next.add(item.eventId)
      return next
    })
  }

  return (
    <section
      aria-labelledby="recent-security-blocks-heading"
      data-slot="recent-security-blocks"
      className="flex flex-col gap-3"
    >
      <header className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h3
              id="recent-security-blocks-heading"
              className="truncate text-base font-medium leading-snug text-foreground"
            >
              {m.community_machines_security_block_recent_title()}
            </h3>
            <Badge
              variant="ghost"
              className="shrink-0 bg-warning/14 py-0 text-warning tabular-nums"
            >
              {blocks.length}
            </Badge>
          </div>
          {onClear ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                trackBlock("owner_security.block_notice_clear", "privacy")
                onClear()
              }}
              className="h-8 shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              {m.common_action_clear()}
            </Button>
          ) : null}
        </div>
        <p className="text-sm text-muted-foreground">
          {m.community_machines_security_block_recent_desc()}
        </p>
      </header>

      <Card data-shell="jewel-case" className="@container flex flex-col gap-2 p-4">
        <ul
          className="flex flex-col gap-2"
          aria-label={m.community_machines_security_block_recent_title()}
        >
          {blocks.map((item) => {
            const expanded = expandedIds.has(item.eventId)
            return (
              <li
                key={item.eventId}
                data-slot="security-block-row"
                className="flex min-w-0 flex-col rounded-xl bg-muted/40 px-3.5 py-3"
              >
                <div
                  data-slot="security-block-row-main"
                  className={cn(
                    "flex min-w-0 flex-col gap-2.5",
                    "@sm:flex-row @sm:items-start @sm:justify-between @sm:gap-3",
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <div
                      aria-hidden="true"
                      className="grid size-9 shrink-0 place-items-center rounded-xl bg-warning/14 text-warning"
                    >
                      <ShieldAlert className="size-4.5" />
                    </div>
                    <div className="flex min-w-0 flex-1 flex-col">
                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                        {onViewDetails ? (
                          <button
                            type="button"
                            data-testid="security-block-row-trigger"
                            onClick={() => onViewDetails(item)}
                            className={cn(
                              "min-w-0 text-left text-sm font-medium leading-snug text-foreground",
                              "transition-colors hover:underline motion-reduce:transition-none",
                              "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                            )}
                          >
                            {CATEGORY_COPY[item.category].title()}
                          </button>
                        ) : (
                          <span className="min-w-0 text-sm font-medium leading-snug text-foreground">
                            {CATEGORY_COPY[item.category].title()}
                          </span>
                        )}
                        {item.count > 1 ? (
                          <Badge
                            variant="ghost"
                            className="bg-warning/14 px-1.5 py-0 text-warning tabular-nums"
                          >
                            {`×${item.count}`}
                          </Badge>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-xs leading-normal text-muted-foreground tabular-nums">
                        <span className="font-medium text-foreground/85">{item.machineLabel}</span>
                        <span aria-hidden="true">{" · "}</span>
                        <span>{formatTimeParts(item).ago}</span>
                      </p>
                      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                        {reasonDescription(item)}
                      </p>
                    </div>
                  </div>
                  <div
                    data-slot="security-block-actions"
                    className="flex shrink-0 items-center pl-12 @sm:self-center @sm:pl-0"
                  >
                    <LogToggleButton
                      expanded={expanded}
                      variant="outline"
                      onClick={() => toggleExpanded(item)}
                      className="h-9 shrink-0 gap-1.5 px-3 text-xs @sm:h-8"
                    />
                  </div>
                </div>
                {expanded ? (
                  <SecurityBlockLogPanel
                    item={item}
                    showFooterActions
                    onJump={onJump}
                    onApproveDevice={onApproveDevice}
                    className="mt-2.5 @sm:ml-12"
                  />
                ) : null}
              </li>
            )
          })}
        </ul>
      </Card>
    </section>
  )
}

/** Surface D: Read-only plain-language explanation + inline readable log + safe recovery dialog. */
export function SecurityBlockDetailsDialog({
  open,
  onOpenChange,
  item,
  defaultLogExpanded = false,
  onOpenTrustedDevices,
  onRetrySending,
  onApproveDevice,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  item: OwnerSecurityBlockItem | null
  defaultLogExpanded?: boolean
  onOpenTrustedDevices?: () => void
  onRetrySending?: (item: OwnerSecurityBlockItem) => void
  onApproveDevice?: (item: OwnerSecurityBlockItem) => void
}) {
  const isMobile = useIsMobile()
  const resetKey = `${open}:${item?.eventId ?? ""}`
  const [prevResetKey, setPrevResetKey] = useState(resetKey)
  const [logExpanded, setLogExpanded] = useState(defaultLogExpanded)
  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey)
    setLogExpanded(defaultLogExpanded)
  }

  if (!item) return null

  const primaryAction = item.hint === "device_reapproval" && onApproveDevice
    ? {
        label: m.community_machines_security_block_action_approve(),
        onClick: () => {
          trackBlock(
            "owner_security.block_notice_approve_device",
            "security_block_dialog",
            item.category,
          )
          onApproveDevice(item)
        },
      }
    : item.category === "message" && onRetrySending
      ? {
          label: m.community_machines_security_block_action_retry_sending(),
          onClick: () => {
            trackBlock(
              "owner_security.block_notice_retry",
              "security_block_dialog",
              item.category,
            )
            onRetrySending(item)
          },
        }
      : { label: m.community_billing_upgrade_got_it(), onClick: () => onOpenChange(false) }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} modal={isMobile || "trap-focus"}>
      <DialogContent data-testid="security-block-details-dialog" className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{m.community_machines_security_block_dialog_title()}</DialogTitle>
          <DialogDescription>
            {m.community_machines_security_block_dialog_desc()}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2.5">
          <dl
            className={cn(
              PANEL_SURFACE,
              "grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2.5 text-xs",
            )}
          >
            <dt className="text-muted-foreground">
              {m.community_machines_security_block_field_computer()}
            </dt>
            <dd className="min-w-0 text-right font-medium text-foreground">
              {item.machineLabel}
            </dd>
            <dt className="text-muted-foreground">
              {m.community_machines_security_block_field_blocked()}
            </dt>
            <dd className="min-w-0 text-right font-medium text-foreground tabular-nums">
              {`${CATEGORY_COPY[item.category].label()} · ${formatTimeParts(item).clock}`}
            </dd>
            <dt className="text-muted-foreground">
              {m.community_machines_security_block_field_cause()}
            </dt>
            <dd className="min-w-0 text-right font-medium leading-snug text-foreground">
              {CAUSE_COPY[item.hint]()}
            </dd>
          </dl>
          <div className="flex items-center">
            <LogToggleButton
              expanded={logExpanded}
              variant="ghost"
              onClick={() => {
                if (!logExpanded) {
                  trackBlock(
                    "owner_security.block_notice_view_log",
                    "security_block_dialog",
                    item.category,
                  )
                }
                setLogExpanded((prev) => !prev)
              }}
              className="-ml-2 h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
            />
          </div>
          {logExpanded ? (
            <SecurityBlockLogPanel item={item} className="bg-muted/45 py-2.5 dark:bg-muted/45" />
          ) : null}
        </div>
        <DialogFooter className="flex-col-reverse gap-2 pt-2 sm:flex-row sm:items-center sm:justify-end">
          <CopyLogButton
            item={item}
            surface="security_block_dialog"
            className="h-10 w-full sm:mr-auto sm:-ml-2.5 sm:h-9 sm:w-auto"
          />
          {onOpenTrustedDevices ? (
            <Button
              type="button"
              variant="outline"
              onClick={onOpenTrustedDevices}
              className="w-full sm:w-auto"
            >
              {m.community_machines_tab_trusted()}
            </Button>
          ) : null}
          <Button type="button" onClick={primaryAction.onClick} className="w-full sm:w-auto">
            {primaryAction.label}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
