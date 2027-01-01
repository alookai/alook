"use client"

import * as m from "#paraglide/messages"
import { agents_detail_cta_connect } from "#paraglide/messages/agents_detail_cta_connect"
import { auth_state_sending } from "#paraglide/messages/auth_state_sending"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { common_email } from "#paraglide/messages/common_email"
import {
  community_bots_local_triggers_delete_action,
} from "#paraglide/messages/community_bots_local_triggers_delete_action"
import {
  community_bots_local_triggers_status_paused,
} from "#paraglide/messages/community_bots_local_triggers_status_paused"
import { community_bots_trigger_add_key } from "#paraglide/messages/community_bots_trigger_add_key"
import { community_bots_trigger_allow } from "#paraglide/messages/community_bots_trigger_allow"
import { community_bots_trigger_allowing } from "#paraglide/messages/community_bots_trigger_allowing"
import { community_bots_trigger_categories_label } from "#paraglide/messages/community_bots_trigger_categories_label"
import { community_bots_trigger_connect_app } from "#paraglide/messages/community_bots_trigger_connect_app"
import { community_bots_trigger_connect_email } from "#paraglide/messages/community_bots_trigger_connect_email"
import { community_bots_trigger_connect_im } from "#paraglide/messages/community_bots_trigger_connect_im"
import { community_bots_trigger_connected } from "#paraglide/messages/community_bots_trigger_connected"
import { community_bots_trigger_status_enabled } from "#paraglide/messages/community_bots_trigger_status_enabled"
import { community_bots_trigger_connection_error } from "#paraglide/messages/community_bots_trigger_connection_error"
import { community_bots_trigger_empty_email } from "#paraglide/messages/community_bots_trigger_empty_email"
import { community_bots_trigger_empty_im } from "#paraglide/messages/community_bots_trigger_empty_im"
import { community_bots_trigger_empty_webhook } from "#paraglide/messages/community_bots_trigger_empty_webhook"
import { community_bots_trigger_enable_aria } from "#paraglide/messages/community_bots_trigger_enable_aria"
import { community_bots_trigger_history } from "#paraglide/messages/community_bots_trigger_history"
import { community_bots_trigger_history_error } from "#paraglide/messages/community_bots_trigger_history_error"
import { community_bots_trigger_history_loading } from "#paraglide/messages/community_bots_trigger_history_loading"
import { community_bots_trigger_limit_reached } from "#paraglide/messages/community_bots_trigger_limit_reached"
import { community_bots_trigger_pause_aria } from "#paraglide/messages/community_bots_trigger_pause_aria"
import { community_bots_trigger_qr_rescan } from "#paraglide/messages/community_bots_trigger_qr_rescan"
import { community_bots_trigger_recent_emails } from "#paraglide/messages/community_bots_trigger_recent_emails"
import { community_bots_trigger_recent_messages } from "#paraglide/messages/community_bots_trigger_recent_messages"
import { community_bots_trigger_recent_triggers } from "#paraglide/messages/community_bots_trigger_recent_triggers"
import { community_bots_trigger_refresh_history } from "#paraglide/messages/community_bots_trigger_refresh_history"
import { community_bots_trigger_reset_link } from "#paraglide/messages/community_bots_trigger_reset_link"
import { community_bots_trigger_scan_qr } from "#paraglide/messages/community_bots_trigger_scan_qr"
import { community_bots_trigger_send_test } from "#paraglide/messages/community_bots_trigger_send_test"
import { community_bots_trigger_sender_allowed } from "#paraglide/messages/community_bots_trigger_sender_allowed"
import { community_bots_email_signin_expired } from "#paraglide/messages/community_bots_email_signin_expired"
import {
  community_bots_trigger_status_finish_setup,
} from "#paraglide/messages/community_bots_trigger_status_finish_setup"
import { community_bots_trigger_status_offline } from "#paraglide/messages/community_bots_trigger_status_offline"
import {
  community_bots_trigger_status_pair_account,
} from "#paraglide/messages/community_bots_trigger_status_pair_account"
import { community_bots_trigger_status_scan } from "#paraglide/messages/community_bots_trigger_status_scan"
import { community_bots_triggers_apps_desc } from "#paraglide/messages/community_bots_triggers_apps_desc"
import { community_bots_triggers_email_desc } from "#paraglide/messages/community_bots_triggers_email_desc"
import { community_bots_triggers_im_desc } from "#paraglide/messages/community_bots_triggers_im_desc"
import { community_bots_triggers_tab_apps } from "#paraglide/messages/community_bots_triggers_tab_apps"
import { community_bots_triggers_tab_messaging } from "#paraglide/messages/community_bots_triggers_tab_messaging"
import { community_machines_action_reconnect } from "#paraglide/messages/community_machines_action_reconnect"
import { home_demo_edit } from "#paraglide/messages/home_demo_edit"
import { tools_audit_error } from "#paraglide/messages/tools_audit_error"
import type { ReactNode } from "react"
import {
  BOT_WEBHOOK_MAX_PER_BOT,
  type BotTriggerCategory,
  type BotWebhookDelivery,
  type BotWebhookProvider,
  type BotWebhookSummary,
} from "@alook/shared"
import {
  ChevronDown,
  KeyRound,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Smartphone,
  Trash2,
  UserPlus,
} from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsCount, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { getWebhookProviderLabel } from "@/lib/community/bots/webhook-provider-copy"
import { formatRelativeTime } from "@/lib/community/format-time"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { WebhookProviderIcon } from "./webhook-provider-icon"

