"use client"

import * as m from "#paraglide/messages"
import { useCallback, useRef } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import {
  BOT_WEBHOOK_MAX_PER_BOT, BOT_WEBHOOK_PROVIDER_META,
  type BotTriggerCategory, type BotWebhookProvider, type BotWebhookSummary,
} from "@alook/shared"
import { isTauri } from "@alook/shared/mode"
import { toast } from "sonner"
import { AgentAvatar } from "@/components/avatar"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Skeleton } from "@/components/ui/skeleton"
import {
  useBotWebhooks, useGmailOAuthSheetSync, type PendingGmailOAuthHandoff,
} from "@/hooks/community/use-bot-webhooks"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { getErrorMessage } from "@/lib/api/client"
import { tid } from "@/lib/community/testids"
import { ApiError, isAbortError } from "@/lib/errors"
import { openExternalLink } from "@/lib/external-link"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { CommunitySheet } from "../shell/community-sheet"
import { ImPairingPanel } from "./bot-im-pairing-panel"
import {
  CredentialsReveal, describeOneTimeSecrets, WeChatQrPanel, type RevealedCredentials,
} from "./bot-webhooks-reveal-panels"
import { BotLocalTriggerCreateCard } from "./bot-local-trigger-create-card"
import { BotTriggerForm } from "./bot-trigger-form"
import { BotTriggerHistoryPanel } from "./bot-trigger-history-panel"
import { BotTriggerProviderChooser } from "./bot-trigger-provider-chooser"
import { BotTriggersListPanel, formatDeliveryError } from "./bot-triggers-list-panel"
import { BotWebhookFilterBadges } from "./bot-webhook-filter-fields"
import { runEmailConnectSafely, type EmailGoogleAuthIntent } from "./bot-email-trigger-fields"

export type BotWebhooksSheetInitialView =
  | { kind: "list" }
  | { kind: "choose"; category: BotTriggerCategory }
  | { kind: "local" }
  | { kind: "create"; provider: BotWebhookProvider }
  | { kind: "edit"; webhook: BotWebhookSummary; initialError?: string; defaultFiltersOpen?: boolean }
  | { kind: "pair"; webhookId: string; fallbackWebhook: BotWebhookSummary }
  | { kind: "qr"; webhookId: string; fallbackWebhook: BotWebhookSummary }

type SheetView = BotWebhooksSheetInitialView
type DoneDialogState = { open: boolean; title: string; description: string; confirmLabel: string }
type ConfirmWebhookActionState = { open: boolean; kind: "rotate" | "delete"; webhook: BotWebhookSummary | null }

function describeWebhookConfirmAction(
  kind: "rotate" | "delete", target: BotWebhookSummary | null, botName: string,
): string {
  if (kind === "delete") {
    return target?.category === "im" ? m.community_bots_webhook_delete_im_desc({ botName })
      : target?.category === "email" ? m.community_bots_webhook_delete_email_desc({ botName })
        : m.community_bots_webhook_delete_link_desc()
  }
  if (!target) return ""
  const { secretMode } = BOT_WEBHOOK_PROVIDER_META[target.provider]
  if (secretMode === "generated" || (secretMode === "optional" && target.hasSigningSecret)) {
    return m.community_bots_webhook_rotate_both_desc()
  }
  return (secretMode === "external" || target.category === "im") && target.hasSigningSecret
    ? m.community_bots_webhooks_rotate_external_desc() : m.community_bots_webhook_rotate_link_desc()
}

const FALLBACK_WEB_ORIGIN = "https://alook.ai"

function resolveWebOrigin(): string {
  if (typeof window !== "undefined") {
    const { protocol, hostname, origin } = window.location
    if (
      (protocol === "http:" || protocol === "https:")
      && hostname !== "tauri.localhost" && !hostname.endsWith(".tauri.localhost")
    ) {
      return origin
    }
  }
  return FALLBACK_WEB_ORIGIN
}

const buildGmailOAuthStartUrl = (
  botId: string, webhookId: string, intent: EmailGoogleAuthIntent, returnTo: string,
) => `/api/community/email/oauth/start?${new URLSearchParams({ botId, webhookId, intent, returnTo })}`

