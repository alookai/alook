"use client"

import * as m from "#paraglide/messages"
import { useState, type ReactNode } from "react"
import {
  DEFAULT_EMAIL_FOLDER_OR_LABEL,
  DEFAULT_EMAIL_OUTBOUND_POLICY,
  DEFAULT_EMAIL_READ_SCOPE,
  DEFAULT_EMAIL_REPLY_MODE,
  EMAIL_FOLDER_MAX_LENGTH,
  mapReplyModeToOutboundPolicy,
  normalizeGmailAppPassword,
  normalizeStrictEmailAddress,
  type BotImAccessPolicy,
  type BotWebhookProvider,
  type BotWebhookSummary,
  type EmailConnectRequest,
  type EmailConnectResult,
  type EmailGoogleAuthIntent,
  type EmailOutboundPolicy,
  type EmailReadScope,
  type EmailReplyMode,
} from "@alook/shared"
import { SiGoogle } from "@icons-pack/react-simple-icons"
import { Eye, EyeOff, Lock } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { FieldLabel } from "@/components/ui/field"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Textarea } from "@/components/ui/textarea"
import { getErrorMessage } from "@/lib/api/client"
import { getWebhookProviderCopy } from "@/lib/community/bots/webhook-provider-copy"
import { tid } from "@/lib/community/testids"
import { isAbortError } from "@/lib/errors"
import { cn } from "@/lib/utils"
import { DisclosureToggle, SetupStepsList, TRIGGER_CONTROL_CLASS as control } from "./bot-trigger-shared"
import { getTriggerStatusBadge, type TriggerStatusTone } from "./bot-triggers-list-panel"
import { WebhookProviderIcon } from "./webhook-provider-icon"

export type { EmailGoogleAuthIntent }
type EmailConnectionState = "not_connected" | "connected" | "expired" | "legacy_connected"
type EmailReplyControlValue = EmailReplyMode | "auto_send"

interface EmailTriggerDraft {
  accountEmail: string
  appPassword: string
  outboundPolicy: EmailOutboundPolicy
  replyMode?: EmailReplyMode
  allowedSendersText: string
  folderOrLabel: string
  readScope: EmailReadScope
}

interface EmailTriggerPayloadFields {
  accountEmail: string
  folderOrLabel: string
  outboundPolicy: EmailOutboundPolicy
  replyMode?: EmailReplyMode
  readScope: EmailReadScope
  accessPolicy: BotImAccessPolicy
  allowedSenders: string[]
}

export const parseAllowedSendersInput = (raw: string): string[] =>
  [...new Set(raw.split(/[\n,]+/).map((entry) => entry.trim()).filter(Boolean))]

const normalizeAppPasswordInput = (raw: string): string | null =>
  normalizeGmailAppPassword(raw.replace(/\s+/g, ""))

export const formatEmailFolderLabel = (raw: string | null | undefined): string => {
  const trimmed = raw?.trim()
  return !trimmed || trimmed.toUpperCase() === DEFAULT_EMAIL_FOLDER_OR_LABEL ? m.home_preview_inbox() : trimmed
}

export const formatEmailOutboundPolicyLabel = (policy: EmailOutboundPolicy | null | undefined): string =>
  policy === "auto_send"
    ? m.community_bots_email_outbound_auto_label()
    : m.community_bots_email_trigger_outbound_ask()

export const formatEmailReadScopeLabel = (scope: EmailReadScope | null | undefined): string =>
  scope === "folder"
    ? m.community_bots_email_trigger_scope_entire_folder()
    : m.community_bots_trigger_allowed_senders_only()

export function createEmailTriggerDraft(
  webhook?: Pick<
    BotWebhookSummary,
    "accountEmail" | "outboundPolicy" | "replyMode" | "allowedSenders" | "folderOrLabel" | "readScope"
  >,
): EmailTriggerDraft {
  return {
    accountEmail: webhook?.accountEmail ?? "",
    appPassword: "",
    outboundPolicy: webhook?.outboundPolicy ?? DEFAULT_EMAIL_OUTBOUND_POLICY,
    replyMode: webhook?.replyMode ?? DEFAULT_EMAIL_REPLY_MODE,
    allowedSendersText: (webhook?.allowedSenders ?? []).join("\n"),
    folderOrLabel: formatEmailFolderLabel(webhook?.folderOrLabel),
    readScope: webhook?.readScope ?? DEFAULT_EMAIL_READ_SCOPE,
  }
}

