"use client"

import type { ReactNode } from "react"
import {
  BOT_WEBHOOK_MAX_PER_BOT,
  BOT_WEBHOOK_PROVIDER_META,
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
import { formatRelativeTime } from "@/lib/community/format-time"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { WebhookProviderIcon } from "./webhook-provider-icon"

const TRIGGER_LIST_CONTROL_CLASS = "h-11 sm:h-8"

export function formatDeliveryError(error: string | null): string | null {
  if (!error) return null
  switch (error) {
    case "machine_offline":
      return "Machine offline — queued until reconnect"
    case "bot_inactive":
      return "Bot is inactive"
    case "bot_unbound":
      return "Bot has no machine assigned"
    case "event_filtered":
    case "payload_filtered":
    case "coalesced":
    case "sender_not_allowed":
    case "mention_required":
      return null
    case "pairing_code_expired":
      return "Pairing code expired — refresh code to pair"
    case "session_expired":
      return "WeChat session expired — re-scan QR to reconnect"
    default:
      return error
  }
}

function isConnectionHandshake(delivery: Pick<BotWebhookDelivery, "status" | "eventType">): boolean {
  return (
    delivery.status === "ignored" &&
    (delivery.eventType === "ping" || delivery.eventType === "url_verification")
  )
}

function triggerStateNote(
  delivery: Pick<BotWebhookDelivery, "direction" | "status" | "eventType" | "lastError">,
): string | null {
  if (delivery.direction === "outbound") {
    return delivery.status === "failed" ? "Reply failed" : "Replied"
  }
  if (isConnectionHandshake(delivery)) return "Connected"
  switch (delivery.status) {
    case "dispatched":
      return null
    case "pending":
      return delivery.lastError === "machine_offline" ? "Queued · offline" : "Pending"
    case "blocked":
      return "Blocked · not allowed"
    case "ignored":
      if (delivery.lastError === "mention_required") return "Ignored · no @mention"
      if (delivery.lastError === "payload_filtered") return "Filtered · payload"
      if (delivery.lastError === "coalesced") return "Coalesced"
      return delivery.lastError === "event_filtered" ? "Filtered" : "Skipped"
    case "failed":
      return "Failed"
  }
}

function triggerDotClass(
  delivery: Pick<BotWebhookDelivery, "direction" | "status" | "eventType">,
): string {
  if (delivery.direction === "outbound") {
    return delivery.status === "failed" ? "bg-destructive" : "bg-status-online"
  }
  if (isConnectionHandshake(delivery)) return "bg-status-online"
  switch (delivery.status) {
    case "dispatched":
      return "bg-status-online"
    case "failed":
      return "bg-destructive"
    case "pending":
      return "bg-warning"
    case "blocked":
    case "ignored":
      return "bg-muted-foreground/50"
  }
}

export function effectiveWebhookProvider(
  webhook: Pick<BotWebhookSummary, "provider" | "region">,
): BotWebhookProvider {
  return webhook.provider === "feishu" && webhook.region === "global" ? "lark" : webhook.provider
}

function triggerSubtitle(webhook: BotWebhookSummary): string {
  const effectiveProvider = effectiveWebhookProvider(webhook)
  const meta = BOT_WEBHOOK_PROVIDER_META[effectiveProvider]
  if (webhook.category === "im") {
    const parts: string[] = [meta.label]
    if (webhook.provider === "telegram" && webhook.botUsername) {
      parts.push(`@${webhook.botUsername.replace(/^@/, "")}`)
    }
    if (webhook.provider === "wechat") {
      parts.push("1:1 DM only")
      if (webhook.botAccountLabel) parts.push(webhook.botAccountLabel)
      if (webhook.machineName) parts.push(`via ${webhook.machineName}`)
    } else {
      parts.push(webhook.requireMentionInGroups ? "DM & @mentions" : "DM & groups")
    }
    if (webhook.lastTriggeredAt) {
      parts.push(`Last message ${formatRelativeTime(webhook.lastTriggeredAt)}`)
    }
    return parts.join(" · ")
  }
  const parts: string[] = [meta.label]
  if (webhook.lastTriggeredAt) {
    parts.push(`Last triggered ${formatRelativeTime(webhook.lastTriggeredAt)}`)
  }
  return parts.join(" · ")
}

function StatusDotLabel({ tone, label }: { tone: "warning" | "destructive"; label: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs font-medium", tone === "warning" ? "text-warning" : "text-destructive")}>
      <span aria-hidden="true" className={cn("inline-block size-1.5 rounded-full", tone === "warning" ? "bg-warning" : "bg-destructive")} />
      <span>{label}</span>
    </span>
  )
}

function TriggerStatusBadge({ webhook }: { webhook: BotWebhookSummary }) {
  switch (webhook.connectionStatus) {
    case "connected":
      return webhook.category === "im" ? (
        <span
          aria-label="Connected"
          title="Connected"
          className="inline-block size-2 shrink-0 rounded-full bg-status-online"
        />
      ) : null
    case "paused":
      return <Badge variant="outline">Paused</Badge>
    case "setup_required":
      return <Badge variant="outline">Finish setup</Badge>
    case "pairing_required":
      return <Badge variant="outline">Pair account</Badge>
    case "scan_required":
      return <Badge variant="outline">Scan to connect</Badge>
    case "session_expired":
      return <StatusDotLabel tone="warning" label="Session expired" />
    case "machine_offline":
      return <StatusDotLabel tone="warning" label="Machine offline" />
    case "error":
      return <StatusDotLabel tone="destructive" label="Error" />
  }
}

export function BotTriggerHistoryList({
  webhook,
  deliveries,
  isLoading = false,
  isError = false,
  isRefreshing = false,
  allowingSenderKey = null,
  onRefresh,
  onAllowSender,
}: {
  webhook: BotWebhookSummary
  deliveries: readonly BotWebhookDelivery[]
  isLoading?: boolean
  isError?: boolean
  isRefreshing?: boolean
  allowingSenderKey?: string | null
  onRefresh?: () => void
  onAllowSender?: (webhook: BotWebhookSummary, senderId: string) => void | Promise<void>
}) {
  const meta = BOT_WEBHOOK_PROVIDER_META[effectiveWebhookProvider(webhook)]
  const isIm = webhook.category === "im"

  return (
    <div className="space-y-3 rounded-lg bg-muted/35 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          {isIm ? "Recent messages" : "Recent triggers"}
        </span>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-sm"
          className="size-8 text-muted-foreground hover:text-foreground"
          tooltip="Refresh history"
          disabled={isRefreshing}
          onClick={() => { onRefresh?.() }}
        >
          <RefreshCw
            aria-hidden
            className={`size-3.5 ${isRefreshing ? "animate-spin motion-reduce:animate-none" : ""}`}
          />
        </IconButton>
      </div>
      {isLoading ? (
        <div className="space-y-2" aria-label="Loading trigger history" role="status">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : isError ? (
        <div className="flex items-center justify-between gap-2 text-xs text-destructive">
          <span>Could not load trigger history.</span>
          <Button type="button" variant="ghost" size="sm" className="h-7" onClick={() => { onRefresh?.() }}>
            Retry
          </Button>
        </div>
      ) : deliveries.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {isIm
            ? `No messages yet. Message your bot in ${meta.label} to verify the connection.`
            : "No triggers yet. Click Send test to verify it works."}
        </p>
      ) : (
        <ul className="divide-y divide-border/50">
          {deliveries.map((delivery: BotWebhookDelivery) => {
            const stateNote = triggerStateNote(delivery)
            const errorDetail = formatDeliveryError(delivery.lastError)
            const senderId = delivery.senderId?.trim() || null
            const canAllow =
              isIm &&
              delivery.status === "blocked" &&
              Boolean(senderId) &&
              !webhook.allowedSenders.includes(senderId!)
            const alreadyAllowed =
              isIm &&
              delivery.status === "blocked" &&
              Boolean(senderId) &&
              webhook.allowedSenders.includes(senderId!)
            const allowingThis = senderId ? allowingSenderKey === `${webhook.id}:${senderId}` : false
            const actorHeader = [delivery.chatLabel, delivery.senderLabel].filter(Boolean).join(" · ")
            return (
              <li
                key={delivery.id}
                data-testid={tid.botWebhookDeliveryRow(delivery.id)}
                className="space-y-1 py-2 first:pt-0 last:pb-0"
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden="true"
                      className={cn("inline-block size-1.5 shrink-0 rounded-full", triggerDotClass(delivery))}
                    />
                    <span className="shrink-0 font-medium text-foreground">
                      {formatRelativeTime(delivery.createdAt)}
                    </span>
                    {stateNote ? (
                      <span className="truncate text-muted-foreground">{stateNote}</span>
                    ) : null}
                  </div>
                  {canAllow && senderId ? (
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
                      {allowingThis ? "Allowing…" : "Allow"}
                    </Button>
                  ) : alreadyAllowed ? (
                    <span className="shrink-0 text-xs text-status-online">Allowed</span>
                  ) : null}
                </div>
                {actorHeader ? (
                  <p className="truncate text-xs font-medium text-foreground/85">{actorHeader}</p>
                ) : null}
                <p className="wrap-break-word text-xs leading-5 text-muted-foreground">{delivery.summary}</p>
                {errorDetail ? (
                  <p className="text-xs text-muted-foreground">{errorDetail}</p>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

export function BotTriggersListPanel({
  botName,
  activeTab,
  onTabChange,
  imTriggers,
  webhookTriggers,
  atLimit = false,
  expandedDeliveriesId = null,
  togglingWebhookId = null,
  testingWebhookId = null,
  onOpenCreate,
  emptyState,
  renderFilterBadges,
  onToggleEnabled,
  onSendTest,
  onToggleDeliveries,
  onEdit,
  onOpenPair,
  onOpenQr,
  onRotate,
  onDelete,
  renderHistory,
}: {
  botName: string
  activeTab: BotTriggerCategory
  onTabChange: (tab: BotTriggerCategory) => void
  imTriggers: readonly BotWebhookSummary[]
  webhookTriggers: readonly BotWebhookSummary[]
  atLimit?: boolean
  expandedDeliveriesId?: string | null
  togglingWebhookId?: string | null
  testingWebhookId?: string | null
  onOpenCreate: (category: BotTriggerCategory) => void
  emptyState?: ReactNode
  renderFilterBadges?: (webhook: BotWebhookSummary) => ReactNode
  onToggleEnabled?: (webhook: BotWebhookSummary, checked: boolean) => void | Promise<void>
  onSendTest?: (webhook: BotWebhookSummary) => void | Promise<void>
  onToggleDeliveries?: (webhookId: string) => void
  onEdit?: (webhook: BotWebhookSummary) => void
  onOpenPair?: (webhook: BotWebhookSummary) => void
  onOpenQr?: (webhook: BotWebhookSummary) => void
  onRotate?: (webhook: BotWebhookSummary) => void
  onDelete?: (webhook: BotWebhookSummary) => void
  renderHistory?: (webhook: BotWebhookSummary) => ReactNode
}) {
  const visibleTriggers = activeTab === "im" ? imTriggers : webhookTriggers

  return (
    <>
      <Tabs
        value={activeTab}
        onValueChange={(value) => {
          onTabChange(value as BotTriggerCategory)
        }}
      >
        <TabsList aria-label="Trigger categories" className="w-fit scrollbar-none">
          <TabsTrigger value="im" data-testid={tid.botTriggersTab("im")}>
            <span className="inline-flex items-center gap-1.5">
              Messaging
              {imTriggers.length > 0 ? (
                <TabsCount
                  aria-label={`${imTriggers.length} messaging ${imTriggers.length === 1 ? "trigger" : "triggers"}`}
                >
                  {imTriggers.length}
                </TabsCount>
              ) : null}
            </span>
          </TabsTrigger>
          <TabsTrigger value="webhook" data-testid={tid.botTriggersTab("webhook")}>
            <span className="inline-flex items-center gap-1.5">
              Apps
              {webhookTriggers.length > 0 ? (
                <TabsCount
                  aria-label={`${webhookTriggers.length} app ${webhookTriggers.length === 1 ? "trigger" : "triggers"}`}
                >
                  {webhookTriggers.length}
                </TabsCount>
              ) : null}
            </span>
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {visibleTriggers.length === 0 ? (
        emptyState ?? null
      ) : (
        <>
          <div className="flex items-center justify-between gap-3">
            <p className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
              {activeTab === "im"
                ? `Chat with ${botName} from Telegram, Feishu, Slack, or WeChat.`
                : `Wake ${botName} from other apps — never posts to channels.`}
            </p>
            <Button
              type="button"
              className={`${TRIGGER_LIST_CONTROL_CLASS} shrink-0 gap-1.5`}
              data-testid={tid.botWebhooksCreateOpen}
              disabled={atLimit}
              title={atLimit ? `Maximum of ${BOT_WEBHOOK_MAX_PER_BOT} triggers per bot reached.` : undefined}
              onClick={() => onOpenCreate(activeTab)}
            >
              <Plus className="size-4" aria-hidden />
              {activeTab === "im" ? "Connect messaging" : "Connect an app"}
            </Button>
          </div>

          <ul className="divide-y divide-border/70">
            {visibleTriggers.map((webhook) => {
              const isIm = webhook.category === "im"
              const isWeChat = webhook.provider === "wechat"
              const canRotateLink =
                webhook.transport === "cloud_webhook" && webhook.provider !== "telegram"
              const historyExpanded = expandedDeliveriesId === webhook.id
              const toggling = togglingWebhookId === webhook.id
              const testingThis = testingWebhookId === webhook.id
              const needsSetup = webhook.connectionStatus === "setup_required"
              const needsPairing =
                isIm && !isWeChat && webhook.connectionStatus === "pairing_required"
              const needsQr =
                isWeChat &&
                (webhook.connectionStatus === "scan_required" ||
                  webhook.connectionStatus === "session_expired" ||
                  webhook.connectionStatus === "error")

              return (
                <li
                  key={webhook.id}
                  data-testid={tid.botWebhookCard(webhook.id)}
                  className="space-y-3 py-4 first:pt-0"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      <WebhookProviderIcon provider={webhook.provider} className="mt-0.5 size-4 shrink-0" />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="min-w-0 wrap-break-word text-sm font-medium text-foreground">
                            {webhook.name}
                          </h3>
                          <TriggerStatusBadge webhook={webhook} />
                        </div>
                        <p className="text-xs leading-5 text-muted-foreground">
                          {triggerSubtitle(webhook)}
                        </p>
                        {renderFilterBadges?.(webhook)}
                        {webhook.connectionStatus === "error" && webhook.daemonLastError ? (
                          <p className="text-xs leading-5 text-destructive">
                            {webhook.daemonLastError}
                          </p>
                        ) : null}
                      </div>
                    </div>
                    <Switch
                      data-testid={tid.botWebhookToggle(webhook.id)}
                      checked={webhook.enabled}
                      disabled={toggling}
                      aria-label={webhook.enabled ? `Pause ${webhook.name}` : `Enable ${webhook.name}`}
                      onCheckedChange={(checked) => { void onToggleEnabled?.(webhook, checked) }}
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-1">
                    {needsQr ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-11 gap-1.5 text-foreground sm:h-7"
                        data-testid={tid.botImRescan(webhook.id)}
                        onClick={() => onOpenQr?.(webhook)}
                      >
                        <Smartphone className="size-3.5" aria-hidden />
                        {webhook.connectionStatus === "scan_required" ? "Scan QR" : "Re-scan QR"}
                      </Button>
                    ) : needsPairing ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-11 gap-1.5 text-foreground sm:h-7"
                        data-testid={tid.botImPairOpen(webhook.id)}
                        onClick={() => onOpenPair?.(webhook)}
                      >
                        <KeyRound className="size-3.5" aria-hidden />
                        Pair account
                      </Button>
                    ) : needsSetup ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-11 gap-1.5 text-foreground sm:h-7"
                        onClick={() => onEdit?.(webhook)}
                      >
                        <KeyRound className="size-3.5" aria-hidden />
                        {isIm ? "Finish setup" : "Add key"}
                      </Button>
                    ) : null}

                    {!isIm ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-11 gap-1.5 text-muted-foreground hover:text-foreground sm:h-7"
                        data-testid={tid.botWebhookTest(webhook.id)}
                        disabled={testingThis}
                        onClick={() => { void onSendTest?.(webhook) }}
                      >
                        <Play className="size-3.5" aria-hidden />
                        {testingThis ? "Sending…" : "Send test"}
                      </Button>
                    ) : null}

                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={cn(
                        "h-11 gap-1 sm:h-7",
                        historyExpanded ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                      )}
                      data-testid={tid.botWebhookDeliveriesToggle(webhook.id)}
                      aria-expanded={historyExpanded}
                      onClick={() => onToggleDeliveries?.(webhook.id)}
                    >
                      <ChevronDown
                        aria-hidden
                        className={cn(
                          "size-3.5 transition-transform duration-150",
                          historyExpanded && "rotate-180",
                        )}
                      />
                      History
                    </Button>

                    <div className="ml-auto flex shrink-0 items-center gap-0.5">
                      <IconButton
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="size-11 text-muted-foreground hover:text-foreground sm:size-7"
                        data-testid={tid.botWebhookEdit(webhook.id)}
                        tooltip="Edit"
                        aria-label={`Edit ${webhook.name}`}
                        onClick={() => onEdit?.(webhook)}
                      >
                        <Pencil className="size-3.5" aria-hidden />
                      </IconButton>
                      {isWeChat && !needsQr ? (
                        <IconButton
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="size-11 text-muted-foreground hover:text-foreground sm:size-7"
                          tooltip="Re-scan QR"
                          aria-label={`Re-scan QR for ${webhook.name}`}
                          onClick={() => onOpenQr?.(webhook)}
                        >
                          <Smartphone className="size-3.5" aria-hidden />
                        </IconButton>
                      ) : canRotateLink ? (
                        <IconButton
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="size-11 text-muted-foreground hover:text-foreground sm:size-7"
                          data-testid={tid.botWebhookRotate(webhook.id)}
                          tooltip="Reset link"
                          aria-label={`Reset link for ${webhook.name}`}
                          onClick={() => onRotate?.(webhook)}
                        >
                          <RotateCcw className="size-3.5" aria-hidden />
                        </IconButton>
                      ) : null}
                      <IconButton
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="size-11 text-muted-foreground hover:text-destructive sm:size-7"
                        data-testid={tid.botWebhookDelete(webhook.id)}
                        tooltip="Delete"
                        aria-label={`Delete ${webhook.name}`}
                        onClick={() => onDelete?.(webhook)}
                      >
                        <Trash2 className="size-3.5" aria-hidden />
                      </IconButton>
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