type BotWebhooksSheetProps = {
  bot: { id: string; name: string; image?: string | null }
  open: boolean
  onOpenChange: (open: boolean) => void
  initialView?: BotWebhooksSheetInitialView
  pendingGmailOAuth?: PendingGmailOAuthHandoff | null
  onConsumeGmailOAuth?: () => void
}

export function BotWebhooksSheet(props: BotWebhooksSheetProps) {
  return <BotWebhooksSheetContent key={`${props.bot.id}:${props.open ? "open" : "closed"}`} {...props} />
}

function BotWebhooksSheetContent({
  bot, open, onOpenChange, initialView, pendingGmailOAuth, onConsumeGmailOAuth,
}: BotWebhooksSheetProps) {
  const [state, setState] = useAtom(useCreateAtom({
    selectedTab: null as BotTriggerCategory | null,
    view: (initialView ?? { kind: "list" }) as SheetView,
    revealed: null as RevealedCredentials | null,
    confirmDone: { open: false, ...describeOneTimeSecrets(true, false) } as DoneDialogState,
    expandedDeliveriesId: null as string | null,
    confirmAction: { open: false, kind: "delete", webhook: null } as ConfirmWebhookActionState,
    actionError: null as string | null,
    tauriOAuthNotice: false,
    oauthStarting: false,
    formDirty: false,
  }))
  const oauthStartingRef = useRef(false)
  const oauthPlaceholderIdRef = useRef<string | null>(null)
  const patch = <K extends keyof typeof state>(key: K, value: (typeof state)[K]) =>
    setState((cur) => (Object.is(cur[key], value) ? cur : { ...cur, [key]: value }))
  const handleFormDirtyChange = useCallback(
    (v: boolean) => setState((cur) => (cur.formDirty === v ? cur : { ...cur, formDirty: v })),
    [setState],
  )
  const {
    selectedTab, view, revealed, confirmDone, expandedDeliveriesId,
    confirmAction, actionError, tauriOAuthNotice, oauthStarting, formDirty,
  } = state

  const pollForPairing = view.kind === "pair" || Boolean(
    revealed && revealed.webhook.category === "im"
    && revealed.webhook.transport === "cloud_webhook" && revealed.webhook.accessPolicy === "allowlist",
  )
  const webhooksApi = useBotWebhooks(bot.id, open, { pollWhile: pollForPairing })

  useGmailOAuthSheetSync({
    botId: bot.id, open, pendingHandoff: pendingGmailOAuth, onConsumeHandoff: onConsumeGmailOAuth,
    onConnect: webhooksApi.connectEmail,
    onConnected: (accountEmail) => {
      oauthPlaceholderIdRef.current = null
      trackAnalyticsEvent({
        kind: "operation", name: "bot_triggers.gmail_oauth_complete",
        surface: "bot_triggers_sheet", target: "oauth", outcome: "ok",
      })
      setState((cur) => ({ ...cur, selectedTab: "email", view: { kind: "list" } }))
      toast.success(m.community_bots_webhook_toast_connected_name({ name: accountEmail }))
    },
    onError: (message) => {
      trackAnalyticsEvent({
        kind: "operation", name: "bot_triggers.gmail_oauth_complete",
        surface: "bot_triggers_sheet", target: "oauth", outcome: "error",
      })
      setState((cur) => ({ ...cur, selectedTab: "email", actionError: message }))
      toast.error(message)
    },
    onBfcacheRestore: () => {
      oauthStartingRef.current = false
      setState((cur) => (cur.oauthStarting ? { ...cur, oauthStarting: false } : cur))
    },
  })

  const imTriggers = webhooksApi.webhooks.filter((item) => item.category === "im")
  const emailTriggers = webhooksApi.webhooks.filter((item) => item.category === "email")
  const webhookTriggers = webhooksApi.webhooks.filter((item) => item.category === "webhook")
  const triggersByCategory = { im: imTriggers, email: emailTriggers, webhook: webhookTriggers }
  const activeTab: BotTriggerCategory =
    selectedTab ?? (
      imTriggers.length > 0 ? "im"
        : emailTriggers.length > 0 ? "email"
          : webhookTriggers.length > 0 ? "webhook" : "im"
    )
  const atLimit = webhooksApi.webhooks.length >= BOT_WEBHOOK_MAX_PER_BOT

  const runWebhookAction = async (fallbackMsg: string, action: () => Promise<void>, onError?: () => void) => {
    patch("actionError", null)
    try {
      await action()
    } catch (cause) {
      if (!isAbortError(cause)) {
        onError?.()
        patch("actionError", getErrorMessage(cause, fallbackMsg))
      }
    }
  }

  const handleGmailGoogleAuth = (intent: EmailGoogleAuthIntent, webhook?: BotWebhookSummary) => {
    if (!webhooksApi.gmailOAuthEnabled) return
    if (webhook && !webhook.enabled) {
      patch("actionError", m.community_bots_email_enable_before_connect())
      return
    }
    trackAnalyticsEvent({
      kind: "interaction", name: "bot_triggers.gmail_oauth_start",
      surface: "bot_triggers_sheet", target: intent,
    })
    if (isTauri()) {
      setState((cur) => ({ ...cur, actionError: null, tauriOAuthNotice: true }))
      void openExternalLink(`${resolveWebOrigin()}/c/me/bots`)
      return
    }
    if (oauthStartingRef.current) return
    oauthStartingRef.current = true
    patch("oauthStarting", true)
    void runWebhookAction(m.community_bots_webhook_err_create_trigger(), async () => {
      try {
        const reusablePlaceholderId = !webhook?.id
          ? (oauthPlaceholderIdRef.current
            ?? webhooksApi.webhooks.find(
              (item) => item.provider === "gmail" && item.enabled && !item.accountEmail?.trim(),
            )?.id)
          : undefined
        const targetId = webhook?.id ?? reusablePlaceholderId ?? (await webhooksApi.createWebhook({
          name: "Gmail", provider: "gmail", instruction: "",
        })).webhook.id
        if (!webhook?.id) oauthPlaceholderIdRef.current = targetId
        const returnTo = typeof window !== "undefined"
          ? `${window.location.pathname}${window.location.search}` : "/c/me/bots"
        if (typeof window !== "undefined") {
          window.location.assign(buildGmailOAuthStartUrl(bot.id, targetId, intent, returnTo))
        }
      } catch (err) {
        oauthStartingRef.current = false
        patch("oauthStarting", false)
        throw err
      }
    })
  }

  const openView = (next: SheetView) => {
    oauthPlaceholderIdRef.current = null
    setState((cur) => ({ ...cur, actionError: null, tauriOAuthNotice: false, view: next }))
  }
  const toList = () => {
    oauthPlaceholderIdRef.current = null
    setState((cur) => ({ ...cur, tauriOAuthNotice: false, view: { kind: "list" } }))
  }
  const openLocalTrigger = () => {
    trackAnalyticsEvent({
      kind: "interaction", name: "bot_triggers.local_option_open",
      surface: "bot_triggers_sheet", target: "local_trigger",
    })
    openView({ kind: "local" })
  }
  const returnToChooser = (category: BotTriggerCategory) =>
    setState((cur) => triggersByCategory[category].length === 0
      ? { ...cur, selectedTab: category, view: { kind: "list" } }
      : { ...cur, view: { kind: "choose", category } })
  const renderChooser = (category: BotTriggerCategory, canGoBack: boolean) => (
    <BotTriggerProviderChooser
      category={category} canGoBack={canGoBack} disabled={atLimit}
      disabledReason={atLimit ? m.community_bots_trigger_limit_reached({ max: BOT_WEBHOOK_MAX_PER_BOT }) : undefined}
      onSelect={(provider) => openView({ kind: "create", provider })}
      onSelectLocalTrigger={category === "webhook" ? openLocalTrigger : undefined}
      onCancel={toList}
    />
  )
  const openConfirm = (kind: "rotate" | "delete", webhook: BotWebhookSummary) =>
    setState((cur) => ({ ...cur, actionError: null, confirmAction: { open: true, kind, webhook } }))
  const closeConfirmDialog = () =>
    setState((cur) => ({ ...cur, confirmAction: { ...cur.confirmAction, open: false } }))
  const updateRevealedWebhook = (webhookId: string, webhook: BotWebhookSummary) =>
    setState((cur) => ({
      ...cur,
      revealed: cur.revealed?.webhook.id === webhookId ? { ...cur.revealed, webhook } : cur.revealed,
    }))

  const revealSecrets = (
    heading: string, res: { webhook: BotWebhookSummary; webhookUrl?: string; signingSecret?: string | null },
  ) => setState((cur) => ({
    ...cur, view: { kind: "list" }, confirmAction: { ...cur.confirmAction, open: false },
    revealed: { heading, webhook: res.webhook, webhookUrl: res.webhookUrl, signingSecret: res.signingSecret ?? null },
  }))

  const handleSendTest = (webhook: BotWebhookSummary) =>
    runWebhookAction(m.community_bots_webhook_err_send_test(), async () => {
      const { delivery } = await webhooksApi.testWebhook(webhook.id)
      if (delivery.status === "dispatched") {
        toast.success(m.community_bots_webhook_toast_test_sent({ name: bot.name }))
      } else if (delivery.status === "pending") {
        toast.success(m.community_bots_webhook_toast_test_queued({ name: bot.name }))
      } else {
        toast.error(formatDeliveryError(delivery.lastError) ?? m.community_bots_webhook_toast_wake_failed())
      }
      patch("expandedDeliveriesId", webhook.id)
    })

  const handleAllowSender = (webhook: BotWebhookSummary, senderId: string) =>
    runWebhookAction(m.community_bots_webhook_err_allow_sender(), async () => {
      await webhooksApi.allowSender(webhook.id, senderId)
      toast.success(m.community_bots_webhook_toast_sender_allowed())
    })

  const findLiveWebhook = (id: string, fallback: BotWebhookSummary) =>
    webhooksApi.webhooks.find((item) => item.id === id) ?? fallback
  const activeQrWebhook = view.kind === "qr" ? findLiveWebhook(view.webhookId, view.fallbackWebhook) : null
  const activePairWebhook = view.kind === "pair" ? findLiveWebhook(view.webhookId, view.fallbackWebhook) : null
  const liveEditWebhook = view.kind === "edit" ? findLiveWebhook(view.webhook.id, view.webhook) : null
  const liveRevealedWebhook = revealed ? findLiveWebhook(revealed.webhook.id, revealed.webhook) : null

  const handleRefreshPairingCode = async (webhookId: string) => {
    const updated = await webhooksApi.updateWebhook(webhookId, { regeneratePairingCode: true })
    updateRevealedWebhook(webhookId, updated.webhook)
  }

  const sheetDirty = formDirty && !webhooksApi.creating && !webhooksApi.updating && !webhooksApi.connectingEmail
  const confirmLoading = confirmAction.kind === "rotate" ? webhooksApi.updating : webhooksApi.deleting
  const targetName = confirmAction.webhook?.name ?? m.community_bots_webhook_default_name()

  return (
    <>
      <CommunitySheet
        open={open} dirty={sheetDirty}
        onOpenChange={(next) => {
          if (!next) {
            setState((cur) => ({
              ...cur, formDirty: false,
              confirmDone: { ...cur.confirmDone, open: false },
              confirmAction: { ...cur.confirmAction, open: false },
            }))
          }
          onOpenChange(next)
        }}
        title={m.home_demo_triggers()}
        description={
          <span className="flex min-w-0 items-center gap-2">
            <AgentAvatar name={bot.name} avatarUrl={bot.image} seed={bot.id} size={24} />
            <span className="min-w-0 truncate" title={bot.name}>{bot.name}</span>
          </span>
        }
        contentTestId={tid.botWebhooksSheet} bodyClassName="flex flex-col gap-6"
      >
        {revealed && liveRevealedWebhook ? (
          <CredentialsReveal
            key={`${revealed.webhook.id}:${revealed.heading}`} botName={bot.name} revealed={revealed}
            liveWebhook={liveRevealedWebhook} testing={webhooksApi.testingWebhookId === revealed.webhook.id}
            updating={webhooksApi.updating} onDirtyChange={handleFormDirtyChange}
            onSaveExternalSecret={async (webhookId, signingSecret) => {
              const updated = await webhooksApi.updateWebhook(webhookId, { signingSecret })
              updateRevealedWebhook(webhookId, updated.webhook)
              toast.success(m.community_bots_webhook_toast_key_saved())
            }}
            onRefreshPairingCode={handleRefreshPairingCode} onSendTest={handleSendTest}
            onRequestDone={(needsConfirm) => {
              if (!needsConfirm) return patch("revealed", null)
              patch("confirmDone", {
                open: true,
                ...describeOneTimeSecrets(Boolean(revealed.webhookUrl), Boolean(revealed.signingSecret)),
              })
            }}
          />
        ) : view.kind === "pair" && activePairWebhook ? (
          <ImPairingPanel
            key={`pair:${activePairWebhook.id}`} botName={bot.name} webhook={activePairWebhook}
            refreshing={webhooksApi.updating} onRefreshCode={handleRefreshPairingCode}
            onDone={toList}
          />
        ) : view.kind === "qr" && activeQrWebhook ? (
          <WeChatQrPanel
            key={`qr:${activeQrWebhook.id}`} botId={bot.id} webhook={activeQrWebhook}
            starting={webhooksApi.startingQrTriggerId === activeQrWebhook.id}
            onStartQr={async (triggerId) => { await webhooksApi.startImQr(triggerId) }}
            onBack={toList}
          />
        ) : view.kind === "choose" ? (
          renderChooser(view.category, true)
        ) : view.kind === "local" ? (
          <BotLocalTriggerCreateCard
            bot={bot} onBack={() => returnToChooser("webhook")} onCloseSheet={() => onOpenChange(false)}
          />
        ) : view.kind === "create" ? (
          <BotTriggerForm
            key={`create:${view.provider}`} botName={bot.name} provider={view.provider}
            gmailOAuthEnabled={webhooksApi.gmailOAuthEnabled}
            onGmailGoogleAuth={handleGmailGoogleAuth}
            pending={webhooksApi.creating || webhooksApi.connectingEmail || oauthStarting}
            onDirtyChange={handleFormDirtyChange}
            onChangeProvider={() => returnToChooser(BOT_WEBHOOK_PROVIDER_META[view.provider].category)}
            onCancel={toList}
            onSubmitCreate={async (input, emailConnect) => {
              const placeholderId = input.provider === "gmail" ? oauthPlaceholderIdRef.current : null
              const { provider: _provider, ...updateInput } = input
              const created = placeholderId
                ? await webhooksApi.updateWebhook(placeholderId, updateInput)
                : await webhooksApi.createWebhook(input)
              if (placeholderId) oauthPlaceholderIdRef.current = null
              const w = created.webhook
              patch("selectedTab", w.category)
              if (w.category === "email") {
                if (emailConnect) {
                  const res = await runEmailConnectSafely(
                    webhooksApi.connectEmail, w.id, emailConnect, m.community_bots_webhook_err_saved_verify_gmail(),
                  )
                  if (!res.ok) {
                    if (!res.aborted) {
                      patch("view", { kind: "edit", webhook: w, initialError: res.error })
                    }
                    return
                  }
                }
                toList()
                toast.success(m.community_bots_webhook_toast_connected_name({ name: w.name }))
                return
              }
              if (w.provider === "wechat") {
                patch("view", { kind: "qr", webhookId: w.id, fallbackWebhook: w })
                if (w.machineOnline !== false) void webhooksApi.startImQr(w.id).catch(() => undefined)
                return
              }
              if (w.provider === "telegram") {
                if (w.pairingCode) return patch("view", { kind: "pair", webhookId: w.id, fallbackWebhook: w })
                toList()
                const handle = w.botUsername ? `@${w.botUsername.replace(/^@/, "")}` : w.name
                toast.success(m.community_bots_webhook_toast_connected_as({ handle }))
              } else if (created.webhookUrl || created.signingSecret) {
                revealSecrets(m.community_bots_trigger_ready_title({ name: w.name }), created)
              } else {
                toList()
                toast.success(m.community_bots_webhook_toast_connected_name({ name: w.name }))
              }
            }}
          />
        ) : view.kind === "edit" && liveEditWebhook ? (
          <BotTriggerForm
            key={`edit:${view.webhook.id}`} botName={bot.name} provider={view.webhook.provider}
            webhook={view.webhook} initialError={view.initialError ?? null}
            gmailOAuthEnabled={webhooksApi.gmailOAuthEnabled}
            liveStatus={{ connectionStatus: liveEditWebhook.connectionStatus, enabled: liveEditWebhook.enabled }}
            defaultEmailFiltersOpen={view.defaultFiltersOpen}
            onGmailGoogleAuth={handleGmailGoogleAuth}
            pending={webhooksApi.updating || webhooksApi.connectingEmail || oauthStarting}
            onDirtyChange={handleFormDirtyChange} onCancel={toList}
            onSubmitUpdate={async (webhookId, input, emailConnect) => {
              const updated = await webhooksApi.updateWebhook(webhookId, input)
              if (emailConnect) {
                const fallback = m.community_bots_email_trigger_err_verify_password()
                const res = await runEmailConnectSafely(webhooksApi.connectEmail, webhookId, emailConnect, fallback)
                if (!res.ok) {
                  if (!res.aborted) throw new ApiError(res.error || fallback, 400)
                  return
                }
              }
              if (updated.webhook.provider !== "telegram" && (updated.webhookUrl || updated.signingSecret)) {
                revealSecrets(m.community_bots_webhook_key_created(), updated)
              } else {
                patch("view", { kind: "list" })
                toast.success(m.community_bots_webhook_toast_updated())
              }
            }}
          />
        ) : (
          <>
            {webhooksApi.isError ? (
              <ConversationResolutionErrorFrame
                as="div" source={webhooksApi.data ? "bot_webhooks_refresh" : "bot_webhooks"}
                error={webhooksApi.error}
                title={webhooksApi.data
                  ? m.community_bots_webhook_refresh_error() : m.community_bots_webhook_load_error()}
                retrying={webhooksApi.isFetching} onRetry={() => { void webhooksApi.refetch() }}
              />
            ) : null}

            {webhooksApi.connectingEmail ? (
              <p role="status" className="text-xs text-muted-foreground">{m.community_machines_state_connecting()}</p>
            ) : null}

            {webhooksApi.isPending && !webhooksApi.data ? (
              <div className="space-y-4" aria-label={m.community_bots_webhook_loading_triggers()} role="status">
                {[0, 1].map((i) => (
                  <div key={i} className="space-y-2 py-3">
                    <Skeleton className="h-5 w-40" />
                    <Skeleton className="h-4 w-56 max-w-full" />
                    <Skeleton className="h-8 w-48" />
                  </div>
                ))}
              </div>
            ) : !webhooksApi.isError || webhooksApi.data ? (
              <BotTriggersListPanel
                botName={bot.name} activeTab={activeTab}
                imTriggers={imTriggers} emailTriggers={emailTriggers} webhookTriggers={webhookTriggers}
                atLimit={atLimit} expandedDeliveriesId={expandedDeliveriesId}
                togglingWebhookId={webhooksApi.togglingWebhookId} testingWebhookId={webhooksApi.testingWebhookId}
                emptyState={renderChooser(activeTab, false)}
                renderFilterBadges={(w) => <BotWebhookFilterBadges webhook={w} />}
                renderHistory={(w) => (
                  <BotTriggerHistoryPanel
                    botId={bot.id} webhook={w}
                    allowingSenderKey={webhooksApi.allowingSenderKey} onAllowSender={handleAllowSender}
                  />
                )}
                actions={{
                  onTabChange: (next) => setState((cur) => ({ ...cur, actionError: null, selectedTab: next })),
                  onOpenCreate: (category) => openView({ kind: "choose", category }),
                  onToggleEnabled: (w, checked) =>
                    runWebhookAction(m.community_bots_webhook_err_toggle_status(), async () => {
                      await webhooksApi.updateWebhook(w.id, { enabled: checked })
                      toast.success(checked
                        ? m.community_bots_webhook_toast_enabled({ name: w.name })
                        : m.community_bots_webhook_toast_paused({ name: w.name }))
                    }),
                  onSendTest: handleSendTest,
                  onToggleDeliveries: (id) => patch("expandedDeliveriesId", expandedDeliveriesId === id ? null : id),
                  onEdit: (w) => openView({ kind: "edit", webhook: w }),
                  onOpenPair: (w) => {
                    openView({ kind: "pair", webhookId: w.id, fallbackWebhook: w })
                    if (!w.pairingCode) void handleRefreshPairingCode(w.id).catch(() => undefined)
                  },
                  onOpenQr: (w) => openView({ kind: "qr", webhookId: w.id, fallbackWebhook: w }),
                  onRotate: (w) => openConfirm("rotate", w),
                  onDelete: (w) => openConfirm("delete", w),
                }}
              />
            ) : null}
          </>
        )}
        {tauriOAuthNotice && !revealed && (view.kind === "create" || view.kind === "edit") ? (
          <p role="status" className="text-xs leading-relaxed text-muted-foreground">
            {m.community_bots_email_tauri_browser_notice()}
          </p>
        ) : null}
        {actionError && !revealed && (view.kind === "list" || view.kind === "create" || view.kind === "edit") ? (
          <p role="alert" className="text-sm text-destructive">{actionError}</p>
        ) : null}
      </CommunitySheet>

      <ConfirmDialog
        open={open && confirmDone.open}
        onOpenChange={(next) => patch("confirmDone", { ...confirmDone, open: next })}
        title={confirmDone.title} description={confirmDone.description}
        confirmLabel={confirmDone.confirmLabel} confirmVariant="default"
        onConfirm={() => {
          setState((cur) => ({ ...cur, confirmDone: { ...cur.confirmDone, open: false }, revealed: null }))
        }}
      />

      <ConfirmDialog
        open={open && confirmAction.open}
        onOpenChange={(next) => { if (!next && !confirmLoading) closeConfirmDialog() }}
        title={confirmAction.kind === "rotate"
          ? m.community_bots_webhook_reset_link_title({ name: targetName })
          : m.community_bots_webhook_delete_quoted_title({ name: targetName })}
        description={describeWebhookConfirmAction(confirmAction.kind, confirmAction.webhook, bot.name)}
        confirmLabel={confirmAction.kind === "rotate"
          ? m.community_bots_trigger_reset_link() : m.community_bots_local_triggers_delete_confirm()}
        loadingLabel={confirmAction.kind === "rotate"
          ? m.community_settings_computer_use_resetting() : m.community_bots_local_triggers_delete_loading()}
        confirmVariant="destructive" loading={confirmLoading}
        onConfirm={async () => {
          const target = confirmAction.webhook
          if (!target || confirmLoading) return
          const isRotate = confirmAction.kind === "rotate"
          const fb = isRotate
            ? m.community_bots_webhook_err_reset_link()
            : m.community_bots_webhook_err_delete_trigger()
          await runWebhookAction(fb, async () => {
            if (isRotate) {
              const rotated = await webhooksApi.updateWebhook(target.id, { rotateCredentials: true })
              revealSecrets(m.community_bots_webhook_link_reset(), rotated)
              return
            }
            await webhooksApi.deleteWebhook(target.id)
            setState((cur) => ({
              ...cur,
              expandedDeliveriesId: cur.expandedDeliveriesId === target.id ? null : cur.expandedDeliveriesId,
              confirmAction: { ...cur.confirmAction, open: false },
            }))
            toast.success(m.community_bots_webhook_toast_deleted({ name: target.name }))
          }, closeConfirmDialog)
        }}
      />
    </>
  )
}