export const isEmailTriggerDraftDirty = (a: EmailTriggerDraft, b: EmailTriggerDraft): boolean =>
  a.appPassword.length > 0
  || a.accountEmail !== b.accountEmail
  || a.outboundPolicy !== b.outboundPolicy
  || (a.replyMode ?? DEFAULT_EMAIL_REPLY_MODE) !== (b.replyMode ?? DEFAULT_EMAIL_REPLY_MODE)
  || a.allowedSendersText !== b.allowedSendersText
  || a.folderOrLabel !== b.folderOrLabel
  || a.readScope !== b.readScope

export function validateEmailTriggerDraft(
  draft: EmailTriggerDraft,
  options: {
    isEdit: boolean
    alreadyConnected: boolean
    isAppPasswordMode?: boolean
    existingReplyMode?: EmailReplyMode
  },
): { ok: true; fields: EmailTriggerPayloadFields; connect?: EmailConnectRequest } | { ok: false; error: string } {
  const accountEmail = normalizeStrictEmailAddress(draft.accountEmail)
  if (!accountEmail) return { ok: false, error: m.community_bots_email_trigger_err_invalid_gmail() }

  const trimmedPassword = draft.appPassword.trim()
  let connect: EmailConnectRequest | undefined
  if (trimmedPassword.length > 0) {
    const checked = validateEmailCredentials(accountEmail, trimmedPassword)
    if (!checked.ok) return checked
    connect = checked.credentials
  } else if ((options.isAppPasswordMode ?? true) && (!options.isEdit || !options.alreadyConnected)) {
    return { ok: false, error: m.community_bots_email_trigger_err_password_required() }
  }

  const allowedSenders: string[] = []
  for (const entry of parseAllowedSendersInput(draft.allowedSendersText)) {
    const normalized = normalizeStrictEmailAddress(entry)
    if (!normalized) {
      return { ok: false, error: m.community_bots_email_trigger_err_invalid_sender_email({ email: entry }) }
    }
    if (!allowedSenders.includes(normalized)) allowedSenders.push(normalized)
  }
  if (allowedSenders.length === 0) allowedSenders.push(accountEmail)

  const trimmedFolder = draft.folderOrLabel.trim()
  const isDefaultInbox =
    !trimmedFolder || trimmedFolder.toLowerCase() === "inbox" || trimmedFolder === m.home_preview_inbox()
  const folderOrLabel = isDefaultInbox ? DEFAULT_EMAIL_FOLDER_OR_LABEL : trimmedFolder
  if (folderOrLabel.length > EMAIL_FOLDER_MAX_LENGTH) {
    return { ok: false, error: m.community_bots_email_trigger_err_folder_max({ max: EMAIL_FOLDER_MAX_LENGTH }) }
  }

  const replyMode = draft.replyMode ?? DEFAULT_EMAIL_REPLY_MODE
  const omitDefaultReplyMode = replyMode === DEFAULT_EMAIL_REPLY_MODE
    && (!options.isEdit || !options.existingReplyMode || options.existingReplyMode === DEFAULT_EMAIL_REPLY_MODE)
  return {
    ok: true,
    fields: {
      accountEmail,
      folderOrLabel,
      ...(omitDefaultReplyMode ? {} : { replyMode }),
      outboundPolicy: mapReplyModeToOutboundPolicy(replyMode, draft.outboundPolicy),
      readScope: draft.readScope,
      accessPolicy: draft.readScope === "folder" ? "anyone" : "allowlist",
      allowedSenders,
    },
    ...(connect ? { connect } : {}),
  }
}

export function validateEmailCredentials(
  accountEmail: string,
  appPassword: string,
): { ok: true; credentials: { accountEmail: string; appPassword: string } } | { ok: false; error: string } {
  const normalizedEmail = normalizeStrictEmailAddress(accountEmail)
  if (!normalizedEmail) return { ok: false, error: m.community_bots_email_trigger_err_invalid_gmail() }
  const normalizedPassword = normalizeAppPasswordInput(appPassword)
  if (!normalizedPassword) return { ok: false, error: m.community_bots_email_trigger_err_password_length() }
  return { ok: true, credentials: { accountEmail: normalizedEmail, appPassword: normalizedPassword } }
}