const ACTION_BTN_CLASS = "gap-1.5"
const ACTION_ICON_CLASS = "size-11 text-muted-foreground hover:text-foreground sm:size-7"

const SILENT_DELIVERY_ERRORS = new Set([
  "event_filtered",
  "payload_filtered",
  "coalesced",
  "sender_not_allowed",
  "mention_required",
])

const DELIVERY_ERROR_GETTERS: ReadonlyMap<string, () => string> = new Map([
  ["machine_offline", () => m.community_bots_trigger_err_machine_offline()],
  ["bot_inactive", () => m.community_bots_trigger_err_bot_inactive()],
  ["bot_unbound", () => m.community_bots_trigger_err_bot_unbound()],
  ["pairing_code_expired", () => m.community_bots_trigger_err_pairing_expired()],
  ["session_expired", () => m.community_bots_trigger_err_session_expired()],
  ["invalid_credentials", () => m.community_bots_trigger_err_invalid_creds()],
])

const IGNORED_STATE_NOTE_GETTERS: ReadonlyMap<string, () => string> = new Map([
  ["mention_required", () => m.community_bots_trigger_note_mention_required()],
  ["payload_filtered", () => m.community_bots_trigger_note_payload_filtered()],
  ["coalesced", () => m.community_bots_trigger_note_coalesced()],
  ["event_filtered", () => m.community_bots_trigger_note_event_filtered()],
])

const STATUS_DOT_CLASS: Record<BotWebhookDelivery["status"], string> = {
  dispatched: "bg-status-online",
  failed: "bg-destructive",
  pending: "bg-warning",
  blocked: "bg-muted-foreground/45",
  ignored: "bg-muted-foreground/45",
}

const CONNECTION_STATUS_BADGE: Record<
  Exclude<BotWebhookSummary["connectionStatus"], "connected">,
  { readonly label: string; tone?: "warning" | "destructive" }
> = {
  paused: { get label() { return community_bots_local_triggers_status_paused() } },
  setup_required: { get label() { return community_bots_trigger_status_finish_setup() } },
  pairing_required: { get label() { return community_bots_trigger_status_pair_account() } },
  scan_required: { get label() { return community_bots_trigger_status_scan() } },
  session_expired: { get label() { return community_bots_email_signin_expired() }, tone: "warning" },
  machine_offline: { get label() { return community_bots_trigger_status_offline() }, tone: "warning" },
  error: { get label() { return tools_audit_error() }, tone: "destructive" },
}

export type TriggerStatusTone = "online" | "warning" | "destructive" | "muted"

