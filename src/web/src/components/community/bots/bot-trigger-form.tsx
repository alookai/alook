"use client"

import * as m from "#paraglide/messages"
import { useMemo, type ComponentProps } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import {
  BOT_WEBHOOK_NAME_MAX_LENGTH, BOT_WEBHOOK_PROVIDER_META,
  BOT_WEBHOOK_SECRET_MAX_LENGTH, BotWebhookCreateSchema, BotWebhookUpdateSchema,
  defaultBotImAccessPolicy, isFeishuFamilyProvider, type BotImAccessPolicy,
  type BotWebhookCreateInput, type BotWebhookProvider,
  type BotWebhookSummary, type BotWebhookUpdateInput, type EmailConnectRequest,
} from "@alook/shared"
import { ChevronLeft } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { useSyncUnsavedDirty, useUnsavedCloseGuard } from "@/hooks/use-unsaved-close-guard"
import { getErrorMessage } from "@/lib/api/client"
import { getWebhookProviderCopy } from "@/lib/community/bots/webhook-provider-copy"
import { tid } from "@/lib/community/testids"
import { isAbortError } from "@/lib/errors"
import { cn } from "@/lib/utils"
import {
  DisclosureToggle, ImProviderCredentialFields, MonoInputField, SetupStepsList, TRIGGER_CONTROL_CLASS,
} from "./bot-trigger-shared"
import { effectiveWebhookProvider, getTriggerStatusBadge } from "./bot-triggers-list-panel"
import {
  BotWebhookFilterFields, createWebhookFilterDraft, isCoalesceDraftDirty,
  isPayloadFilterDraftDirty, isWebhookFilterDraftDirty, parseEventFilterInput, serializeWebhookFilterDraft,
} from "./bot-webhook-filter-fields"
import {
  BotEmailTriggerFields, PolicyRadioGroup, TriggerStatusHeader, createEmailTriggerDraft,
  isEmailTriggerDraftDirty, parseAllowedSendersInput, triggerStatusCardClass, validateEmailTriggerDraft,
  type EmailConnectionAuthType, type EmailConnectionState, type EmailGoogleAuthIntent,
} from "./bot-email-trigger-fields"
import { WebhookProviderIcon } from "./webhook-provider-icon"

const control = TRIGGER_CONTROL_CLASS
type ImCredsState = ComponentProps<typeof ImProviderCredentialFields>["values"]
const FEISHU_CRED_KEYS = [
  "feishuAppId", "feishuAppSecret", "feishuVerificationToken", "feishuEncryptKey",
] as const
const IM_CRED_TEST_IDS = {
  botToken: tid.botImBotTokenInput,
  signingSecret: tid.botWebhookExternalSecretInput,
  feishuAppId: tid.botImFeishuAppIdInput,
  feishuAppSecret: tid.botImFeishuAppSecretInput,
  feishuVerificationToken: tid.botImFeishuVerificationTokenInput,
  feishuEncryptKey: tid.botImFeishuEncryptKeyInput,
}

function validateNewImCreds(provider: BotWebhookProvider, creds: ImCredsState): string | null {
  if (provider === "telegram" && !creds.botToken) return m.community_bots_webhook_err_bot_token_req()
  if (isFeishuFamilyProvider(provider) && (!creds.feishuAppId || !creds.feishuAppSecret)) {
    return m.community_bots_webhook_err_feishu_creds_req()
  }
  if (provider === "slack") {
    if (!creds.signingSecret) return m.community_bots_webhook_err_slack_secret_req()
    if (!creds.botToken) return m.community_bots_webhook_err_slack_token_req()
  }
  return null
}

type TriggerFormSubmitProps =
  | {
      webhook?: undefined
      onSubmitCreate: (input: BotWebhookCreateInput, emailConnect?: EmailConnectRequest) => Promise<void>
    }
  | {
      webhook: BotWebhookSummary
      onSubmitUpdate: (
        webhookId: string, input: BotWebhookUpdateInput, emailConnect?: EmailConnectRequest,
      ) => Promise<void>
    }