export async function runEmailConnectSafely(
  connectFn: (triggerId: string, input: EmailConnectRequest) => Promise<EmailConnectResult>,
  triggerId: string,
  input: EmailConnectRequest,
  fallbackError: string,
): Promise<{ ok: true; accountEmail: string } | { ok: false; aborted?: boolean; error?: string }> {
  try {
    const res = await connectFn(triggerId, input)
    return res.ok
      ? { ok: true, accountEmail: res.accountEmail }
      : { ok: false, error: res.error || m.community_bots_email_trigger_err_verify_password() }
  } catch (cause) {
    return isAbortError(cause)
      ? { ok: false, aborted: true }
      : { ok: false, error: getErrorMessage(cause, fallbackError) }
  }
}

type PolicyOption<T extends string> = {
  value: T
  label: string
  isDefault?: boolean
  warnWhenSelected?: boolean
  description?: string
}

const getReplyModeOptions = (showLegacyAutoSend: boolean): readonly PolicyOption<EmailReplyControlValue>[] => [
  {
    value: "ask_first",
    label: m.community_bots_email_reply_ask_label(),
    isDefault: true,
    description: m.community_bots_email_reply_ask_desc(),
  },
  {
    value: "draft_only",
    label: m.community_bots_email_reply_draft_label(),
    description: m.community_bots_email_reply_draft_desc(),
  },
  {
    value: "read_only",
    label: m.community_bots_email_reply_readonly_label(),
    description: m.community_bots_email_reply_readonly_desc(),
  },
  ...(showLegacyAutoSend
    ? [{
        value: "auto_send" as const,
        label: m.community_bots_email_outbound_auto_label(),
        warnWhenSelected: true,
      }]
    : []),
]

const getReadScopeOptions = (): readonly PolicyOption<EmailReadScope>[] => [
  {
    value: "allowed_senders",
    label: m.community_bots_trigger_allowed_senders_only(),
    isDefault: true,
    description: m.community_bots_email_read_allowed_desc(),
  },
  {
    value: "folder",
    label: m.community_bots_email_read_folder_label(),
    description: m.community_bots_email_read_folder_desc(),
  },
]

function formatMailFiltersSummary(draft: EmailTriggerDraft): string {
  const folder = formatEmailFolderLabel(draft.folderOrLabel)
  const senders = parseAllowedSendersInput(draft.allowedSendersText)
  const senderSummary = draft.readScope === "folder"
    ? m.community_bots_email_summary_all_senders()
    : senders.length > 0
      ? m.community_bots_email_summary_senders_count({ count: senders.length })
      : m.community_bots_trigger_allowed_senders_only()
  return `${folder} · ${m.community_bots_email_summary_new_mail()} · ${senderSummary}`
}

export function PolicyRadioGroup<T extends string>({
  label, name, value, options, disabled, testIdFor, onChange,
}: {
  label: string
  name: string
  value: T
  options: readonly PolicyOption<T>[]
  disabled: boolean
  testIdFor: (option: T) => string
  onChange: (value: T) => void
}) {
  return (
    <div className="space-y-2">
      <Label>{label}</Label>
      <RadioGroup
        value={value} name={name} aria-label={label}
        onValueChange={(next) => onChange(next as T)} className="flex flex-col gap-2"
      >
        {options.map((option) => {
          const selected = value === option.value
          return (
            <FieldLabel
              key={option.value} variant="option"
              data-selected={selected || undefined} data-testid={testIdFor(option.value)}
              className={cn(
                "min-h-11 items-start gap-2.5 p-3 sm:p-2.5",
                disabled && "pointer-events-none opacity-40",
              )}
            >
              <RadioGroupItem value={option.value} disabled={disabled} className="mt-0.5 size-3.5" />
              <span className="min-w-0 flex-1 space-y-0.5">
                <span className="flex flex-wrap items-center gap-1.5 text-sm leading-snug font-medium text-foreground">
                  <span>{option.label}</span>
                  {option.isDefault ? (
                    <Badge variant="outline" className="text-xs font-normal">
                      {m.community_settings_server_theme_default()}
                    </Badge>
                  ) : null}
                </span>
                {option.description ? (
                  <span
                    className={cn(
                      "block text-xs leading-relaxed",
                      option.warnWhenSelected && selected ? "text-warning" : "text-muted-foreground",
                    )}
                  >
                    {option.description}
                  </span>
                ) : null}
              </span>
            </FieldLabel>
          )
        })}
      </RadioGroup>
    </div>
  )
}

