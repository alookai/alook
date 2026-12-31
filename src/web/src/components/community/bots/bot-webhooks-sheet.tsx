"use client"

import * as m from "#paraglide/messages"
import { useMemo, type ComponentProps } from "react"
import type { z } from "zod"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import {
  BOT_WEBHOOK_MAX_PER_BOT, BOT_WEBHOOK_NAME_MAX_LENGTH, BOT_WEBHOOK_PROVIDER_META,
  BOT_WEBHOOK_SECRET_MAX_LENGTH, BotWebhookCreateSchema, BotWebhookUpdateSchema,
  defaultBotImAccessPolicy, isFeishuFamilyProvider, type BotImAccessPolicy,
  type BotTriggerCategory, type BotWebhookCreateInput, type BotWebhookProvider,
  type BotWebhookSummary, type BotWebhookUpdateInput, type EmailConnectRequest,
} from "@alook/shared"
import { ChevronLeft } from "@/components/icons/lucide"
import { toast } from "sonner"
import { AgentAvatar } from "@/components/avatar"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { ConfirmDialog, UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { useBotWebhooks } from "@/hooks/community/use-bot-webhooks"
import { useSyncUnsavedDirty, useUnsavedCloseGuard } from "@/hooks/use-unsaved-close-guard"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { getErrorMessage } from "@/lib/api/client"
import { getWebhookProviderCopy } from "@/lib/community/bots/webhook-provider-copy"
import { tid } from "@/lib/community/testids"
import { ApiError, isAbortError } from "@/lib/errors"
import { cn } from "@/lib/utils"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { CommunitySheet } from "../shell/community-sheet"
import {
  DisclosureToggle, ImProviderCredentialFields, MonoInputField, SetupStepsList, TRIGGER_CONTROL_CLASS,
} from "./bot-trigger-shared"
import { ImPairingPanel } from "./bot-im-pairing-panel"
import {
  CredentialsReveal, describeOneTimeSecrets, WeChatQrPanel, type RevealedCredentials,
} from "./bot-webhooks-reveal-panels"
import { BotLocalTriggerCreateCard } from "./bot-local-trigger-create-card"
import { BotTriggerHistoryPanel } from "./bot-trigger-history-panel"
import { BotTriggerProviderChooser } from "./bot-trigger-provider-chooser"
import {
  BotTriggersListPanel, effectiveWebhookProvider, formatDeliveryError,
} from "./bot-triggers-list-panel"
import {
  BotWebhookFilterBadges, BotWebhookFilterFields, createWebhookFilterDraft, isCoalesceDraftDirty,
  isPayloadFilterDraftDirty, isWebhookFilterDraftDirty, parseEventFilterInput, serializeWebhookFilterDraft,
} from "./bot-webhook-filter-fields"
import {
  BotEmailTriggerFields, createEmailTriggerDraft, isEmailTriggerDraftDirty,
  parseAllowedSendersInput, runEmailConnectSafely, validateEmailTriggerDraft,
} from "./bot-email-trigger-fields"
import { WebhookProviderIcon } from "./webhook-provider-icon"

const control = TRIGGER_CONTROL_CLASS

type SheetView =
  | { kind: "list" }
  | { kind: "choose"; category: BotTriggerCategory }
  | { kind: "local" }
  | { kind: "create"; provider: BotWebhookProvider }
  | { kind: "edit"; webhook: BotWebhookSummary; initialError?: string }
  | { kind: "pair"; webhookId: string; fallbackWebhook: BotWebhookSummary }
  | { kind: "qr"; webhookId: string; fallbackWebhook: BotWebhookSummary }

type DoneDialogState = {
  open: boolean
  title: string
  description: string
  confirmLabel: string
}

type ConfirmWebhookActionState = {
  open: boolean
  kind: "rotate" | "delete"
  webhook: BotWebhookSummary | null
}

type ImCredsState = ComponentProps<typeof ImProviderCredentialFields>["values"]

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

function describeWebhookConfirmAction(
  kind: "rotate" | "delete",
  target: BotWebhookSummary | null,
  botName: string,
): string {
  if (kind === "delete") {
    if (target?.category === "im") return m.community_bots_webhook_delete_im_desc({ botName })
    if (target?.category === "email") return m.community_bots_webhook_delete_email_desc({ botName })
    return m.community_bots_webhook_delete_link_desc()
  }
  if (!target) return ""
  if (target.provider === "telegram") {
    return m.community_bots_webhook_rotate_telegram_desc()
  }
  const meta = BOT_WEBHOOK_PROVIDER_META[target.provider]
  if (meta.secretMode === "generated" || (meta.secretMode === "optional" && target.hasSigningSecret)) {
    return m.community_bots_webhook_rotate_both_desc()
  }
  if ((meta.secretMode === "external" || target.category === "im") && target.hasSigningSecret) {
    return m.community_bots_webhooks_rotate_external_desc()
  }
  return m.community_bots_webhook_rotate_link_desc()
}

type TriggerFormSubmitProps =
  | { webhook?: undefined; onSubmitCreate: (input: BotWebhookCreateInput, emailConnect?: EmailConnectRequest) => Promise<void> }
  | { webhook: BotWebhookSummary; onSubmitUpdate: (webhookId: string, input: BotWebhookUpdateInput, emailConnect?: EmailConnectRequest) => Promise<void> }

function TriggerForm({
  botName,
  provider,
  initialError = null,
  pending,
  onDirtyChange,
  onChangeProvider,
  onCancel,
  ...submitProps
}: {
  botName: string
  provider: BotWebhookProvider
  initialError?: string | null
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
  const defaultName = webhook ? webhook.name : provider === "generic" ? "" : providerCopy.label
  const initialRequireSecret = webhook?.hasSigningSecret ?? false
  const initialImCreds: ImCredsState = {
    botToken: "",
    signingSecret: "",
    feishuAppId: webhook?.feishuAppId ?? "",
    feishuAppSecret: "",
    feishuVerificationToken: "",
    feishuEncryptKey: "",
  }
  const initialAccessPolicy: BotImAccessPolicy = webhook?.accessPolicy ?? defaultBotImAccessPolicy(provider)
  const initialAllowedSendersText = (webhook?.allowedSenders ?? []).join("\n")
  const initialRequireMentionInGroups = webhook?.requireMentionInGroups ?? true
  const initialEventFilterText = (webhook?.eventFilter ?? []).join(", ")
  const initialFilterDraft = useMemo(() => createWebhookFilterDraft(webhook), [webhook])
  const initialEmailDraft = useMemo(() => createEmailTriggerDraft(webhook), [webhook])
  const hasInitialFilterConfig =
    initialEventFilterText.length > 0 ||
    initialFilterDraft.payloadRules.length > 0 ||
    initialFilterDraft.coalesceWindowSec.length > 0

  const [name, setName] = useAtom(useCreateAtom(defaultName))
  const [requireSecret, setRequireSecret] = useAtom(useCreateAtom(initialRequireSecret))
  const [imCreds, setImCreds] = useAtom(useCreateAtom(initialImCreds))
  const [accessPolicy, setAccessPolicy] = useAtom(useCreateAtom<BotImAccessPolicy>(initialAccessPolicy))
  const [allowedSendersText, setAllowedSendersText] = useAtom(useCreateAtom(initialAllowedSendersText))
  const [eventFilterText, setEventFilterText] = useAtom(useCreateAtom(initialEventFilterText))
  const [filterDraft, setFilterDraft] = useAtom(useCreateAtom(initialFilterDraft))
  const [emailDraft, setEmailDraft] = useAtom(useCreateAtom(initialEmailDraft))
  const [allowedSendersOpen, setAllowedSendersOpen] = useAtom(useCreateAtom(Boolean(initialAllowedSendersText.trim())))
  const [eventFilterOpen, setEventFilterOpen] = useAtom(useCreateAtom(isWebhook && hasInitialFilterConfig))
  const [requireMentionInGroups, setRequireMentionInGroups] = useAtom(useCreateAtom(initialRequireMentionInGroups))
  const [error, setError] = useAtom(useCreateAtom<string | null>(initialError))
  const [pendingLeaveAction, setPendingLeaveAction] = useAtom(useCreateAtom<"cancel" | "change-provider" | null>(null))

  const updateImCred = <K extends keyof ImCredsState>(field: K, value: string) => {
    setImCreds((cur) => ({ ...cur, [field]: value }))
  }

  const imCredKeys = Object.keys(initialImCreds) as (keyof ImCredsState)[]
  const dirty =
    name !== defaultName ||
    requireSecret !== initialRequireSecret ||
    imCredKeys.some((key) => imCreds[key] !== initialImCreds[key]) ||
    accessPolicy !== initialAccessPolicy ||
    allowedSendersText !== initialAllowedSendersText ||
    (isWebhook && eventFilterText !== initialEventFilterText) ||
    (isWebhook && isWebhookFilterDraftDirty(filterDraft, initialFilterDraft)) ||
    (isEmail && isEmailTriggerDraftDirty(emailDraft, initialEmailDraft)) ||
    requireMentionInGroups !== initialRequireMentionInGroups

  useSyncUnsavedDirty(dirty && !pending, onDirtyChange)

  const leaveGuard = useUnsavedCloseGuard({
    dirty,
    disabled: pending,
    onClose: () => {
      const action = pendingLeaveAction
      setPendingLeaveAction(null)
      if (action === "change-provider" && onChangeProvider) onChangeProvider()
      else onCancel()
    },
  })

  const requestLeave = (action: "cancel" | "change-provider") => {
    const leave = action === "change-provider" ? onChangeProvider : onCancel
    if (!leave) return
    if (!dirty || pending) {
      leave()
      return
    }
    setPendingLeaveAction(action)
    leaveGuard.requestClose()
  }

  return (
    <>
      <form
        className="space-y-6"
        onSubmit={async (event) => {
          event.preventDefault()
          if (pending || (Boolean(webhook) && !dirty)) return
          setError(null)

          const creds = Object.fromEntries(
            imCredKeys.map((key) => [key, imCreds[key].trim()]),
          ) as ImCredsState
          const allowedSenders = isIm ? parseAllowedSendersInput(allowedSendersText) : undefined
          const eventFilter = isWebhook ? parseEventFilterInput(eventFilterText) : null
          const payloadFilterDirty = isWebhook && isPayloadFilterDraftDirty(filterDraft, initialFilterDraft)
          const coalesceDirty = isWebhook && isCoalesceDraftDirty(filterDraft, initialFilterDraft)
          const serializedFilters = isWebhook
            ? serializeWebhookFilterDraft(filterDraft, {
                validatePayload: !webhook || payloadFilterDirty,
                validateCoalesce: !webhook || coalesceDirty,
              })
            : ({ ok: true as const, payloadFilter: null, coalesce: null })
          if (!serializedFilters.ok) {
            setError(serializedFilters.error)
            return
          }

          const emailValidation = isEmail
            ? validateEmailTriggerDraft(emailDraft, {
                isEdit: Boolean(webhook),
                alreadyConnected: webhook?.connectionStatus === "connected",
              })
            : null
          if (emailValidation && !emailValidation.ok) {
            setError(emailValidation.error)
            return
          }
          const emailFields = emailValidation?.ok ? emailValidation.fields : null
          const emailConnect = emailValidation?.ok ? emailValidation.connect : undefined

          if (!webhook && isIm) {
            const credError = validateNewImCreds(provider, creds)
            if (credError) {
              setError(credError)
              return
            }
          }

          const commonFields = {
            name,
            ...(meta.secretMode === "optional" ? { requireSecret } : {}),
            ...(isFeishuFamily && creds.feishuVerificationToken ? { feishuVerificationToken: creds.feishuVerificationToken } : {}),
            ...(isFeishuFamily && creds.feishuEncryptKey ? { feishuEncryptKey: creds.feishuEncryptKey } : {}),
            ...(isIm ? { accessPolicy, allowedSenders, ...(meta.supportsGroups ? { requireMentionInGroups } : {}) } : {}),
            ...(emailFields ?? {}),
          }

          async function submitParsedPayload<T>(
            schema: z.ZodType<T>,
            payload: unknown,
            submit: (data: T) => Promise<void>,
            fallbackError: string,
          ) {
            const parsed = schema.safeParse(payload)
            if (!parsed.success) {
              setError(parsed.error.issues[0]?.message ?? m.community_bots_webhook_err_check_fields())
              return
            }
            try {
              await submit(parsed.data)
              if (emailConnect) setEmailDraft((cur) => ({ ...cur, appPassword: "" }))
            } catch (cause) {
              if (!isAbortError(cause)) setError(getErrorMessage(cause, fallbackError))
            }
          }

          if (submitProps.webhook) {
            const { webhook: editWebhook, onSubmitUpdate } = submitProps
            await submitParsedPayload(
              BotWebhookUpdateSchema,
              {
                ...commonFields,
                ...(isWebhook && eventFilterText !== initialEventFilterText ? { eventFilter } : {}),
                ...(payloadFilterDirty ? { payloadFilter: serializedFilters.payloadFilter } : {}),
                ...(coalesceDirty ? { coalesce: serializedFilters.coalesce } : {}),
                ...((meta.secretMode === "external" || provider === "slack") && creds.signingSecret ? { signingSecret: creds.signingSecret } : {}),
                ...((provider === "telegram" || provider === "slack") && creds.botToken ? { botToken: creds.botToken } : {}),
                ...(isFeishuFamily && creds.feishuAppId ? { feishuAppId: creds.feishuAppId } : {}),
                ...(isFeishuFamily && creds.feishuAppSecret ? { feishuAppSecret: creds.feishuAppSecret } : {}),
              },
              (data) => onSubmitUpdate(editWebhook.id, data, emailConnect),
              m.community_bots_webhook_err_update_trigger(),
            )
            return
          }

          const { onSubmitCreate } = submitProps
          await submitParsedPayload(
            BotWebhookCreateSchema,
            {
              ...commonFields,
              provider,
              instruction: "",
              eventFilter,
              ...(isWebhook && serializedFilters.payloadFilter ? { payloadFilter: serializedFilters.payloadFilter } : {}),
              ...(isWebhook && serializedFilters.coalesce ? { coalesce: serializedFilters.coalesce } : {}),
              ...(provider === "slack" ? { signingSecret: creds.signingSecret, botToken: creds.botToken } : {}),
              ...(provider === "telegram" ? { botToken: creds.botToken } : {}),
              ...(isFeishuFamily ? { feishuAppId: creds.feishuAppId, feishuAppSecret: creds.feishuAppSecret } : {}),
            },
            (data) => onSubmitCreate(data, emailConnect),
            m.community_bots_webhook_err_create_trigger(),
          )
        }}
      >
      <div className="space-y-2">
        <div className="flex items-center gap-1.5">
          {!webhook && onChangeProvider ? (
            <IconButton
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid={tid.botWebhookChangeProvider}
              tooltip={m.community_bots_local_trigger_back_tooltip()}
              className="-ml-1.5 size-11 text-muted-foreground hover:text-foreground sm:size-7"
              onClick={() => requestLeave("change-provider")}
              disabled={pending}
            >
              <ChevronLeft className="size-4" aria-hidden />
            </IconButton>
          ) : null}
          <WebhookProviderIcon provider={provider} className="size-5 shrink-0" />
          <h3 className="text-base font-medium">
            {webhook
              ? m.community_bots_edit_title({ name: providerCopy.label })
              : isIm || isEmail
                ? m.agents_detail_cta_connect({ name: providerCopy.label })
                : m.community_bots_webhook_new_provider({ provider: providerCopy.label })}
          </h3>
        </div>
        <p className="text-xs leading-5 text-muted-foreground">
          {provider === "wechat"
            ? m.community_bots_webhook_wechat_desc()
            : isEmail
              ? m.community_bots_webhook_email_desc()
              : providerCopy.shortDescription}
        </p>
      </div>

      <div className="space-y-2">
        <Label htmlFor="bot-webhook-name">{m.common_label_name()}</Label>
        <Input
          id="bot-webhook-name"
          data-testid={tid.botWebhookNameInput}
          className={control}
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={BOT_WEBHOOK_NAME_MAX_LENGTH}
          placeholder={providerCopy.defaultNamePlaceholder}
          autoComplete="off"
          required
          disabled={pending}
        />
      </div>

      {provider === "telegram" || isFeishuFamilyProvider(provider) || provider === "slack" ? (
        <div className={provider === "telegram" ? "space-y-3" : "space-y-4"}>
          <ImProviderCredentialFields
            provider={provider}
            mode="sheet"
            isEdit={Boolean(webhook)}
            disabled={pending}
            idPrefix="bot-im"
            hasOutboundCredentials={webhook?.hasOutboundCredentials}
            hasSigningSecret={webhook?.hasSigningSecret}
            testIds={{
              botToken: tid.botImBotTokenInput,
              signingSecret: tid.botWebhookExternalSecretInput,
              feishuAppId: tid.botImFeishuAppIdInput,
              feishuAppSecret: tid.botImFeishuAppSecretInput,
              feishuVerificationToken: tid.botImFeishuVerificationTokenInput,
              feishuEncryptKey: tid.botImFeishuEncryptKeyInput,
            }}
            values={imCreds}
            onChange={updateImCred}
          />
        </div>
      ) : provider === "wechat" ? null : isEmail ? (
        <BotEmailTriggerFields
          botName={botName}
          draft={emailDraft}
          onChange={setEmailDraft}
          isEdit={Boolean(webhook)}
          alreadyConnected={webhook?.connectionStatus === "connected"}
          disabled={pending}
        />
      ) : meta.secretMode === "optional" ? (
        <div className="space-y-2">
          <Label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 sm:min-h-8">
            <span>{m.community_bots_webhook_protect_with_key()}</span>
            <Switch
              data-testid={tid.botWebhookRequireSecret}
              checked={requireSecret}
              onCheckedChange={setRequireSecret}
              disabled={pending}
            />
          </Label>
          <p className="text-xs leading-5 text-muted-foreground">
            {requireSecret
              ? m.community_bots_webhook_key_required_hint()
              : webhook
                ? m.community_bots_webhook_link_only_edit_hint()
                : m.community_bots_webhook_link_only_new_hint()}
          </p>
        </div>
      ) : meta.secretMode === "external" && webhook ? (
        <div className="space-y-4">
          <MonoInputField
            id="bot-webhook-edit-secret"
            label={
              webhook.hasSigningSecret
                ? m.community_bots_webhook_replace_key_label()
                : m.community_bots_webhook_security_key_label()
            }
            testId={tid.botWebhookExternalSecretInput}
            value={imCreds.signingSecret}
            onChange={(value) => updateImCred("signingSecret", value)}
            maxLength={BOT_WEBHOOK_SECRET_MAX_LENGTH}
            placeholder={
              webhook.hasSigningSecret
                ? m.community_bots_webhook_key_keep_ph()
                : providerCopy.secretPlaceholder
            }
            disabled={pending}
          />
          <SetupStepsList label={providerCopy.label} steps={providerCopy.setupSteps} />
        </div>
      ) : !webhook ? (
        <p className="text-xs leading-5 text-muted-foreground">
          {meta.secretMode === "generated"
            ? m.community_bots_webhook_next_generated_hint({ provider: providerCopy.label })
            : m.community_bots_webhook_next_external_hint({ provider: providerCopy.label })}
        </p>
      ) : null}

      {isWebhook ? (
        <div className="flex flex-col gap-1.5">
          <DisclosureToggle
            open={eventFilterOpen}
            onToggle={() => setEventFilterOpen((open) => !open)}
            label={m.community_bots_webhook_filters_toggle()}
            testId={tid.botWebhookEventFilterToggle}
          />
          {eventFilterOpen ? (
            <BotWebhookFilterFields
              provider={provider}
              eventFilterText={eventFilterText}
              onEventFilterChange={setEventFilterText}
              draft={filterDraft}
              onChange={setFilterDraft}
              disabled={pending}
            />
          ) : null}
        </div>
      ) : null}

      {isIm ? (
        <div className="space-y-4 pt-2">
          <div className="space-y-2">
            <Label>{m.community_bots_webhook_who_can_reach({ botName })}</Label>
            <RadioGroup
              value={accessPolicy}
              name="im-access-policy"
              aria-label={m.community_bots_webhook_who_can_reach({ botName })}
              onValueChange={(value) => setAccessPolicy(value as BotImAccessPolicy)}
              className="flex flex-col gap-1.5"
            >
              {(
                [
                  {
                    value: "allowlist",
                    label: m.community_bots_trigger_allowed_senders_only(),
                    description: m.community_bots_webhook_allowlist_desc(),
                  },
                  {
                    value: "anyone",
                    label:
                      provider === "wechat"
                        ? m.community_bots_webhook_scanned_account()
                        : m.community_bots_webhook_anyone(),
                    description:
                      provider === "wechat"
                        ? m.community_bots_webhook_scanned_account_desc()
                        : m.community_bots_webhook_anyone_desc(),
                  },
                ] as const
              ).map((option) => {
                const selected = accessPolicy === option.value
                return (
                  <FieldLabel
                    key={option.value}
                    variant="option"
                    data-selected={selected || undefined}
                    data-testid={tid.botImAccessPolicy(option.value)}
                    className={cn(
                      "items-start gap-2.5 p-2.5",
                      pending && "pointer-events-none opacity-40",
                    )}
                  >
                    <RadioGroupItem value={option.value} disabled={pending} className="mt-0.5 size-3.5" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium text-foreground">{option.label}</span>
                      <span
                        className={cn(
                          "block text-xs leading-5",
                          option.value === "anyone" && provider !== "wechat" && selected
                            ? "text-warning"
                            : "text-muted-foreground",
                        )}
                      >
                        {option.description}
                      </span>
                    </span>
                  </FieldLabel>
                )
              })}
            </RadioGroup>
            {accessPolicy === "allowlist" ? (
              <div className="flex flex-col gap-1.5 pt-1">
                <DisclosureToggle
                  open={allowedSendersOpen}
                  onToggle={() => setAllowedSendersOpen((open) => !open)}
                  label={m.community_bots_webhook_allow_accounts_toggle()}
                />
                {allowedSendersOpen ? (
                  <div className="space-y-1.5 pt-1">
                    <Label htmlFor="bot-im-allowed-senders" className="text-xs text-muted-foreground">
                      {m.community_bots_webhook_allowed_sender_ids()}
                    </Label>
                    <Textarea
                      id="bot-im-allowed-senders"
                      data-testid={tid.botImAllowedSendersInput}
                      rows={2}
                      value={allowedSendersText}
                      onChange={(event) => setAllowedSendersText(event.target.value)}
                      placeholder={m.community_bots_webhook_allowed_sender_ids_placeholder()}
                      disabled={pending}
                      className="font-mono text-xs"
                    />
                    <p className="text-xs leading-5 text-muted-foreground">
                      {m.community_bots_webhook_allowed_sender_ids_hint()}
                    </p>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {meta.supportsGroups ? (
            <Label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 sm:min-h-8">
              <span>{m.community_bots_webhook_require_mention()}</span>
              <Switch
                data-testid={tid.botImRequireMention}
                checked={requireMentionInGroups}
                onCheckedChange={setRequireMentionInGroups}
                disabled={pending}
              />
            </Label>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}

      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" className={control} onClick={() => requestLeave("cancel")} disabled={pending}>
          {m.common_action_cancel()}
        </Button>
        <Button
          type="submit"
          className={control}
          data-testid={tid.botWebhookSubmit}
          disabled={pending || (Boolean(webhook) && !dirty)}
        >
          {pending
            ? m.community_settings_saving()
            : webhook
              ? m.community_settings_save_changes()
              : provider === "wechat"
                ? m.community_bots_webhook_continue_qr()
                : isIm || isEmail
                  ? m.agents_detail_cta_connect({ name: providerCopy.label })
                  : m.community_bots_webhook_create_trigger()}
        </Button>
      </div>
      </form>
      {dirty || leaveGuard.confirmOpen ? (
        <UnsavedChangesDialog
          open={leaveGuard.confirmOpen}
          onKeepEditing={() => {
            setPendingLeaveAction(null)
            leaveGuard.cancelDiscard()
          }}
          onDiscard={leaveGuard.confirmDiscard}
        />
      ) : null}
    </>
  )
}

export function BotWebhooksSheet({
  bot,
  open,
  onOpenChange,
}: {
  bot: { id: string; name: string; image?: string | null }
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <BotWebhooksSheetContent
      key={`${bot.id}:${open ? "open" : "closed"}`}
      bot={bot}
      open={open}
      onOpenChange={onOpenChange}
    />
  )
}

function BotWebhooksSheetContent({
  bot,
  open,
  onOpenChange,
}: {
  bot: { id: string; name: string; image?: string | null }
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [selectedTab, setSelectedTab] = useAtom(useCreateAtom<BotTriggerCategory | null>(null))
  const [view, setView] = useAtom(useCreateAtom<SheetView>({ kind: "list" }))
  const [revealed, setRevealed] = useAtom(useCreateAtom<RevealedCredentials | null>(null))
  const [confirmDone, setConfirmDone] = useAtom(
    useCreateAtom<DoneDialogState>({ open: false, ...describeOneTimeSecrets(true, false) }),
  )
  const [expandedDeliveriesId, setExpandedDeliveriesId] = useAtom(useCreateAtom<string | null>(null))
  const [confirmAction, setConfirmAction] = useAtom(
    useCreateAtom<ConfirmWebhookActionState>({ open: false, kind: "delete", webhook: null }),
  )
  const [actionError, setActionError] = useAtom(useCreateAtom<string | null>(null))
  const [formDirty, setFormDirty] = useAtom(useCreateAtom(false))

  const pollForPairing =
    view.kind === "pair" ||
    Boolean(
      revealed &&
        revealed.webhook.category === "im" &&
        revealed.webhook.transport === "cloud_webhook" &&
        revealed.webhook.accessPolicy === "allowlist",
    )
  const webhooksApi = useBotWebhooks(bot.id, open, { pollWhile: pollForPairing })

  const imTriggers = webhooksApi.webhooks.filter((item) => item.category === "im")
  const emailTriggers = webhooksApi.webhooks.filter((item) => item.category === "email")
  const webhookTriggers = webhooksApi.webhooks.filter((item) => item.category === "webhook")
  const triggersByCategory = { im: imTriggers, email: emailTriggers, webhook: webhookTriggers }
  const activeTab: BotTriggerCategory =
    selectedTab ??
    (imTriggers.length > 0 ? "im" : emailTriggers.length > 0 ? "email" : webhookTriggers.length > 0 ? "webhook" : "im")
  const atLimit = webhooksApi.webhooks.length >= BOT_WEBHOOK_MAX_PER_BOT

  const runWebhookAction = async (fallbackMsg: string, action: () => Promise<void>, onError?: () => void) => {
    setActionError(null)
    try {
      await action()
    } catch (cause) {
      if (!isAbortError(cause)) {
        onError?.()
        setActionError(getErrorMessage(cause, fallbackMsg))
      }
    }
  }

  const openView = (next: SheetView) => {
    setActionError(null)
    setView(next)
  }

  const openLocalTrigger = () => {
    trackAnalyticsEvent({
      kind: "interaction",
      name: "bot_triggers.local_option_open",
      surface: "bot_triggers_sheet",
      target: "local_trigger",
    })
    openView({ kind: "local" })
  }

  const returnToChooser = (category: BotTriggerCategory) => {
    if (triggersByCategory[category].length === 0) {
      setSelectedTab(category)
      setView({ kind: "list" })
    } else {
      setView({ kind: "choose", category })
    }
  }

  const renderChooser = (category: BotTriggerCategory, canGoBack: boolean) => (
    <BotTriggerProviderChooser
      category={category}
      canGoBack={canGoBack}
      disabled={atLimit}
      disabledReason={
        atLimit ? m.community_bots_trigger_limit_reached({ max: BOT_WEBHOOK_MAX_PER_BOT }) : undefined
      }
      onSelect={(provider) => openView({ kind: "create", provider })}
      onSelectLocalTrigger={category === "webhook" ? openLocalTrigger : undefined}
      onCancel={() => setView({ kind: "list" })}
    />
  )

  const openConfirm = (kind: "rotate" | "delete", webhook: BotWebhookSummary) => {
    setActionError(null)
    setConfirmAction({ open: true, kind, webhook })
  }

  const closeConfirmDialog = () => setConfirmAction((cur) => ({ ...cur, open: false }))

  const updateRevealedWebhook = (webhookId: string, webhook: BotWebhookSummary) => {
    setRevealed((current) =>
      current && current.webhook.id === webhookId ? { ...current, webhook } : current,
    )
  }

  const handleSendTest = (webhook: BotWebhookSummary) =>
    runWebhookAction(m.community_bots_webhook_err_send_test(), async () => {
      const { delivery } = await webhooksApi.testWebhook(webhook.id)
      if (delivery.status === "dispatched") {
        toast.success(m.community_bots_webhook_toast_test_sent({ name: bot.name }))
      } else if (delivery.status === "pending") {
        toast.success(m.community_bots_webhook_toast_test_queued({ name: bot.name }))
      } else {
        toast.error(
          formatDeliveryError(delivery.lastError) ?? m.community_bots_webhook_toast_wake_failed(),
        )
      }
      setExpandedDeliveriesId(webhook.id)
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
  const liveRevealedWebhook = revealed ? findLiveWebhook(revealed.webhook.id, revealed.webhook) : null

  const handleRefreshPairingCode = async (webhookId: string) => {
    const updated = await webhooksApi.updateWebhook(webhookId, { regeneratePairingCode: true })
    updateRevealedWebhook(webhookId, updated.webhook)
  }

  const sheetDirty = formDirty && !webhooksApi.creating && !webhooksApi.updating && !webhooksApi.connectingEmail
  const confirmLoading = confirmAction.kind === "rotate" ? webhooksApi.updating : webhooksApi.deleting

  return (
    <>
      <CommunitySheet
        open={open}
        dirty={sheetDirty}
        onOpenChange={(next) => {
          if (!next) {
            setFormDirty(false)
            setConfirmDone((current) => ({ ...current, open: false }))
            closeConfirmDialog()
          }
          onOpenChange(next)
        }}
        title={m.home_demo_triggers()}
        description={
          <span className="flex min-w-0 items-center gap-2">
            <AgentAvatar name={bot.name} avatarUrl={bot.image} seed={bot.id} size={24} />
            <span className="min-w-0 truncate" title={bot.name}>
              {bot.name}
            </span>
          </span>
        }
        contentTestId={tid.botWebhooksSheet}
        bodyClassName="flex flex-col gap-6"
      >
        {revealed && liveRevealedWebhook ? (
          <CredentialsReveal
            key={`${revealed.webhook.id}:${revealed.heading}`}
            botName={bot.name}
            revealed={revealed}
            liveWebhook={liveRevealedWebhook}
            testing={webhooksApi.testingWebhookId === revealed.webhook.id}
            updating={webhooksApi.updating}
            onDirtyChange={setFormDirty}
            onSaveExternalSecret={async (webhookId, signingSecret) => {
              const updated = await webhooksApi.updateWebhook(webhookId, { signingSecret })
              updateRevealedWebhook(webhookId, updated.webhook)
              toast.success(m.community_bots_webhook_toast_key_saved())
            }}
            onRefreshPairingCode={handleRefreshPairingCode}
            onSendTest={handleSendTest}
            onRequestDone={(needsConfirm) => {
              if (!needsConfirm) {
                setRevealed(null)
                return
              }
              setConfirmDone({
                open: true,
                ...describeOneTimeSecrets(Boolean(revealed.webhookUrl), Boolean(revealed.signingSecret)),
              })
            }}
          />
        ) : view.kind === "pair" && activePairWebhook ? (
          <ImPairingPanel
            key={`pair:${activePairWebhook.id}`}
            botName={bot.name}
            webhook={activePairWebhook}
            refreshing={webhooksApi.updating}
            onRefreshCode={handleRefreshPairingCode}
            onDone={() => setView({ kind: "list" })}
          />
        ) : view.kind === "qr" && activeQrWebhook ? (
          <WeChatQrPanel
            key={`qr:${activeQrWebhook.id}`}
            botId={bot.id}
            webhook={activeQrWebhook}
            starting={webhooksApi.startingQrTriggerId === activeQrWebhook.id}
            onStartQr={async (triggerId) => {
              await webhooksApi.startImQr(triggerId)
            }}
            onBack={() => setView({ kind: "list" })}
          />
        ) : view.kind === "choose" ? (
          renderChooser(view.category, true)
        ) : view.kind === "local" ? (
          <BotLocalTriggerCreateCard
            bot={bot}
            onBack={() => returnToChooser("webhook")}
            onCloseSheet={() => onOpenChange(false)}
          />
        ) : view.kind === "create" ? (
          <TriggerForm
            key={`create:${view.provider}`}
            botName={bot.name}
            provider={view.provider}
            pending={webhooksApi.creating || webhooksApi.connectingEmail}
            onDirtyChange={setFormDirty}
            onChangeProvider={() => returnToChooser(BOT_WEBHOOK_PROVIDER_META[view.provider].category)}
            onCancel={() => setView({ kind: "list" })}
            onSubmitCreate={async (input, emailConnect) => {
              const created = await webhooksApi.createWebhook(input)
              setSelectedTab(created.webhook.category)
              if (created.webhook.category === "email") {
                if (emailConnect) {
                  const res = await runEmailConnectSafely(
                    webhooksApi.connectEmail,
                    created.webhook.id,
                    emailConnect,
                    m.community_bots_webhook_err_saved_verify_gmail(),
                  )
                  if (!res.ok) {
                    if (!res.aborted) {
                      setView({ kind: "edit", webhook: created.webhook, initialError: res.error })
                    }
                    return
                  }
                }
                setView({ kind: "list" })
                toast.success(m.community_bots_webhook_toast_connected_name({ name: created.webhook.name }))
                return
              }
              if (created.webhook.provider === "wechat") {
                setView({ kind: "qr", webhookId: created.webhook.id, fallbackWebhook: created.webhook })
                if (created.webhook.machineOnline !== false) {
                  void webhooksApi.startImQr(created.webhook.id).catch(() => undefined)
                }
                return
              }
              if (created.webhook.provider === "telegram") {
                if (created.webhook.pairingCode) {
                  setView({
                    kind: "pair",
                    webhookId: created.webhook.id,
                    fallbackWebhook: created.webhook,
                  })
                  return
                }
                setView({ kind: "list" })
                const handle = created.webhook.botUsername
                  ? `@${created.webhook.botUsername.replace(/^@/, "")}`
                  : created.webhook.name
                toast.success(m.community_bots_webhook_toast_connected_as({ handle }))
              } else if (created.webhookUrl || created.signingSecret) {
                setView({ kind: "list" })
                setRevealed({
                  heading: m.community_bots_trigger_ready_title({ name: created.webhook.name }),
                  webhook: created.webhook,
                  webhookUrl: created.webhookUrl,
                  signingSecret: created.signingSecret,
                })
              } else {
                setView({ kind: "list" })
                toast.success(m.community_bots_webhook_toast_connected_name({ name: created.webhook.name }))
              }
            }}
          />
        ) : view.kind === "edit" ? (
          <TriggerForm
            key={`edit:${view.webhook.id}`}
            botName={bot.name}
            provider={view.webhook.provider}
            webhook={view.webhook}
            initialError={view.initialError ?? null}
            pending={webhooksApi.updating || webhooksApi.connectingEmail}
            onDirtyChange={setFormDirty}
            onCancel={() => setView({ kind: "list" })}
            onSubmitUpdate={async (webhookId, input, emailConnect) => {
              const updated = await webhooksApi.updateWebhook(webhookId, input)
              if (emailConnect) {
                const fallback = m.community_bots_email_trigger_err_verify_password()
                const res = await runEmailConnectSafely(
                  webhooksApi.connectEmail,
                  webhookId, emailConnect,
                  fallback,
                )
                if (!res.ok) {
                  if (!res.aborted) throw new ApiError(res.error || fallback, 400)
                  return
                }
              }
              setView({ kind: "list" })
              if (updated.webhook.provider !== "telegram" && (updated.webhookUrl || updated.signingSecret)) {
                setRevealed({
                  heading: m.community_bots_webhook_key_created(),
                  webhook: updated.webhook,
                  webhookUrl: updated.webhookUrl,
                  signingSecret: updated.signingSecret ?? null,
                })
              } else {
                toast.success(m.community_bots_webhook_toast_updated())
              }
            }}
          />
        ) : (
          <>
            {webhooksApi.isError ? (
              <ConversationResolutionErrorFrame
                as="div"
                source={webhooksApi.data ? "bot_webhooks_refresh" : "bot_webhooks"}
                error={webhooksApi.error}
                title={
                  webhooksApi.data
                    ? m.community_bots_webhook_refresh_error()
                    : m.community_bots_webhook_load_error()
                }
                retrying={webhooksApi.isFetching}
                onRetry={() => { void webhooksApi.refetch() }}
              />
            ) : null}

            {webhooksApi.isPending && !webhooksApi.data ? (
              <div className="space-y-4" aria-label={m.community_bots_webhook_loading_triggers()} role="status">
                {[0, 1].map((index) => (
                  <div key={index} className="space-y-2 py-3">
                    <Skeleton className="h-5 w-40" />
                    <Skeleton className="h-4 w-56 max-w-full" />
                    <Skeleton className="h-8 w-48" />
                  </div>
                ))}
              </div>
            ) : !webhooksApi.isError || webhooksApi.data ? (
              <BotTriggersListPanel
                botName={bot.name}
                activeTab={activeTab}
                imTriggers={imTriggers}
                emailTriggers={emailTriggers}
                webhookTriggers={webhookTriggers}
                atLimit={atLimit}
                expandedDeliveriesId={expandedDeliveriesId}
                togglingWebhookId={webhooksApi.togglingWebhookId}
                testingWebhookId={webhooksApi.testingWebhookId}
                emptyState={renderChooser(activeTab, false)}
                renderFilterBadges={(webhook) => <BotWebhookFilterBadges webhook={webhook} />}
                renderHistory={(webhook) => (
                  <BotTriggerHistoryPanel
                    botId={bot.id}
                    webhook={webhook}
                    allowingSenderKey={webhooksApi.allowingSenderKey}
                    onAllowSender={handleAllowSender}
                  />
                )}
                actions={{
                  onTabChange: (next) => {
                    setActionError(null)
                    setSelectedTab(next)
                  },
                  onOpenCreate: (category) => openView({ kind: "choose", category }),
                  onToggleEnabled: (webhook, checked) =>
                    runWebhookAction(m.community_bots_webhook_err_toggle_status(), async () => {
                      await webhooksApi.updateWebhook(webhook.id, { enabled: checked })
                      toast.success(
                        checked
                          ? m.community_bots_webhook_toast_enabled({ name: webhook.name })
                          : m.community_bots_webhook_toast_paused({ name: webhook.name }),
                      )
                    }),
                  onSendTest: handleSendTest,
                  onToggleDeliveries: (webhookId) => setExpandedDeliveriesId((current) => (current === webhookId ? null : webhookId)),
                  onEdit: (webhook) => openView({ kind: "edit", webhook }),
                  onOpenPair: (webhook) => {
                    openView({ kind: "pair", webhookId: webhook.id, fallbackWebhook: webhook })
                    if (!webhook.pairingCode) void handleRefreshPairingCode(webhook.id).catch(() => undefined)
                  },
                  onOpenQr: (webhook) => openView({ kind: "qr", webhookId: webhook.id, fallbackWebhook: webhook }),
                  onRotate: (webhook) => openConfirm("rotate", webhook),
                  onDelete: (webhook) => openConfirm("delete", webhook),
                }}
              />
            ) : null}

            {actionError ? (
              <p role="alert" className="text-sm text-destructive">
                {actionError}
              </p>
            ) : null}
          </>
        )}
      </CommunitySheet>

      <ConfirmDialog
        open={open && confirmDone.open}
        onOpenChange={(next) => setConfirmDone((cur) => ({ ...cur, open: next }))}
        title={confirmDone.title}
        description={confirmDone.description}
        confirmLabel={confirmDone.confirmLabel}
        confirmVariant="default"
        onConfirm={() => {
          setConfirmDone((cur) => ({ ...cur, open: false }))
          setRevealed(null)
        }}
      />

      <ConfirmDialog
        open={open && confirmAction.open}
        onOpenChange={(next) => {
          if (!next && !confirmLoading) closeConfirmDialog()
        }}
        title={
          confirmAction.kind === "rotate"
            ? m.community_bots_webhook_reset_link_title({
                name: confirmAction.webhook?.name ?? m.community_bots_webhook_default_name(),
              })
            : m.community_bots_webhook_delete_quoted_title({
                name: confirmAction.webhook?.name ?? m.community_bots_webhook_default_name(),
              })
        }
        description={describeWebhookConfirmAction(confirmAction.kind, confirmAction.webhook, bot.name)}
        confirmLabel={
          confirmAction.kind === "rotate"
            ? m.community_bots_trigger_reset_link()
            : m.community_bots_local_triggers_delete_confirm()
        }
        loadingLabel={
          confirmAction.kind === "rotate"
            ? m.community_settings_computer_use_resetting()
            : m.community_bots_local_triggers_delete_loading()
        }
        confirmVariant="destructive"
        loading={confirmLoading}
        onConfirm={async () => {
          const target = confirmAction.webhook
          if (!target || confirmLoading) return
          const isRotate = confirmAction.kind === "rotate"
          await runWebhookAction(
            isRotate
              ? m.community_bots_webhook_err_reset_link()
              : m.community_bots_webhook_err_delete_trigger(),
            async () => {
              if (isRotate) {
                const rotated = await webhooksApi.updateWebhook(target.id, { rotateCredentials: true })
                closeConfirmDialog()
                if (rotated.webhook.provider === "telegram") {
                  toast.success(m.community_bots_webhook_toast_telegram_reset())
                } else {
                  setRevealed({
                    heading: m.community_bots_webhook_link_reset(),
                    webhook: rotated.webhook,
                    webhookUrl: rotated.webhookUrl,
                    signingSecret: rotated.signingSecret ?? null,
                  })
                }
                return
              }
              await webhooksApi.deleteWebhook(target.id)
              if (expandedDeliveriesId === target.id) setExpandedDeliveriesId(null)
              closeConfirmDialog()
              toast.success(m.community_bots_webhook_toast_deleted({ name: target.name }))
            },
            closeConfirmDialog,
          )
        }}
      />
    </>
  )
}
