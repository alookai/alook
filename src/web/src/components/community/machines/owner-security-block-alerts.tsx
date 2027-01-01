"use client"

import { useCallback, useMemo, useState, useSyncExternalStore } from "react"
import { isDesktop, isTauri } from "@alook/shared/mode"
import * as m from "#paraglide/messages"
import { Check, ChevronDown, Copy, ShieldAlert } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { useTransientState } from "@/hooks/use-transient-state"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { copyTextToClipboard } from "@/lib/clipboard"
import { formatRelativeTime } from "@/lib/community/format-time"
import type { Msg } from "@/lib/community/models/message"
import { privacyHref } from "@/lib/community/navigation/community-route"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import {
  emitOwnerAuthRequired, getDesktopRole, subscribeAccountProtection,
} from "@/lib/owner-auth/egress-stub"
import {
  OWNER_SECURITY_BLOCK_CATEGORY_LABEL, findOwnerSecurityBlockForMessage,
  resolveChannelSecurityBlockRefs, useOwnerSecurityMessageIndex,
  type OwnerSecurityBlockCategory, type OwnerSecurityBlockEvent, type OwnerSecurityBlockHint,
} from "@/lib/owner-auth/security-blocks"
import { cn } from "@/lib/utils"
import { DeviceRow, renderHighlightedEntity } from "./trusted-devices-dialogs"

export type OwnerSecurityBlockItem = OwnerSecurityBlockEvent
type ItemHandler = (item: OwnerSecurityBlockItem) => void
type BlockActionName =
  | "owner_security.block_notice_view_log" | "owner_security.block_notice_copy_log"
  | "owner_security.block_notice_retry" | "owner_security.block_notice_approve_device"
  | "owner_security.block_notice_clear"

const INLINE_BTN = [
  "relative inline-flex items-center rounded-sm text-xs font-medium",
  "transition-colors motion-reduce:transition-none",
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
  "before:absolute before:-inset-y-2 before:-inset-x-1.5 before:content-[''] sm:before:hidden",
].join(" ")

const trackBlock = (name: BlockActionName, surface: "chat" | "privacy", target?: OwnerSecurityBlockCategory) =>
  trackAnalyticsEvent({ kind: "interaction", name, surface, ...(target ? { target } : {}) })

const CAUSE_COPY: Record<OwnerSecurityBlockHint, () => string> = {
  unexpected: m.community_machines_security_block_cause_unexpected,
  device_reapproval: m.community_machines_security_block_cause_reapproval,
  clock_or_sync: m.community_machines_security_block_cause_clock,
}

const CATEGORY_TITLE: Record<OwnerSecurityBlockCategory, () => string> = {
  message: m.community_machines_security_block_kind_chat_message_title,
  bot_settings: m.community_machines_security_block_kind_bot_settings_title,
  schedule: m.community_machines_security_block_kind_schedule_title,
  trigger: m.community_machines_security_block_kind_trigger_title,
  remote_machine: m.community_machines_security_block_kind_remote_machine_title,
  security_sync: m.community_machines_security_block_kind_security_sync_title,
}

function reasonDescription(item: Pick<OwnerSecurityBlockItem, "category" | "hint">): string {
  if (item.hint === "unexpected") return m.community_machines_security_block_reason_unexpected()
  if (item.hint === "clock_or_sync") return m.community_machines_security_block_reason_clock()
  return item.category === "message"
    ? m.community_machines_security_block_reason_reapproval_chat()
    : m.community_machines_security_block_reason_reapproval_other()
}

const pad2 = (n: number) => String(n).padStart(2, "0")

function formatTimeParts(occurredAt: number) {
  const d = new Date(occurredAt)
  if (Number.isNaN(d.getTime())) return { timestamp: "", ago: "" }
  const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  const datePart = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  return { timestamp: `${datePart} ${clock}:${pad2(d.getSeconds())}`, ago: formatRelativeTime(d.toISOString()) }
}

function getLogEntries(item: OwnerSecurityBlockItem): ReadonlyArray<readonly [string, string]> {
  const base = OWNER_SECURITY_BLOCK_CATEGORY_LABEL[item.category]()
  const action = item.targetLabel?.trim() || (item.channelRef ? `${base} · ${item.channelRef}` : base)
  return [
    [m.community_machines_security_block_field_time(), formatTimeParts(item.occurredAt).timestamp],
    [m.community_machines_security_block_field_computer(), item.machineLabel],
    [m.community_machines_security_block_field_action(), action],
    [m.community_machines_security_block_field_count(), String(item.count)],
    [m.community_machines_security_block_field_check(), CAUSE_COPY[item.hint]()],
    [m.community_machines_security_block_field_ref(), item.referenceId],
  ]
}