export function getTriggerStatusBadge({
  category,
  enabled,
  connectionStatus,
}: {
  category: BotTriggerCategory
  enabled: boolean
  connectionStatus: BotWebhookSummary["connectionStatus"]
}): { label: string; tone: TriggerStatusTone } {
  if (!enabled || connectionStatus === "paused") {
    return { label: CONNECTION_STATUS_BADGE.paused.label, tone: "muted" }
  }
  if (connectionStatus === "connected") {
    return {
      label: category === "webhook"
        ? community_bots_trigger_status_enabled()
        : community_bots_trigger_connected(),
      tone: "online",
    }
  }
  const badge = CONNECTION_STATUS_BADGE[connectionStatus]
  return { label: badge.label, tone: badge.tone ?? "warning" }
}

export function formatDeliveryError(error: string | null): string | null {
  if (!error || SILENT_DELIVERY_ERRORS.has(error)) return null
  const getter = DELIVERY_ERROR_GETTERS.get(error)
  return getter ? getter() : m.community_bots_trigger_err_delivery_generic()
}

function isConnectionHandshake(delivery: Pick<BotWebhookDelivery, "status" | "eventType">): boolean {
  return delivery.status === "ignored" && (delivery.eventType === "ping" || delivery.eventType === "url_verification")
}

function triggerStateNote(
  delivery: Pick<BotTriggerDeliveryDisplayItem, "direction" | "status" | "eventType" | "lastError">,
  category?: BotTriggerCategory,
): string | null {
  if (delivery.direction === "outbound") {
    if (category === "email") {
      if (delivery.status === "pending") return m.community_bots_trigger_state_waiting_approval()
      return delivery.status === "failed"
        ? m.community_bots_trigger_state_send_failed()
        : m.community_social_email_status_sent()
    }
    return delivery.status === "failed"
      ? m.community_bots_trigger_state_reply_failed()
      : m.community_bots_trigger_state_replied()
  }
  if (isConnectionHandshake(delivery)) return community_bots_trigger_connected()
  if (delivery.status === "dispatched") return null
  if (delivery.status === "pending") {
    return delivery.lastError === "machine_offline"
      ? m.community_bots_trigger_state_queued_offline()
      : m.community_bots_trigger_state_queued()
  }
  if (delivery.status === "blocked") return m.community_bots_trigger_state_blocked()
  if (delivery.status === "ignored") {
    const noteGetter = delivery.lastError ? IGNORED_STATE_NOTE_GETTERS.get(delivery.lastError) : undefined
    return noteGetter ? noteGetter() : m.community_bots_trigger_state_skipped()
  }
  return m.community_shell_daemon_update_status_failed()
}

function triggerDotClass(delivery: Pick<BotWebhookDelivery, "direction" | "status" | "eventType">): string {
  if (delivery.direction === "outbound") {
    if (delivery.status === "pending") return "bg-warning"
    return delivery.status === "failed" ? "bg-destructive" : "bg-status-online"
  }
  return isConnectionHandshake(delivery) ? "bg-status-online" : STATUS_DOT_CLASS[delivery.status]
}

export type BotTriggerDisplayItem = Pick<
  BotWebhookSummary,
  "id" | "name" | "provider" | "category" | "transport" | "connectionStatus" | "enabled" | "allowedSenders" | "requireMentionInGroups" | "lastTriggeredAt"
> & Partial<
  Pick<
    BotWebhookSummary,
    | "botUsername"
    | "botAccountLabel"
    | "machineName"
    | "region"
    | "daemonLastError"
    | "accountEmail"
    | "folderOrLabel"
    | "outboundPolicy"
    | "replyMode"
    | "readScope"
  >
>

export type BotTriggerDeliveryDisplayItem = Pick<
  BotWebhookDelivery,
  "id" | "direction" | "status" | "eventType" | "summary" | "createdAt"
> & Partial<Pick<BotWebhookDelivery, "lastError" | "senderId" | "senderLabel" | "chatLabel">>