export function EmailAccountCredentialInputs({
  idPrefix = "bot-email", accountEmail, appPassword, onAccountEmailChange, onAppPasswordChange,
  isEdit, alreadyConnected, disabled, compact = false, defaultGuideOpen, testIds,
}: {
  idPrefix?: string
  accountEmail: string
  appPassword: string
  onAccountEmailChange: (value: string) => void
  onAppPasswordChange: (value: string) => void
  isEdit: boolean
  alreadyConnected: boolean
  disabled: boolean
  compact?: boolean
  defaultGuideOpen?: boolean
  testIds?: { accountEmail?: string; appPassword?: string }
}) {
  const [showPassword, setShowPassword] = useState(false)
  const [guideOpen, setGuideOpen] = useState(defaultGuideOpen ?? false)
  const inputControl = compact ? "h-11 sm:h-8" : control
  const labelClass = compact ? "text-xs font-medium text-foreground" : undefined
  const gmailCopy = getWebhookProviderCopy("gmail")
  const needsPassword = !isEdit || !alreadyConnected
  const toggleLabel = showPassword ? m.community_bots_email_hide_password() : m.community_bots_email_show_password()

  return (
    <div className={compact ? "space-y-3" : "space-y-4"}>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-address`} className={labelClass}>{m.community_bots_email_address_label()}</Label>
        <Input
          id={`${idPrefix}-address`} data-testid={testIds?.accountEmail ?? tid.botEmailAddressInput}
          type="email" className={inputControl} value={accountEmail}
          placeholder={m.community_bots_email_address_placeholder()}
          autoComplete="email" spellCheck={false} required disabled={disabled}
          onChange={(event) => onAccountEmailChange(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <DisclosureToggle
          open={guideOpen} onToggle={() => setGuideOpen((open) => !open)}
          label={m.community_bots_email_app_password_guide()} compact
        />
        {guideOpen ? <SetupStepsList label={gmailCopy.label} steps={gmailCopy.setupSteps} boxed /> : null}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-app-password`} className={labelClass}>
          {needsPassword ? m.community_bots_email_app_password_label()
            : m.community_bots_email_app_password_optional_label()}
        </Label>
        <div className="relative flex items-center">
          <Input
            id={`${idPrefix}-app-password`} data-testid={testIds?.appPassword ?? tid.botEmailAppPasswordInput}
            type={showPassword ? "text" : "password"}
            className={`${inputControl} pr-10 font-mono text-xs tracking-wider`}
            value={appPassword} maxLength={64} autoComplete="new-password" spellCheck={false}
            placeholder={needsPassword ? m.community_bots_email_app_password_placeholder()
              : m.community_bots_email_app_password_keep_placeholder()}
            required={needsPassword} disabled={disabled}
            onChange={(event) => onAppPasswordChange(event.target.value)}
          />
          <IconButton
            type="button" variant="ghost" size="icon-sm" disabled={disabled}
            tooltip={toggleLabel} aria-label={toggleLabel}
            className="absolute right-1 size-9 text-muted-foreground hover:text-foreground sm:size-7"
            onClick={() => setShowPassword((visible) => !visible)}
          >
            {showPassword ? <EyeOff className="size-3.5" aria-hidden /> : <Eye className="size-3.5" aria-hidden />}
          </IconButton>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {m.community_bots_email_app_password_spaces_hint()}
        </p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          <Lock className="mr-1.5 inline-block size-3 align-[-0.14em] text-status-online" aria-hidden />
          {m.community_bots_email_local_storage_note()}
        </p>
      </div>
    </div>
  )
}