function CopyLogButton({ item, className }: { item: OwnerSecurityBlockItem; className?: string }) {
  const [copied, setCopied] = useTransientState<boolean>(1800, item.eventId)
  const label = copied ? m.common_state_copied() : m.community_machines_security_block_action_copy_log()
  const onCopy = () => {
    trackBlock("owner_security.block_notice_copy_log", "privacy", item.category)
    const text = getLogEntries(item).map(([k, v]) => `${k}: ${v}`).join("\n")
    void copyTextToClipboard(text).then(() => setCopied(true)).catch(() => {})
  }
  return (
    <Button
      type="button" variant="ghost" size="sm" aria-label={label} onClick={onCopy}
      className={cn("gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground", className)}
    >
      {copied
        ? <Check isAnimated={false} className="size-3.5 text-foreground" aria-hidden="true" />
        : <Copy isAnimated={false} className="size-3.5" aria-hidden="true" />}
      <span>{label}</span>
    </Button>
  )
}

/** Surface A: Owner-only inline notice inside a Message footer slot. */
export function OwnerMessageBlockedNotice({ item, onRetry, onApproveDevice, onViewLog, className }: {
  item: OwnerSecurityBlockItem
  onRetry?: ItemHandler
  onApproveDevice?: ItemHandler
  onViewLog?: ItemHandler
  className?: string
}) {
  const isApprove = item.hint === "device_reapproval" && Boolean(onApproveDevice)
  const primary = isApprove
    ? {
        label: m.community_machines_security_block_action_approve(),
        onClick: () => {
          trackBlock("owner_security.block_notice_approve_device", "chat", item.category)
          onApproveDevice?.(item)
        },
      }
    : onRetry
      ? {
          label: m.common_action_retry(),
          onClick: () => {
            trackBlock("owner_security.block_notice_retry", "chat", item.category)
            onRetry(item)
          },
        }
      : null

  return (
    <div
      role="status" data-slot="owner-message-blocked-notice"
      className={cn(
        "mt-1.5 w-full max-w-116 rounded-xl bg-warning/10 px-3 py-2 text-left dark:bg-warning/12",
        className,
      )}
    >
      <p className="text-xs leading-snug text-muted-foreground">
        <ShieldAlert aria-hidden="true" className="mr-1.5 inline-block size-3.5 shrink-0 align-[-2px] text-warning" />
        <span className="font-medium text-foreground">{m.community_machines_security_block_not_delivered()}</span>
        <span aria-hidden="true">{" · "}</span>
        {renderHighlightedEntity(
          m.community_machines_security_block_blocked_by({ computer: "\u0000" }),
          item.machineLabel,
        )}
      </p>
      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{reasonDescription(item)}</p>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        {primary ? (
          <button type="button" onClick={primary.onClick} className={cn(INLINE_BTN, "text-foreground hover:underline")}>
            {primary.label}
          </button>
        ) : null}
        {onViewLog ? (
          <button
            type="button"
            onClick={() => {
              trackBlock("owner_security.block_notice_view_log", "chat", item.category)
              onViewLog(item)
            }}
            className={cn(INLINE_BTN, "text-muted-foreground hover:text-foreground")}
          >
            {m.community_machines_security_block_action_view_log()}
          </button>
        ) : null}
      </div>
    </div>
  )
}