export function effectiveWebhookProvider(webhook: Pick<BotTriggerDisplayItem, "provider" | "region">): BotWebhookProvider {
  return webhook.provider === "feishu" && webhook.region === "global" ? "lark" : webhook.provider
}

function triggerSubtitle(webhook: BotTriggerDisplayItem): string {
  const parts: string[] = [getWebhookProviderLabel(effectiveWebhookProvider(webhook))]
  if (webhook.category === "im") {
    if (webhook.provider === "telegram" && webhook.botUsername) parts.push(`@${webhook.botUsername.replace(/^@/, "")}`)
    if (webhook.provider === "wechat") {
      parts.push(m.community_bots_trigger_subtitle_wechat_dm())
      if (webhook.botAccountLabel) parts.push(webhook.botAccountLabel)
      if (webhook.machineName) {
        parts.push(m.community_bots_trigger_subtitle_via_machine({ machine: webhook.machineName }))
      }
    } else {
      parts.push(
        webhook.requireMentionInGroups
          ? m.community_bots_trigger_subtitle_dm_mentions()
          : m.community_bots_trigger_subtitle_dm_groups(),
      )
    }
  } else if (webhook.category === "email") {
    if (webhook.accountEmail) parts.push(webhook.accountEmail)
    if (webhook.machineName) parts.push(m.community_bots_trigger_subtitle_via_machine({ machine: webhook.machineName }))
    if (webhook.replyMode === "draft_only") {
      parts.push(m.community_bots_email_reply_draft_label())
    } else if (webhook.replyMode === "read_only") {
      parts.push(m.community_bots_email_reply_readonly_label())
    } else if (webhook.outboundPolicy) {
      parts.push(
        webhook.outboundPolicy === "auto_send"
          ? m.community_bots_email_outbound_auto_label()
          : m.community_bots_email_trigger_outbound_ask(),
      )
    }
  }
  if (webhook.lastTriggeredAt) {
    const time = formatRelativeTime(webhook.lastTriggeredAt)
    parts.push(
      webhook.category === "im"
        ? m.community_bots_trigger_last_message({ time })
        : webhook.category === "email"
          ? m.community_bots_trigger_last_email({ time })
          : m.community_bots_trigger_last_triggered({ time }),
    )
  }
  return parts.join(" · ")
}

function TriggerStatusBadge({ webhook }: { webhook: BotTriggerDisplayItem }) {
  if (webhook.connectionStatus === "connected") {
    return webhook.category === "im" || webhook.category === "email" ? (
      <span
        aria-label={community_bots_trigger_connected()}
        title={community_bots_trigger_connected()}
        className="inline-block size-2 shrink-0 rounded-full bg-status-online"
      />
    ) : null
  }
  const badge = CONNECTION_STATUS_BADGE[webhook.connectionStatus]
  if (!badge.tone) return <Badge variant="outline">{badge.label}</Badge>
  const isWarning = badge.tone === "warning"
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs font-medium", isWarning ? "text-warning" : "text-destructive")}>
      <span aria-hidden="true" className={cn("inline-block size-1.5 rounded-full", isWarning ? "bg-warning" : "bg-destructive")} />
      <span>{badge.label}</span>
    </span>
  )
}