const STATUS_TONE_CLASS: Record<TriggerStatusTone, { text: string; dot: string; card: string }> = {
  online: { text: "text-approval-pass", dot: "bg-status-online", card: "bg-muted/40" },
  warning: { text: "text-warning", dot: "bg-warning", card: "bg-warning/10" },
  destructive: { text: "text-destructive", dot: "bg-destructive", card: "bg-destructive/10" },
  muted: { text: "text-muted-foreground", dot: "bg-muted-foreground/45", card: "bg-muted/40" },
}

export const triggerStatusCardClass = (tone: TriggerStatusTone): string => STATUS_TONE_CLASS[tone].card

export function TriggerStatusHeader({
  provider, title, meta, statusLabel, tone,
}: {
  provider: BotWebhookProvider
  title: string
  meta?: ReactNode
  statusLabel: string
  tone: TriggerStatusTone
}) {
  const styles = STATUS_TONE_CLASS[tone]
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <WebhookProviderIcon provider={provider} className="size-4 shrink-0" />
        <span className="min-w-0 break-all text-sm leading-snug font-medium text-foreground">{title}</span>
        {meta}
      </div>
      <span
        data-status-tone={tone}
        className={cn("inline-flex shrink-0 items-center gap-1.5 text-xs leading-snug font-medium", styles.text)}
      >
        <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", styles.dot)} />
        <span>{statusLabel}</span>
      </span>
    </div>
  )
}

function LockNote({ children, className }: { children: string; className?: string }) {
  return (
    <p className={cn("text-xs leading-relaxed text-muted-foreground", className)}>
      <Lock className="mr-1.5 inline-block size-3 align-[-0.14em] text-status-online" aria-hidden />
      {children}
    </p>
  )
}

function GoogleActionButton({
  label, disabled, onClick, variant, size, className,
}: {
  label: string
  disabled: boolean
  onClick?: () => void
  variant?: "outline"
  size?: "lg"
  className: string
}) {
  return (
    <Button type="button" variant={variant} size={size} disabled={disabled} onClick={onClick} className={className}>
      <SiGoogle className="size-4 shrink-0" aria-hidden />
      <span>{label}</span>
    </Button>
  )
}

function ConnectedAccountCard({
  accountEmail, connectionState, connectionStatus, enabled, alreadyConnected,
  gmailOAuthEnabled, draft, onChange, disabled, onReconnectGoogle, onSwitchToGoogle,
}: {
  accountEmail: string
  connectionState: Exclude<EmailConnectionState, "not_connected">
  connectionStatus: BotWebhookSummary["connectionStatus"]
  enabled: boolean
  alreadyConnected: boolean
  gmailOAuthEnabled: boolean
  draft: EmailTriggerDraft
  onChange: (next: EmailTriggerDraft) => void
  disabled: boolean
  onReconnectGoogle?: () => void
  onSwitchToGoogle?: () => void
}) {
  const isExpired = connectionState === "expired"
  const isLegacy = connectionState === "legacy_connected"
  const isLegacyNeedsCreds = isLegacy && (
    connectionStatus === "error" || connectionStatus === "setup_required" || connectionStatus === "session_expired"
  )
  const [updatePasswordOpen, setUpdatePasswordOpen] = useState(isLegacyNeedsCreds)
  const badge = isExpired
    ? { label: m.community_bots_email_signin_expired(), tone: "warning" as const }
    : getTriggerStatusBadge({ category: "email", enabled, connectionStatus })
  const pillClass = [
    "inline-flex shrink-0 items-center rounded-full bg-background/85 px-2 py-0.5",
    "text-xs leading-snug font-normal text-muted-foreground",
  ].join(" ")

  return (
    <div
      data-slot="gmail-account-card"
      data-connection-state={connectionState}
      className={cn("rounded-xl px-3.5 py-3", triggerStatusCardClass(badge.tone))}
    >
      <TriggerStatusHeader
        provider="gmail" title={accountEmail} tone={badge.tone} statusLabel={badge.label}
        meta={isLegacy ? (
          <span className={pillClass}>{m.community_bots_webhook_provider_secret_app_password()}</span>
        ) : undefined}
      />

      {isExpired ? (
        <>
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
            {m.community_bots_email_signin_expired_desc()}
          </p>
          {gmailOAuthEnabled ? (
            <GoogleActionButton
              size="lg" disabled={disabled} onClick={onReconnectGoogle}
              label={m.community_bots_email_reconnect_google()} className="mt-3 h-11 w-full gap-2 text-sm sm:h-9"
            />
          ) : null}
        </>
      ) : isLegacy ? (
        <>
          {gmailOAuthEnabled ? (
            <div className="mt-3 space-y-1.5">
              <GoogleActionButton
                variant="outline" disabled={disabled} onClick={onSwitchToGoogle}
                label={m.community_bots_email_switch_google()} className="h-9 w-full gap-2 text-sm"
              />
              <p className="text-xs leading-relaxed text-muted-foreground">
                {m.community_bots_email_switch_google_hint()}
              </p>
            </div>
          ) : null}
          <div className="mt-1.5 flex flex-col gap-2">
            <DisclosureToggle
              open={updatePasswordOpen} onToggle={() => setUpdatePasswordOpen((open) => !open)}
              label={m.community_bots_email_update_app_password()} compact
            />
            {updatePasswordOpen ? (
              <div className="pt-1">
                <EmailAccountCredentialInputs
                  idPrefix="bot-email-legacy" accountEmail={draft.accountEmail} appPassword={draft.appPassword}
                  onAccountEmailChange={(accountEmail) => onChange({ ...draft, accountEmail })}
                  onAppPasswordChange={(appPassword) => onChange({ ...draft, appPassword })}
                  isEdit alreadyConnected={alreadyConnected} disabled={disabled} compact
                />
              </div>
            ) : null}
          </div>
        </>
      ) : (
        <LockNote className="mt-1">{m.security_boundary_local_heading()}</LockNote>
      )}
    </div>
  )
}