function SecurityBlockListRow({ item, expanded, onToggle, onApproveDevice }: {
  item: OwnerSecurityBlockItem
  expanded: boolean
  onToggle: () => void
  onApproveDevice?: ItemHandler
}) {
  const showApprove = expanded && item.hint === "device_reapproval" && Boolean(onApproveDevice)
  const toggleLabel = expanded
    ? m.community_machines_security_block_action_hide_log()
    : m.community_machines_security_block_action_view_log()

  return (
    <li data-slot="security-block-row" className="flex min-w-0 flex-col rounded-xl bg-muted/40 px-3.5 py-3">
      <div data-slot="security-block-row-main">
        <DeviceRow
          wrap
          className="flex-col items-stretch gap-2.5 @sm:flex-row @sm:items-start @sm:gap-3"
          iconTone="bg-warning/14 text-warning"
          icon={<ShieldAlert className="size-4.5" aria-hidden="true" />}
          title={CATEGORY_TITLE[item.category]()}
          badges={item.count > 1 ? (
            <Badge variant="ghost" className="bg-warning/14 px-1.5 py-0 text-warning tabular-nums">
              {`×${item.count}`}
            </Badge>
          ) : null}
          subtitle={
            <>
              <p className="leading-normal tabular-nums">
                <span className="font-medium text-foreground/85">{item.machineLabel}</span>
                <span aria-hidden="true">{" · "}</span>
                <span>{formatTimeParts(item.occurredAt).ago}</span>
              </p>
              <p className="mt-1.5 leading-relaxed">{reasonDescription(item)}</p>
            </>
          }
          trailing={
            <div
              data-slot="security-block-actions"
              className="flex shrink-0 items-center pl-12 @sm:self-center @sm:pl-0"
            >
              <Button
                type="button" variant="outline" size="sm" aria-expanded={expanded} onClick={onToggle}
                className="h-9 shrink-0 gap-1.5 px-3 text-xs @sm:h-8"
              >
                <span>{toggleLabel}</span>
                <ChevronDown
                  isAnimated={false} aria-hidden="true"
                  className={cn(
                    "size-3.5 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                    expanded && "rotate-180",
                  )}
                />
              </Button>
            </div>
          }
        />
      </div>
      {expanded ? (
        <div
          data-slot="security-block-log"
          className={cn(
            "mt-2.5 rounded-xl bg-background/70 p-3 font-mono text-xs tabular-nums",
            "dark:bg-background/45 @sm:ml-12",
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
          <div data-slot="security-block-log-actions" className="mt-3 flex flex-wrap items-center gap-2 font-sans">
            {showApprove ? (
              <Button
                type="button" variant="outline" size="sm"
                onClick={() => {
                  trackBlock("owner_security.block_notice_approve_device", "privacy", item.category)
                  onApproveDevice?.(item)
                }}
                className="h-9 shrink-0 px-3 @sm:h-8"
              >
                {m.community_machines_security_block_action_approve()}
              </Button>
            ) : null}
            <CopyLogButton item={item} className={cn("h-9 @sm:h-8", !showApprove && "-ml-2.5")} />
          </div>
        </div>
      ) : null}
    </li>
  )
}

/** Surface C: Recent security blocks list inside TrustedDevicesSection. */
export function RecentSecurityBlocksSection({
  blocks, defaultExpandedEventId, onClear, onApproveDevice,
}: {
  blocks: readonly OwnerSecurityBlockItem[]
  defaultExpandedEventId?: string
  onClear?: () => void
  onApproveDevice?: ItemHandler
}) {
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(
    () => new Set(defaultExpandedEventId ? [defaultExpandedEventId] : []),
  )
  if (blocks.length === 0) return null

  const toggleExpanded = (item: OwnerSecurityBlockItem) => {
    if (!expandedIds.has(item.eventId)) trackBlock("owner_security.block_notice_view_log", "privacy", item.category)
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(item.eventId)) next.delete(item.eventId)
      else next.add(item.eventId)
      return next
    })
  }
  const title = m.community_machines_security_block_recent_title()

  return (
    <section
      aria-labelledby="recent-security-blocks-heading" data-slot="recent-security-blocks"
      className="flex flex-col gap-3"
    >
      <header className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h3 id="recent-security-blocks-heading" className="truncate text-base font-medium leading-snug">{title}</h3>
            <Badge variant="ghost" className="shrink-0 bg-warning/14 py-0 text-warning tabular-nums">
              {blocks.length}
            </Badge>
          </div>
          {onClear ? (
            <Button
              type="button" variant="ghost" size="sm"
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
        <p className="text-sm text-muted-foreground">{m.community_machines_security_block_recent_desc()}</p>
      </header>
      <Card data-shell="jewel-case" className="@container flex flex-col gap-2 p-4">
        <ul className="flex flex-col gap-2" aria-label={title}>
          {blocks.map((item) => (
            <SecurityBlockListRow
              key={item.eventId} item={item} expanded={expandedIds.has(item.eventId)}
              onToggle={() => toggleExpanded(item)} onApproveDevice={onApproveDevice}
            />
          ))}
        </ul>
      </Card>
    </section>
  )
}

/** Narrow message-list hook: subscribes only to message-indexed blocks (0 re-renders on non-message blocks). */
export function useMessageListSecurityBlockAlerts({ channelId, viewerId, registry, onResendMessageText }: {
  channelId: string | undefined
  viewerId: string | null
  registry: CommunityDbRegistry | null
  onResendMessageText?: (text: string) => void
}) {
  const messageIndex = useOwnerSecurityMessageIndex()
  const desktopRole = useSyncExternalStore(
    subscribeAccountProtection,
    () => getDesktopRole(viewerId),
    () => undefined,
  )
  const canApprove = !(isTauri() && isDesktop()) || desktopRole === "secondary_desktop"
  const channelRefs = useMemo(
    () => (messageIndex.size > 0 ? resolveChannelSecurityBlockRefs(registry, channelId, viewerId) : []),
    [channelId, messageIndex.size, registry, viewerId],
  )
  const triggerReapproval = useCallback(() => {
    emitOwnerAuthRequired({
      kind: "message",
      scope: "message.send",
      pathname: channelId ? `/api/community/channels/${channelId}/messages` : "/api/community/messages",
    })
  }, [channelId])
  const openPrivacyDevices = useCallback(() => {
    registry?.runtime.ui.get().uiHandlers.navigatePath?.(privacyHref(undefined, undefined, { tab: "devices" }))
  }, [registry])

  return useMemo(() => {
    if (channelRefs.length === 0 || !viewerId) return undefined
    function renderSecurityBlockNotice(message: Msg) {
      if (message.authorId !== viewerId || typeof message.seq !== "number") return undefined
      const block = findOwnerSecurityBlockForMessage(messageIndex, channelRefs, message.seq)
      if (!block) return undefined
      const retryText = message.content?.trim() ? message.content : null
      return (
        <OwnerMessageBlockedNotice
          item={block}
          onRetry={retryText && onResendMessageText ? () => onResendMessageText(retryText) : undefined}
          onApproveDevice={canApprove ? triggerReapproval : undefined}
          onViewLog={openPrivacyDevices}
        />
      )
    }
    return renderSecurityBlockNotice
  }, [canApprove, channelRefs, messageIndex, onResendMessageText, openPrivacyDevices, triggerReapproval, viewerId])
}