export function BotTriggerHistoryList<T extends BotTriggerDisplayItem = BotWebhookSummary>({
  webhook,
  deliveries,
  isLoading = false,
  isError = false,
  isRefreshing = false,
  allowingSenderKey = null,
  onRefresh,
  onAllowSender,
}: {
  webhook: T
  deliveries: readonly BotTriggerDeliveryDisplayItem[]
  isLoading?: boolean
  isError?: boolean
  isRefreshing?: boolean
  allowingSenderKey?: string | null
  onRefresh?: () => void
  onAllowSender?: (webhook: T, senderId: string) => void | Promise<void>
}) {
  const providerLabel = getWebhookProviderLabel(effectiveWebhookProvider(webhook))
  const isIm = webhook.category === "im"
  const isEmail = webhook.category === "email"

  return (
    <div className="space-y-3 rounded-lg bg-muted/40 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          {isIm
            ? community_bots_trigger_recent_messages()
            : isEmail
              ? community_bots_trigger_recent_emails()
              : community_bots_trigger_recent_triggers()}
        </span>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-sm"
          className="size-8 text-muted-foreground hover:text-foreground"
          tooltip={community_bots_trigger_refresh_history()}
          disabled={isRefreshing}
          onClick={() => { onRefresh?.() }}
        >
          <RefreshCw aria-hidden className={`size-3.5 ${isRefreshing ? "animate-spin motion-reduce:animate-none" : ""}`} />
        </IconButton>
      </div>
      {isLoading ? (
        <div className="space-y-2" aria-label={community_bots_trigger_history_loading()} role="status">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : isError ? (
        <div className="flex items-center justify-between gap-2 text-xs text-destructive">
          <span>{community_bots_trigger_history_error()}</span>
          <Button type="button" variant="ghost" size="sm" className="h-7" onClick={() => { onRefresh?.() }}>
            {common_action_retry()}
          </Button>
        </div>
      ) : deliveries.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {isIm
            ? community_bots_trigger_empty_im({ provider: providerLabel })
            : isEmail
              ? community_bots_trigger_empty_email()
              : community_bots_trigger_empty_webhook()}
        </p>
      ) : (
        <ul className="flex flex-col gap-4">
          {deliveries.map((delivery) => {
            const stateNote = triggerStateNote(delivery, webhook.category)
            const errorDetail = formatDeliveryError(delivery.lastError ?? null)
            const senderId = delivery.senderId?.trim() || null
            const isBlockedSender = (isIm || isEmail) && delivery.status === "blocked" && Boolean(senderId)
            const alreadyAllowed = isBlockedSender && webhook.allowedSenders.includes(senderId!)
            const allowingThis = senderId ? allowingSenderKey === `${webhook.id}:${senderId}` : false
            const actorHeader = [delivery.chatLabel, delivery.senderLabel].filter(Boolean).join(" · ")
            const showStatusRow = Boolean(stateNote || errorDetail || isBlockedSender || alreadyAllowed)
            const relativeTime = formatRelativeTime(delivery.createdAt)
            return (
              <li
                key={delivery.id}
                data-testid={tid.botWebhookDeliveryRow(delivery.id)}
                className="flex flex-col gap-1.5"
              >
                <div className="flex flex-col gap-0.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex min-w-0 items-center gap-1.5">
                      {!stateNote ? (
                        <span
                          aria-hidden="true"
                          className={cn("inline-block size-1.5 shrink-0 rounded-full", triggerDotClass(delivery))}
                        />
                      ) : null}
                      <span className="truncate font-medium text-foreground">
                        {actorHeader || relativeTime}
                      </span>
                    </div>
                    {actorHeader ? (
                      <time
                        dateTime={delivery.createdAt}
                        className="shrink-0 text-xs tabular-nums text-muted-foreground"
                      >
                        {relativeTime}
                      </time>
                    ) : null}
                  </div>
                  <p className="wrap-break-word text-xs leading-5 text-muted-foreground">{delivery.summary}</p>
                </div>

                {showStatusRow ? (
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      {stateNote ? (
                        <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                          <span
                            aria-hidden="true"
                            className={cn("inline-block size-1.5 shrink-0 rounded-full", triggerDotClass(delivery))}
                          />
                          <span className="truncate font-medium text-foreground/85">{stateNote}</span>
                        </span>
                      ) : null}
                      {errorDetail ? (
                        <p className="text-xs leading-5 text-muted-foreground">{errorDetail}</p>
                      ) : null}
                    </div>
                    {isBlockedSender && !alreadyAllowed && senderId ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 shrink-0 gap-1 px-2 text-xs text-foreground"
                        data-testid={tid.botImAllowSender(delivery.id)}
                        disabled={allowingThis}
                        onClick={() => { void onAllowSender?.(webhook, senderId) }}
                      >
                        <UserPlus className="size-3.5" aria-hidden />
                        <span>
                          {allowingThis ? community_bots_trigger_allowing() : community_bots_trigger_allow()}
                        </span>
                      </Button>
                    ) : alreadyAllowed ? (
                      <span className="shrink-0 text-xs text-status-online">
                        {community_bots_trigger_sender_allowed()}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

export type BotTriggerListActions<T extends BotTriggerDisplayItem = BotWebhookSummary> = {
  onTabChange?: (tab: BotTriggerCategory) => void
  onOpenCreate?: (category: BotTriggerCategory) => void
  onToggleEnabled?: (webhook: T, checked: boolean) => void | Promise<void>
  onSendTest?: (webhook: T) => void | Promise<void>
  onToggleDeliveries?: (webhookId: string) => void
  onEdit?: (webhook: T) => void
  onOpenPair?: (webhook: T) => void
  onOpenQr?: (webhook: T) => void
  onRotate?: (webhook: T) => void
  onDelete?: (webhook: T) => void
}

function TriggerRowIconAction({
  tooltip,
  ariaLabel,
  testId,
  destructive = false,
  onClick,
  icon: Icon,
}: {
  tooltip: string
  ariaLabel: string
  testId?: string
  destructive?: boolean
  onClick: () => void
  icon: typeof Pencil
}) {
  return (
    <IconButton
      type="button"
      variant="ghost"
      size="icon-sm"
      className={destructive ? "size-11 text-muted-foreground hover:text-destructive sm:size-7" : ACTION_ICON_CLASS}
      data-testid={testId}
      tooltip={tooltip}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      <Icon className="size-3.5" aria-hidden />
    </IconButton>
  )
}

export function BotTriggersListPanel<T extends BotTriggerDisplayItem = BotWebhookSummary>({
  botName,
  activeTab,
  imTriggers,
  emailTriggers = [],
  webhookTriggers,
  atLimit = false,
  expandedDeliveriesId = null,
  togglingWebhookId = null,
  testingWebhookId = null,
  emptyState,
  renderFilterBadges,
  renderHistory,
  actions,
}: {
  botName: string
  activeTab: BotTriggerCategory
  imTriggers: readonly T[]
  emailTriggers?: readonly T[]
  webhookTriggers: readonly T[]
  atLimit?: boolean
  expandedDeliveriesId?: string | null
  togglingWebhookId?: string | null
  testingWebhookId?: string | null
  emptyState?: ReactNode
  renderFilterBadges?: (webhook: T) => ReactNode
  renderHistory?: (webhook: T) => ReactNode
  actions?: BotTriggerListActions<T>
}) {
  const visibleTriggers =
    activeTab === "im" ? imTriggers : activeTab === "email" ? emailTriggers : webhookTriggers
  const categoryTabs: readonly [BotTriggerCategory, string, number, string][] = [
    [
      "im",
      community_bots_triggers_tab_messaging(),
      imTriggers.length,
      imTriggers.length === 1
        ? m.community_bots_trigger_tab_count_im_one({ count: imTriggers.length })
        : m.community_bots_trigger_tab_count_im_other({ count: imTriggers.length }),
    ],
    [
      "email",
      common_email(),
      emailTriggers.length,
      emailTriggers.length === 1
        ? m.community_bots_trigger_tab_count_email_one({ count: emailTriggers.length })
        : m.community_bots_trigger_tab_count_email_other({ count: emailTriggers.length }),
    ],
    [
      "webhook",
      community_bots_triggers_tab_apps(),
      webhookTriggers.length,
      webhookTriggers.length === 1
        ? m.community_bots_trigger_tab_count_app_one({ count: webhookTriggers.length })
        : m.community_bots_trigger_tab_count_app_other({ count: webhookTriggers.length }),
    ],
  ]

  return (
    <>
      <Tabs value={activeTab} onValueChange={(value) => actions?.onTabChange?.(value as BotTriggerCategory)}>
        <TabsList
          scrollable
          aria-label={community_bots_trigger_categories_label()}
        >
          {categoryTabs.map(([value, label, count, countAria]) => (
            <TabsTrigger
              key={value}
              value={value}
              data-testid={tid.botTriggersTab(value)}
            >
              <span className="inline-flex items-center gap-1 sm:gap-1.5">
                {label}
                {count > 0 ? (
                  <TabsCount aria-label={countAria}>
                    {count}
                  </TabsCount>
                ) : null}
              </span>
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {visibleTriggers.length === 0 ? (
        emptyState ?? null
      ) : (
        <>
          <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">
              {activeTab === "im"
                ? community_bots_triggers_im_desc({ botName })
                : activeTab === "email"
                  ? community_bots_triggers_email_desc({ botName })
                  : community_bots_triggers_apps_desc({ botName })}
            </p>
            <Button
              type="button"
              className="shrink-0 gap-1.5"
              data-testid={tid.botWebhooksCreateOpen}
              disabled={atLimit && activeTab !== "webhook"}
              title={
                atLimit && activeTab !== "webhook"
                  ? community_bots_trigger_limit_reached({ max: BOT_WEBHOOK_MAX_PER_BOT })
                  : undefined
              }
              onClick={() => actions?.onOpenCreate?.(activeTab)}
            >
              <Plus className="size-4" aria-hidden />
              <span>
                {activeTab === "im"
                  ? community_bots_trigger_connect_im()
                  : activeTab === "email"
                    ? community_bots_trigger_connect_email()
                    : community_bots_trigger_connect_app()}
              </span>
            </Button>
          </div>

          <ul className="space-y-6">
            {visibleTriggers.map((webhook) => {
              const isIm = webhook.category === "im"
              const isEmail = webhook.category === "email"
              const isWeChat = webhook.provider === "wechat"
              const canRotateLink = webhook.transport === "cloud_webhook" && webhook.provider !== "telegram"
              const historyExpanded = expandedDeliveriesId === webhook.id
              const testingThis = testingWebhookId === webhook.id
              const needsQr =
                isWeChat &&
                (webhook.connectionStatus === "scan_required" ||
                  webhook.connectionStatus === "session_expired" ||
                  webhook.connectionStatus === "error")
              const primaryAction = needsQr
                ? {
                    icon: Smartphone,
                    label:
                      webhook.connectionStatus === "scan_required"
                        ? community_bots_trigger_scan_qr()
                        : community_bots_trigger_qr_rescan(),
                    testId: tid.botImRescan(webhook.id),
                    onClick: () => actions?.onOpenQr?.(webhook),
                  }
                : isIm && !isWeChat && webhook.connectionStatus === "pairing_required"
                  ? {
                      icon: KeyRound,
                      label: community_bots_trigger_status_pair_account(),
                      testId: tid.botImPairOpen(webhook.id),
                      onClick: () => actions?.onOpenPair?.(webhook),
                    }
                  : isEmail &&
                    (webhook.connectionStatus === "setup_required" ||
                      webhook.connectionStatus === "session_expired" ||
                      webhook.connectionStatus === "error")
                    ? {
                        icon: KeyRound,
                        label:
                          webhook.connectionStatus === "setup_required"
                            ? agents_detail_cta_connect({
                                name: getWebhookProviderLabel(effectiveWebhookProvider(webhook)),
                              })
                            : community_machines_action_reconnect(),
                        testId: undefined,
                        onClick: () => actions?.onEdit?.(webhook),
                      }
                    : webhook.connectionStatus === "setup_required"
                      ? {
                          icon: KeyRound,
                          label: isIm
                            ? community_bots_trigger_status_finish_setup()
                            : community_bots_trigger_add_key(),
                          testId: undefined,
                          onClick: () => actions?.onEdit?.(webhook),
                        }
                      : null

              return (
                <li key={webhook.id} data-testid={tid.botWebhookCard(webhook.id)} className="space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <WebhookProviderIcon provider={webhook.provider} className="size-4 shrink-0" />
                        <h3 className="min-w-0 wrap-break-word text-sm font-medium text-foreground">{webhook.name}</h3>
                        <TriggerStatusBadge webhook={webhook} />
                      </div>
                      <p className="text-xs leading-5 text-muted-foreground">{triggerSubtitle(webhook)}</p>
                      {renderFilterBadges?.(webhook)}
                      {webhook.connectionStatus === "error" && webhook.daemonLastError ? (
                        <p className="text-xs leading-5 text-destructive">
                          {community_bots_trigger_connection_error()}
                        </p>
                      ) : null}
                    </div>
                    <Switch
                      data-testid={tid.botWebhookToggle(webhook.id)}
                      checked={webhook.enabled}
                      disabled={togglingWebhookId === webhook.id}
                      aria-label={
                        webhook.enabled
                          ? community_bots_trigger_pause_aria({ name: webhook.name })
                          : community_bots_trigger_enable_aria({ name: webhook.name })
                      }
                      onCheckedChange={(checked) => { void actions?.onToggleEnabled?.(webhook, checked) }}
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-1">
                    {primaryAction ? (
                      <Button type="button" variant="ghost" size="sm" className={cn(ACTION_BTN_CLASS, "text-foreground")} data-testid={primaryAction.testId} onClick={primaryAction.onClick}>
                        <primaryAction.icon className="size-3.5" aria-hidden />
                        {primaryAction.label}
                      </Button>
                    ) : null}
                    {!isIm && !isEmail ? (
                      <Button type="button" variant="ghost" size="sm" className={cn(ACTION_BTN_CLASS, "text-muted-foreground hover:text-foreground")} data-testid={tid.botWebhookTest(webhook.id)} disabled={testingThis} onClick={() => { void actions?.onSendTest?.(webhook) }}>
                        <Play className="size-3.5" aria-hidden />
                        <span>{testingThis ? auth_state_sending() : community_bots_trigger_send_test()}</span>
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={cn(
                        "gap-1",
                        historyExpanded ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                      )}
                      data-testid={tid.botWebhookDeliveriesToggle(webhook.id)}
                      aria-expanded={historyExpanded}
                      onClick={() => actions?.onToggleDeliveries?.(webhook.id)}
                    >
                      <ChevronDown
                        aria-hidden
                        className={cn("size-3.5 transition-transform duration-150", historyExpanded && "rotate-180")}
                      />
                      <span>{community_bots_trigger_history()}</span>
                    </Button>
                    <div className="ml-auto flex shrink-0 items-center gap-0.5">
                      <TriggerRowIconAction
                        tooltip={home_demo_edit()}
                        ariaLabel={m.community_bots_edit_title({ name: webhook.name })}
                        testId={tid.botWebhookEdit(webhook.id)}
                        icon={Pencil}
                        onClick={() => actions?.onEdit?.(webhook)}
                      />
                      {isWeChat && !needsQr ? (
                        <TriggerRowIconAction
                          tooltip={community_bots_trigger_qr_rescan()}
                          ariaLabel={m.community_bots_trigger_rescan_qr_aria({ name: webhook.name })}
                          icon={Smartphone}
                          onClick={() => actions?.onOpenQr?.(webhook)}
                        />
                      ) : canRotateLink ? (
                        <TriggerRowIconAction
                          tooltip={community_bots_trigger_reset_link()}
                          ariaLabel={m.community_bots_trigger_reset_link_aria({ name: webhook.name })}
                          testId={tid.botWebhookRotate(webhook.id)}
                          icon={RotateCcw}
                          onClick={() => actions?.onRotate?.(webhook)}
                        />
                      ) : null}
                      <TriggerRowIconAction
                        tooltip={community_bots_local_triggers_delete_action()}
                        ariaLabel={m.community_settings_automation_delete_aria({ name: webhook.name })}
                        testId={tid.botWebhookDelete(webhook.id)}
                        icon={Trash2}
                        destructive
                        onClick={() => actions?.onDelete?.(webhook)}
                      />
                    </div>
                  </div>

                  {historyExpanded ? renderHistory?.(webhook) : null}
                </li>
              )
            })}
          </ul>
        </>
      )}
    </>
  )
}