export function BotTriggerForm({
  botName, provider, initialError = null, gmailOAuthEnabled = true, emailConnectionAuthType,
  emailConnectionState, defaultEmailFiltersOpen = false, liveStatus, onGmailGoogleAuth,
  pending, onDirtyChange, onChangeProvider, onCancel, ...submitProps
}: {
  botName: string
  provider: BotWebhookProvider
  initialError?: string | null
  gmailOAuthEnabled?: boolean
  emailConnectionAuthType?: EmailConnectionAuthType
  emailConnectionState?: EmailConnectionState
  defaultEmailFiltersOpen?: boolean
  liveStatus?: { connectionStatus: BotWebhookSummary["connectionStatus"]; enabled: boolean }
  onGmailGoogleAuth?: (intent: EmailGoogleAuthIntent, webhook?: BotWebhookSummary) => void
  pending: boolean
  onDirtyChange?: (dirty: boolean) => void
  onChangeProvider?: () => void
  onCancel: () => void
} & TriggerFormSubmitProps) {
  const { webhook } = submitProps
  const effectiveProvider = webhook ? effectiveWebhookProvider(webhook) : provider
  const meta = BOT_WEBHOOK_PROVIDER_META[effectiveProvider]
  const providerCopy = getWebhookProviderCopy(effectiveProvider)
  const isIm = meta.category === "im"
  const isEmail = meta.category === "email"
  const isWebhook = meta.category === "webhook"
  const isFeishuFamily = isFeishuFamilyProvider(effectiveProvider)
  const activeConnectionStatus = liveStatus?.connectionStatus ?? webhook?.connectionStatus ?? "connected"
  const activeEnabled = liveStatus?.enabled ?? webhook?.enabled ?? true
  const needsCreds = Boolean(
    webhook && ["error", "setup_required", "session_expired"].includes(activeConnectionStatus),
  )

  const initial = useMemo(() => ({
    name: webhook ? webhook.name : providerCopy.label,
    requireSecret: webhook?.hasSigningSecret ?? false,
    imCreds: {
      botToken: "", signingSecret: "", feishuAppId: webhook?.feishuAppId ?? "",
      feishuAppSecret: "", feishuVerificationToken: "", feishuEncryptKey: "",
    } as ImCredsState,
    accessPolicy: (webhook?.accessPolicy ?? defaultBotImAccessPolicy(effectiveProvider)) as BotImAccessPolicy,
    allowedSendersText: (webhook?.allowedSenders ?? []).join("\n"),
    requireMentionInGroups: webhook?.requireMentionInGroups ?? true,
    eventFilterText: (webhook?.eventFilter ?? []).join(", "),
    filterDraft: createWebhookFilterDraft(webhook),
    emailDraft: createEmailTriggerDraft(webhook),
  }), [effectiveProvider, providerCopy.label, webhook])

  const [form, setForm] = useAtom(useCreateAtom(initial))
  const [ui, setUi] = useAtom(useCreateAtom({
    useEmailAppPassword: emailConnectionAuthType === "app_password",
    editCredsOpen: needsCreds,
    moreOptionsOpen: false,
    error: initialError as string | null,
    pendingLeaveAction: null as "cancel" | "change-provider" | null,
  }))
  const patchForm = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) =>
    setForm((cur) => ({ ...cur, [key]: value }))
  const patchUi = <K extends keyof typeof ui>(key: K, value: (typeof ui)[K]) =>
    setUi((cur) => ({ ...cur, [key]: value }))
  const updateImCred = <K extends keyof ImCredsState>(field: K, value: string) =>
    setForm((cur) => ({ ...cur, imCreds: { ...cur.imCreds, [field]: value } }))

  const imCredKeys = Object.keys(initial.imCreds) as (keyof ImCredsState)[]
  const dirty = form.name !== initial.name || form.requireSecret !== initial.requireSecret
    || imCredKeys.some((k) => form.imCreds[k] !== initial.imCreds[k])
    || form.accessPolicy !== initial.accessPolicy || form.allowedSendersText !== initial.allowedSendersText
    || (isWebhook && (form.eventFilterText !== initial.eventFilterText
      || isWebhookFilterDraftDirty(form.filterDraft, initial.filterDraft)))
    || (isEmail && isEmailTriggerDraftDirty(form.emailDraft, initial.emailDraft))
    || form.requireMentionInGroups !== initial.requireMentionInGroups

  useSyncUnsavedDirty(dirty && !pending, onDirtyChange)

  const leaveGuard = useUnsavedCloseGuard({
    dirty, disabled: pending,
    onClose: () => {
      const action = ui.pendingLeaveAction
      patchUi("pendingLeaveAction", null)
      if (action === "change-provider" && onChangeProvider) onChangeProvider()
      else onCancel()
    },
  })

  const requestLeave = (action: "cancel" | "change-provider") => {
    const leave = action === "change-provider" ? onChangeProvider : onCancel
    if (!leave) return
    if (!dirty || pending) return leave()
    patchUi("pendingLeaveAction", action)
    leaveGuard.requestClose()
  }

  const resolvedEmailAuthType: EmailConnectionAuthType =
    emailConnectionAuthType ?? (webhook?.authType === "oauth" ? "google" : "app_password")
  const isUnconnectedEmailPlaceholder = Boolean(webhook && !webhook.accountEmail?.trim())
  const isEmailFirstConnect = isEmail && (!webhook || isUnconnectedEmailPlaceholder)
  const useAppPasswordFirstConnect = !gmailOAuthEnabled || ui.useEmailAppPassword
  const isEmailAlreadyConnected = Boolean(
    webhook && !isUnconnectedEmailPlaceholder
    && !["setup_required", "error", "session_expired"].includes(activeConnectionStatus),
  )

  const displayNameField = (
    <div className="space-y-1.5">
      <Label htmlFor="bot-webhook-name">{m.common_label_name()}</Label>
      <Input
        id="bot-webhook-name" data-testid={tid.botWebhookNameInput} className={control}
        value={form.name} onChange={(event) => patchForm("name", event.target.value)}
        maxLength={BOT_WEBHOOK_NAME_MAX_LENGTH} placeholder={providerCopy.defaultNamePlaceholder}
        autoComplete="off" required disabled={pending}
      />
    </div>
  )

  const imAccessPolicyGroup = (
    <PolicyRadioGroup<BotImAccessPolicy>
      label={m.community_bots_webhook_who_can_reach({ botName })} name="im-access-policy"
      value={form.accessPolicy} disabled={pending} testIdFor={tid.botImAccessPolicy}
      onChange={(v) => patchForm("accessPolicy", v)}
      options={[
        {
          value: "allowlist",
          label: m.community_bots_trigger_allowed_senders_only(),
          description: m.community_bots_webhook_allowlist_desc(),
        },
        {
          value: "anyone",
          warnWhenSelected: effectiveProvider !== "wechat",
          label: effectiveProvider === "wechat"
            ? m.community_bots_webhook_scanned_account()
            : m.community_bots_webhook_anyone(),
          description: effectiveProvider === "wechat"
            ? m.community_bots_webhook_scanned_account_desc()
            : m.community_bots_webhook_anyone_desc(),
        },
      ]}
    />
  )

  const imSendersCount = parseAllowedSendersInput(form.allowedSendersText).length
  const imSummary = form.accessPolicy === "anyone"
    ? (effectiveProvider === "wechat"
        ? m.community_bots_webhook_scanned_account()
        : m.community_bots_webhook_anyone())
    : imSendersCount > 0 ? m.community_bots_email_summary_senders_count({ count: imSendersCount })
      : m.community_bots_trigger_allowed_senders_only()

  const webhookEventCount = parseEventFilterInput(form.eventFilterText)?.length ?? 0
  const webhookRuleCount = form.filterDraft.payloadRules.length
  const webhookSummary = [
    webhookEventCount > 0 ? m.community_bots_trigger_summary_events_count({ count: webhookEventCount })
      : m.community_bots_trigger_summary_all_events(),
    ...(webhookRuleCount > 0
      ? [webhookRuleCount === 1
          ? m.community_bots_webhook_match_rule_one({ count: webhookRuleCount })
          : m.community_bots_webhook_match_rule_many({ count: webhookRuleCount })]
      : []),
  ].join(" · ")

  const hasImCredInputs =
    effectiveProvider === "telegram" || isFeishuFamily || effectiveProvider === "slack"
  const hasWebhookSecurityEdit =
    Boolean(webhook) && (meta.secretMode === "optional" || meta.secretMode === "external")
  const imCredFields = hasImCredInputs ? (
    <ImProviderCredentialFields
      provider={effectiveProvider as "telegram" | "feishu" | "lark" | "slack"}
      mode={webhook ? "card" : "sheet"} isEdit={Boolean(webhook)} disabled={pending} idPrefix="bot-im"
      hasOutboundCredentials={webhook?.hasOutboundCredentials} hasSigningSecret={webhook?.hasSigningSecret}
      testIds={IM_CRED_TEST_IDS} values={form.imCreds} onChange={updateImCred}
    />
  ) : null

  const webhookOptionalSecretField = (
    <div className="space-y-2">
      <Label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 sm:min-h-8">
        <span>{m.community_bots_webhook_protect_with_key()}</span>
        <Switch
          data-testid={tid.botWebhookRequireSecret} checked={form.requireSecret}
          onCheckedChange={(v) => patchForm("requireSecret", v)} disabled={pending}
        />
      </Label>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {form.requireSecret
          ? m.community_bots_webhook_key_required_hint()
          : webhook
            ? m.community_bots_webhook_link_only_edit_hint()
            : m.community_bots_webhook_link_only_new_hint()}
      </p>
    </div>
  )

  return (
    <>
      <form
        className="space-y-6"
        onSubmit={async (event) => {
          event.preventDefault()
          if (pending || (Boolean(webhook) && !dirty)) return
          patchUi("error", null)

          const creds = Object.fromEntries(imCredKeys.map((k) => [k, form.imCreds[k].trim()])) as ImCredsState
          const allowedSenders = isIm ? parseAllowedSendersInput(form.allowedSendersText) : undefined
          const eventFilter = isWebhook ? parseEventFilterInput(form.eventFilterText) : null
          const payloadFilterDirty = isWebhook && isPayloadFilterDraftDirty(form.filterDraft, initial.filterDraft)
          const coalesceDirty = isWebhook && isCoalesceDraftDirty(form.filterDraft, initial.filterDraft)
          const serializedFilters = isWebhook
            ? serializeWebhookFilterDraft(form.filterDraft, {
                validatePayload: !webhook || payloadFilterDirty, validateCoalesce: !webhook || coalesceDirty,
              })
            : ({ ok: true as const, payloadFilter: null, coalesce: null })
          if (!serializedFilters.ok) return patchUi("error", serializedFilters.error)

          const emailValidation = isEmail ? validateEmailTriggerDraft(form.emailDraft, {
            isEdit: Boolean(webhook),
            alreadyConnected: isEmailAlreadyConnected,
            isAppPasswordMode: isEmailFirstConnect
              ? useAppPasswordFirstConnect
              : resolvedEmailAuthType === "app_password",
            existingReplyMode: webhook?.replyMode ?? undefined,
          }) : null
          if (emailValidation && !emailValidation.ok) return patchUi("error", emailValidation.error)
          const emailFields = emailValidation?.ok ? emailValidation.fields : null
          const emailConnect = emailValidation?.ok ? emailValidation.connect : undefined

          if (!webhook && isIm) {
            const credError = validateNewImCreds(effectiveProvider, creds)
            if (credError) return patchUi("error", credError)
          }

          const credPatch: Record<string, string> = {}
          if ((meta.secretMode === "external" || effectiveProvider === "slack") && creds.signingSecret) {
            credPatch.signingSecret = creds.signingSecret
          }
          if ((effectiveProvider === "telegram" || effectiveProvider === "slack") && creds.botToken) {
            credPatch.botToken = creds.botToken
          }
          if (isFeishuFamily) {
            for (const k of FEISHU_CRED_KEYS) {
              if (creds[k]) credPatch[k] = creds[k]
            }
          }
          const commonFields = {
            name: form.name,
            ...(meta.secretMode === "optional" ? { requireSecret: form.requireSecret } : {}),
            ...(isIm ? {
              accessPolicy: form.accessPolicy, allowedSenders,
              ...(meta.supportsGroups ? { requireMentionInGroups: form.requireMentionInGroups } : {}),
            } : {}),
            ...(emailFields ?? {}),
            ...credPatch,
          }
          const isUpdate = Boolean(submitProps.webhook)
          const { payloadFilter, coalesce } = serializedFilters
          const filterFields = isUpdate
            ? {
                ...(isWebhook && form.eventFilterText !== initial.eventFilterText ? { eventFilter } : {}),
                ...(payloadFilterDirty ? { payloadFilter } : {}),
                ...(coalesceDirty ? { coalesce } : {}),
              }
            : {
                provider, instruction: "", eventFilter,
                ...(isWebhook && payloadFilter ? { payloadFilter } : {}),
                ...(isWebhook && coalesce ? { coalesce } : {}),
              }
          const parsed = (isUpdate ? BotWebhookUpdateSchema : BotWebhookCreateSchema).safeParse({
            ...commonFields, ...filterFields,
          })
          if (!parsed.success) {
            return patchUi("error", parsed.error.issues[0]?.message ?? m.community_bots_webhook_err_check_fields())
          }
          try {
            if (submitProps.webhook) {
              await submitProps.onSubmitUpdate(
                submitProps.webhook.id, parsed.data as BotWebhookUpdateInput, emailConnect,
              )
            } else {
              await submitProps.onSubmitCreate(parsed.data as BotWebhookCreateInput, emailConnect)
            }
            if (emailConnect) patchForm("emailDraft", { ...form.emailDraft, appPassword: "" })
          } catch (cause) {
            if (!isAbortError(cause)) {
              const fb = isUpdate
                ? m.community_bots_webhook_err_update_trigger()
                : m.community_bots_webhook_err_create_trigger()
              patchUi("error", getErrorMessage(cause, fb))
            }
          }
        }}
      >
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5">
            {!webhook && onChangeProvider ? (
              <IconButton
                type="button" variant="ghost" size="icon-sm" data-testid={tid.botWebhookChangeProvider}
                tooltip={m.community_bots_local_trigger_back_tooltip()}
                className="-ml-1.5 size-11 text-muted-foreground hover:text-foreground sm:size-7"
                onClick={() => requestLeave("change-provider")} disabled={pending}
              >
                <ChevronLeft className="size-4" aria-hidden />
              </IconButton>
            ) : webhook && isEmailFirstConnect && !useAppPasswordFirstConnect ? (
              <IconButton
                type="button" variant="ghost" size="icon-sm"
                tooltip={m.common_action_back()}
                className="-ml-1.5 size-11 text-muted-foreground hover:text-foreground sm:size-7"
                onClick={() => requestLeave("cancel")} disabled={pending}
              >
                <ChevronLeft className="size-4" aria-hidden />
              </IconButton>
            ) : null}
            <WebhookProviderIcon provider={effectiveProvider} className="size-5 shrink-0" />
            <h3 className="text-base leading-snug font-medium text-foreground">
              {webhook
                ? m.community_bots_edit_title({ name: providerCopy.label })
                : isIm || isEmail
                  ? m.agents_detail_cta_connect({ name: providerCopy.label })
                  : m.community_bots_webhook_new_provider({ provider: providerCopy.label })}
            </h3>
          </div>
          {!webhook && effectiveProvider === "wechat" ? (
            <p className="text-xs leading-relaxed text-muted-foreground">{m.community_bots_webhook_wechat_desc()}</p>
          ) : null}
        </div>

        {isEmail ? (
          <BotEmailTriggerFields
            botName={botName} draft={form.emailDraft} onChange={(next) => patchForm("emailDraft", next)}
            isEdit={Boolean(webhook)} alreadyConnected={isEmailAlreadyConnected}
            isUnconnectedPlaceholder={isUnconnectedEmailPlaceholder}
            disabled={pending} gmailOAuthEnabled={gmailOAuthEnabled}
            connectionAuthType={resolvedEmailAuthType}
            connectionStatus={activeConnectionStatus} enabled={activeEnabled}
            connectionState={emailConnectionState}
            useAppPasswordCreate={useAppPasswordFirstConnect}
            onUseAppPasswordCreateChange={(v) => patchUi("useEmailAppPassword", v)}
            defaultFiltersOpen={defaultEmailFiltersOpen} nameField={displayNameField}
            onConnectGoogle={onGmailGoogleAuth ? () => onGmailGoogleAuth("connect", webhook) : undefined}
            onReconnectGoogle={onGmailGoogleAuth ? () => onGmailGoogleAuth("reconnect", webhook) : undefined}
            onSwitchToGoogle={onGmailGoogleAuth ? () => onGmailGoogleAuth("upgrade", webhook) : undefined}
          />
        ) : webhook ? (() => {
          const statusBadge = getTriggerStatusBadge({
            category: meta.category, enabled: activeEnabled, connectionStatus: activeConnectionStatus,
          })
          return (
            <div
              data-slot="trigger-status-card"
              className={cn("rounded-xl px-3.5 py-3", triggerStatusCardClass(statusBadge.tone))}
            >
              <TriggerStatusHeader
                provider={effectiveProvider} title={webhook.name}
                statusLabel={statusBadge.label} tone={statusBadge.tone}
                meta={webhook.provider === "telegram" && webhook.botUsername ? (
                  <span className="text-xs leading-snug text-muted-foreground">
                    @{webhook.botUsername.replace(/^@/, "")}
                  </span>
                ) : undefined}
              />
              {hasImCredInputs || hasWebhookSecurityEdit ? (
                <div className="mt-1.5 flex flex-col gap-2">
                  <DisclosureToggle
                    open={ui.editCredsOpen} onToggle={() => patchUi("editCredsOpen", !ui.editCredsOpen)}
                    label={hasImCredInputs
                      ? m.community_bots_trigger_update_credentials()
                      : m.community_bots_trigger_connection_security()}
                    compact
                  />
                  {ui.editCredsOpen ? (
                    <div className={hasImCredInputs ? "space-y-3 pt-1" : "space-y-4 pt-1"}>
                      {hasImCredInputs ? imCredFields : meta.secretMode === "optional" ? webhookOptionalSecretField : (
                        <>
                          <MonoInputField
                            id="bot-webhook-edit-secret"
                            label={webhook.hasSigningSecret
                              ? m.community_bots_webhook_replace_key_label()
                              : m.community_bots_webhook_security_key_label()}
                            testId={tid.botWebhookExternalSecretInput} value={form.imCreds.signingSecret}
                            onChange={(value) => updateImCred("signingSecret", value)}
                            maxLength={BOT_WEBHOOK_SECRET_MAX_LENGTH}
                            placeholder={webhook.hasSigningSecret
                              ? m.community_bots_webhook_key_keep_ph() : providerCopy.secretPlaceholder}
                            disabled={pending} compact
                          />
                          <SetupStepsList label={providerCopy.label} steps={providerCopy.setupSteps} boxed />
                        </>
                      )}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          )
        })() : hasImCredInputs ? (
          <div className={effectiveProvider === "telegram" ? "space-y-3" : "space-y-4"}>{imCredFields}</div>
        ) : meta.secretMode === "optional" ? (
          webhookOptionalSecretField
        ) : isWebhook ? (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {meta.secretMode === "generated"
              ? m.community_bots_webhook_next_generated_hint({ provider: providerCopy.label })
              : m.community_bots_webhook_next_external_hint({ provider: providerCopy.label })}
          </p>
        ) : null}

        {isIm && webhook ? imAccessPolicyGroup : null}

        {isWebhook || isIm ? (
          <div className="flex flex-col gap-2">
            <DisclosureToggle
              open={ui.moreOptionsOpen} onToggle={() => patchUi("moreOptionsOpen", !ui.moreOptionsOpen)}
              label={isWebhook
                ? m.community_bots_trigger_filters_and_name() : m.community_bots_trigger_access_and_name()}
              summary={isWebhook ? webhookSummary : imSummary}
              testId={isWebhook ? tid.botWebhookEventFilterToggle : undefined}
            />
            {ui.moreOptionsOpen ? (
              <div className={isWebhook ? "space-y-5 pt-1" : "space-y-4 pt-1"}>
                {displayNameField}
                {isWebhook ? (
                  <BotWebhookFilterFields
                    provider={effectiveProvider} eventFilterText={form.eventFilterText}
                    onEventFilterChange={(v) => patchForm("eventFilterText", v)}
                    draft={form.filterDraft} onChange={(v) => patchForm("filterDraft", v)} disabled={pending}
                  />
                ) : (
                  <>
                    {!webhook ? imAccessPolicyGroup : null}
                    {form.accessPolicy === "allowlist" ? (
                      <div className="space-y-1.5">
                        <Label htmlFor="bot-im-allowed-senders" className="text-xs text-muted-foreground">
                          {m.community_bots_webhook_allowed_sender_ids()}
                        </Label>
                        <Textarea
                          id="bot-im-allowed-senders" data-testid={tid.botImAllowedSendersInput} rows={2}
                          value={form.allowedSendersText}
                          onChange={(e) => patchForm("allowedSendersText", e.target.value)}
                          placeholder={m.community_bots_webhook_allowed_sender_ids_placeholder()}
                          disabled={pending} className="font-mono text-xs"
                        />
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {m.community_bots_webhook_allowed_sender_ids_hint()}
                        </p>
                      </div>
                    ) : null}
                    {meta.supportsGroups ? (
                      <Label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 sm:min-h-8">
                        <span>{m.community_bots_webhook_require_mention()}</span>
                        <Switch
                          data-testid={tid.botImRequireMention} checked={form.requireMentionInGroups}
                          onCheckedChange={(v) => patchForm("requireMentionInGroups", v)} disabled={pending}
                        />
                      </Label>
                    ) : null}
                  </>
                )}
              </div>
            ) : null}
          </div>
        ) : null}

        {ui.error ? <p role="alert" className="text-sm text-destructive">{ui.error}</p> : null}

        {!(isEmailFirstConnect && !useAppPasswordFirstConnect) ? (
          <div className="flex justify-end gap-2">
            <Button
              type="button" variant="ghost"
              onClick={() => requestLeave("cancel")} disabled={pending}
            >
              {m.common_action_cancel()}
            </Button>
            <Button
              type="submit" data-testid={tid.botWebhookSubmit}
              disabled={pending || (Boolean(webhook) && !dirty)}
            >
              {pending ? m.community_settings_saving()
                : webhook ? m.community_settings_save_changes()
                  : effectiveProvider === "wechat" ? m.community_bots_webhook_continue_qr()
                    : isIm || isEmail ? m.agents_detail_cta_connect({ name: providerCopy.label })
                      : m.community_bots_trigger_create_link_cta()}
            </Button>
          </div>
        ) : null}
      </form>
      {dirty || leaveGuard.confirmOpen ? (
        <UnsavedChangesDialog
          open={leaveGuard.confirmOpen}
          onKeepEditing={() => {
            patchUi("pendingLeaveAction", null)
            leaveGuard.cancelDiscard()
          }}
          onDiscard={leaveGuard.confirmDiscard}
        />
      ) : null}
    </>
  )
}