export function BotEmailTriggerFields({
  botName, draft, onChange, isEdit, alreadyConnected, isUnconnectedPlaceholder = false, disabled,
  gmailOAuthEnabled = true, isOAuth = false, showLegacyAutoSend = false, connectionStatus, enabled,
  useAppPasswordCreate, onUseAppPasswordCreateChange, defaultFiltersOpen = false,
  nameField, onConnectGoogle, onReconnectGoogle, onSwitchToGoogle,
}: {
  botName: string
  draft: EmailTriggerDraft
  onChange: (next: EmailTriggerDraft) => void
  isEdit: boolean
  alreadyConnected: boolean
  isUnconnectedPlaceholder?: boolean
  disabled: boolean
  gmailOAuthEnabled?: boolean
  isOAuth?: boolean
  showLegacyAutoSend?: boolean
  connectionStatus: BotWebhookSummary["connectionStatus"]
  enabled: boolean
  useAppPasswordCreate?: boolean
  onUseAppPasswordCreateChange?: (next: boolean) => void
  defaultFiltersOpen?: boolean
  nameField?: ReactNode
  onConnectGoogle?: () => void
  onReconnectGoogle?: () => void
  onSwitchToGoogle?: () => void
}) {
  const [internalUseAppPassword, setInternalUseAppPassword] = useState(false)
  const [filtersOpen, setFiltersOpen] = useState(defaultFiltersOpen)
  const isUsingAppPassword = !gmailOAuthEnabled || (useAppPasswordCreate ?? internalUseAppPassword)
  const setUseAppPassword = onUseAppPasswordCreateChange ?? setInternalUseAppPassword

  const isExpiredStatus = connectionStatus === "session_expired" || connectionStatus === "error"
  const resolvedState: EmailConnectionState = !isEdit || isUnconnectedPlaceholder
    ? "not_connected"
    : !isOAuth ? "legacy_connected"
      : isExpiredStatus || !alreadyConnected ? "expired" : "connected"

  if (resolvedState === "not_connected") {
    const modeSwitchButton = (next: boolean, label: string) => (
      <Button
        type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => setUseAppPassword(next)}
        className="-ml-2 h-8 px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
      >
        {label}
      </Button>
    )
    return isUsingAppPassword ? (
      <div className="space-y-5">
        <EmailAccountCredentialInputs
          accountEmail={draft.accountEmail} appPassword={draft.appPassword}
          onAccountEmailChange={(accountEmail) => onChange({ ...draft, accountEmail })}
          onAppPasswordChange={(appPassword) => onChange({ ...draft, appPassword })}
          isEdit={false} alreadyConnected={false} disabled={disabled}
        />
        {gmailOAuthEnabled ? modeSwitchButton(false, m.community_bots_email_use_google_signin()) : null}
      </div>
    ) : (
      <div className="space-y-6">
        <div className="space-y-2">
          <GoogleActionButton
            size="lg" disabled={disabled} onClick={onConnectGoogle}
            label={m.auth_continue_google()} className="h-11 w-full gap-2 text-sm"
          />
          <LockNote>{m.community_bots_email_first_connect_note({ botName })}</LockNote>
        </div>
        {modeSwitchButton(true, m.community_bots_email_use_app_password())}
      </div>
    )
  }

  const replyMode = draft.replyMode ?? DEFAULT_EMAIL_REPLY_MODE
  const replyControlValue: EmailReplyControlValue =
    showLegacyAutoSend && replyMode === "ask_first" && draft.outboundPolicy === "auto_send"
      ? "auto_send" : replyMode
  const accountEmail = draft.accountEmail.trim() || m.community_bots_email_address_placeholder()

  return (
    <div className="space-y-6">
      <ConnectedAccountCard
        accountEmail={accountEmail} connectionState={resolvedState} connectionStatus={connectionStatus}
        enabled={enabled} alreadyConnected={alreadyConnected} gmailOAuthEnabled={gmailOAuthEnabled}
        draft={draft} onChange={onChange} disabled={disabled}
        onReconnectGoogle={onReconnectGoogle ?? onConnectGoogle}
        onSwitchToGoogle={onSwitchToGoogle ?? onConnectGoogle}
      />

      <PolicyRadioGroup<EmailReplyControlValue>
        label={m.community_bots_email_replies_label({ botName })}
        name="email-reply-mode"
        value={replyControlValue}
        options={getReplyModeOptions(showLegacyAutoSend)}
        disabled={disabled}
        testIdFor={(opt) =>
          (opt === "auto_send" ? tid.botEmailOutboundPolicy("auto_send") : tid.botEmailReplyMode(opt))
        }
        onChange={(nextMode) => onChange({
          ...draft,
          replyMode: nextMode === "auto_send" ? "ask_first" : nextMode,
          outboundPolicy: nextMode === "auto_send" ? "auto_send" : "approval_required",
        })}
      />

      <div className="flex flex-col gap-2">
        <DisclosureToggle
          open={filtersOpen} onToggle={() => setFiltersOpen((open) => !open)}
          label={m.community_bots_trigger_mail_filters_and_name()} summary={formatMailFiltersSummary(draft)}
        />
        {filtersOpen ? (
          <div className="space-y-4 pt-1">
            {nameField}
            <div className="space-y-1.5">
              <Label htmlFor="bot-email-allowed-senders">{m.community_bots_email_allowed_senders_label()}</Label>
              <Textarea
                id="bot-email-allowed-senders" data-testid={tid.botEmailAllowedSendersInput}
                rows={2} value={draft.allowedSendersText} spellCheck={false} disabled={disabled}
                placeholder={accountEmail} className="font-mono text-xs"
                onChange={(event) => onChange({ ...draft, allowedSendersText: event.target.value })}
              />
              <p className="text-xs leading-relaxed text-muted-foreground">
                {m.community_bots_email_allowed_senders_hint()}
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="bot-email-folder">{m.community_bots_email_folder_label()}</Label>
              <Input
                id="bot-email-folder" data-testid={tid.botEmailFolderInput} className={control}
                value={draft.folderOrLabel} maxLength={EMAIL_FOLDER_MAX_LENGTH} placeholder={m.home_preview_inbox()}
                autoComplete="off" disabled={disabled}
                onChange={(event) => onChange({ ...draft, folderOrLabel: event.target.value })}
              />
              <p className="text-xs leading-relaxed text-muted-foreground">{m.community_bots_email_folder_hint()}</p>
            </div>

            <PolicyRadioGroup
              label={m.community_bots_email_read_scope_label({ botName })}
              name="email-read-scope"
              value={draft.readScope}
              options={getReadScopeOptions()}
              disabled={disabled}
              testIdFor={tid.botEmailReadScope}
              onChange={(readScope) => onChange({ ...draft, readScope })}
            />
          </div>
        ) : null}
      </div>
    </div>
  )
}
