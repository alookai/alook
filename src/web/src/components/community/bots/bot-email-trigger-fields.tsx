"use client"

import { community_bots_email_address_label } from "#paraglide/messages/community_bots_email_address_label"
import { community_bots_email_address_placeholder } from "#paraglide/messages/community_bots_email_address_placeholder"
import {
  community_bots_email_allowed_senders_hint,
} from "#paraglide/messages/community_bots_email_allowed_senders_hint"
import {
  community_bots_email_allowed_senders_label,
} from "#paraglide/messages/community_bots_email_allowed_senders_label"
import { community_bots_email_app_password_guide } from "#paraglide/messages/community_bots_email_app_password_guide"
import {
  community_bots_email_app_password_keep_placeholder,
} from "#paraglide/messages/community_bots_email_app_password_keep_placeholder"
import { community_bots_email_app_password_label } from "#paraglide/messages/community_bots_email_app_password_label"
import {
  community_bots_email_app_password_optional_label,
} from "#paraglide/messages/community_bots_email_app_password_optional_label"
import {
  community_bots_email_app_password_placeholder,
} from "#paraglide/messages/community_bots_email_app_password_placeholder"
import {
  community_bots_email_app_password_spaces_hint,
} from "#paraglide/messages/community_bots_email_app_password_spaces_hint"
import { community_bots_email_folder_hint } from "#paraglide/messages/community_bots_email_folder_hint"
import { community_bots_email_folder_label } from "#paraglide/messages/community_bots_email_folder_label"
import { community_bots_email_hide_password } from "#paraglide/messages/community_bots_email_hide_password"
import { community_bots_email_local_storage_note } from "#paraglide/messages/community_bots_email_local_storage_note"
import { community_bots_email_outbound_ask_desc } from "#paraglide/messages/community_bots_email_outbound_ask_desc"
import { community_bots_email_outbound_ask_label } from "#paraglide/messages/community_bots_email_outbound_ask_label"
import { community_bots_email_outbound_auto_desc } from "#paraglide/messages/community_bots_email_outbound_auto_desc"
import { community_bots_email_outbound_auto_label } from "#paraglide/messages/community_bots_email_outbound_auto_label"
import {
  community_bots_email_outbound_policy_label,
} from "#paraglide/messages/community_bots_email_outbound_policy_label"
import { community_bots_email_read_allowed_desc } from "#paraglide/messages/community_bots_email_read_allowed_desc"
import { community_bots_email_read_folder_desc } from "#paraglide/messages/community_bots_email_read_folder_desc"
import { community_bots_email_read_folder_label } from "#paraglide/messages/community_bots_email_read_folder_label"
import { community_bots_email_read_scope_label } from "#paraglide/messages/community_bots_email_read_scope_label"
import { community_bots_email_show_password } from "#paraglide/messages/community_bots_email_show_password"
import {
  community_bots_trigger_allowed_senders_only,
} from "#paraglide/messages/community_bots_trigger_allowed_senders_only"
import {
  community_settings_server_theme_default,
} from "#paraglide/messages/community_settings_server_theme_default"
import { home_preview_inbox } from "#paraglide/messages/home_preview_inbox"
import {
  community_bots_email_trigger_err_folder_max,
} from "#paraglide/messages/community_bots_email_trigger_err_folder_max"
import {
  community_bots_email_trigger_err_invalid_gmail,
} from "#paraglide/messages/community_bots_email_trigger_err_invalid_gmail"
import {
  community_bots_email_trigger_err_invalid_sender_email,
} from "#paraglide/messages/community_bots_email_trigger_err_invalid_sender_email"
import {
  community_bots_email_trigger_err_password_length,
} from "#paraglide/messages/community_bots_email_trigger_err_password_length"
import {
  community_bots_email_trigger_err_password_required,
} from "#paraglide/messages/community_bots_email_trigger_err_password_required"
import {
  community_bots_email_trigger_err_verify_password,
} from "#paraglide/messages/community_bots_email_trigger_err_verify_password"
import {
  community_bots_email_trigger_outbound_ask,
} from "#paraglide/messages/community_bots_email_trigger_outbound_ask"
import {
  community_bots_email_trigger_scope_entire_folder,
} from "#paraglide/messages/community_bots_email_trigger_scope_entire_folder"
import { useState } from "react"
import {
  DEFAULT_EMAIL_FOLDER_OR_LABEL,
  DEFAULT_EMAIL_OUTBOUND_POLICY,
  DEFAULT_EMAIL_READ_SCOPE,
  EMAIL_FOLDER_MAX_LENGTH,
  normalizeGmailAppPassword,
  normalizeStrictEmailAddress,
  type BotImAccessPolicy,
  type BotWebhookSummary,
  type EmailConnectRequest,
  type EmailConnectResult,
  type EmailOutboundPolicy,
  type EmailReadScope,
} from "@alook/shared"
import { Eye, EyeOff, Lock } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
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

export interface EmailTriggerDraft {
  accountEmail: string
  appPassword: string
  outboundPolicy: EmailOutboundPolicy
  allowedSendersText: string
  folderOrLabel: string
  readScope: EmailReadScope
}

export interface EmailTriggerPayloadFields {
  accountEmail: string
  folderOrLabel: string
  outboundPolicy: EmailOutboundPolicy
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
  return !trimmed || trimmed.toUpperCase() === DEFAULT_EMAIL_FOLDER_OR_LABEL ? home_preview_inbox() : trimmed
}

export const formatEmailOutboundPolicyLabel = (policy: EmailOutboundPolicy | null | undefined): string =>
  policy === "auto_send"
    ? community_bots_email_outbound_auto_label()
    : community_bots_email_trigger_outbound_ask()

export const formatEmailReadScopeLabel = (scope: EmailReadScope | null | undefined): string =>
  scope === "folder"
    ? community_bots_email_trigger_scope_entire_folder()
    : community_bots_trigger_allowed_senders_only()

export function createEmailTriggerDraft(
  webhook?: Pick<BotWebhookSummary, "accountEmail" | "outboundPolicy" | "allowedSenders" | "folderOrLabel" | "readScope">,
): EmailTriggerDraft {
  return {
    accountEmail: webhook?.accountEmail ?? "",
    appPassword: "",
    outboundPolicy: webhook?.outboundPolicy ?? DEFAULT_EMAIL_OUTBOUND_POLICY,
    allowedSendersText: (webhook?.allowedSenders ?? []).join("\n"),
    folderOrLabel: formatEmailFolderLabel(webhook?.folderOrLabel),
    readScope: webhook?.readScope ?? DEFAULT_EMAIL_READ_SCOPE,
  }
}

export const isEmailTriggerDraftDirty = (a: EmailTriggerDraft, b: EmailTriggerDraft): boolean =>
  a.appPassword.length > 0 ||
  a.accountEmail !== b.accountEmail ||
  a.outboundPolicy !== b.outboundPolicy ||
  a.allowedSendersText !== b.allowedSendersText ||
  a.folderOrLabel !== b.folderOrLabel ||
  a.readScope !== b.readScope

export function validateEmailTriggerDraft(
  draft: EmailTriggerDraft,
  options: { isEdit: boolean; alreadyConnected: boolean },
): { ok: true; fields: EmailTriggerPayloadFields; connect?: EmailConnectRequest } | { ok: false; error: string } {
  const accountEmail = normalizeStrictEmailAddress(draft.accountEmail)
  if (!accountEmail) return { ok: false, error: community_bots_email_trigger_err_invalid_gmail() }

  const trimmedPassword = draft.appPassword.trim()
  let connect: EmailConnectRequest | undefined
  if (trimmedPassword.length > 0) {
    const normalized = normalizeAppPasswordInput(trimmedPassword)
    if (!normalized) return { ok: false, error: community_bots_email_trigger_err_password_length() }
    connect = { accountEmail, appPassword: normalized }
  } else if (!options.isEdit || !options.alreadyConnected) {
    return { ok: false, error: community_bots_email_trigger_err_password_required() }
  }

  const allowedSenders: string[] = []
  for (const entry of parseAllowedSendersInput(draft.allowedSendersText)) {
    const normalized = normalizeStrictEmailAddress(entry)
    if (!normalized) {
      return { ok: false, error: community_bots_email_trigger_err_invalid_sender_email({ email: entry }) }
    }
    if (!allowedSenders.includes(normalized)) allowedSenders.push(normalized)
  }
  if (allowedSenders.length === 0) allowedSenders.push(accountEmail)

  const trimmedFolder = draft.folderOrLabel.trim()
  const isDefaultInbox =
    !trimmedFolder ||
    trimmedFolder.toLowerCase() === "inbox" ||
    trimmedFolder === home_preview_inbox()
  const folderOrLabel = isDefaultInbox ? DEFAULT_EMAIL_FOLDER_OR_LABEL : trimmedFolder
  if (folderOrLabel.length > EMAIL_FOLDER_MAX_LENGTH) {
    return {
      ok: false,
      error: community_bots_email_trigger_err_folder_max({ max: EMAIL_FOLDER_MAX_LENGTH }),
    }
  }

  return {
    ok: true,
    fields: {
      accountEmail,
      folderOrLabel,
      outboundPolicy: draft.outboundPolicy,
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
): { ok: true; credentials: EmailConnectRequest } | { ok: false; error: string } {
  const normalizedEmail = normalizeStrictEmailAddress(accountEmail)
  if (!normalizedEmail) {
    return { ok: false, error: community_bots_email_trigger_err_invalid_gmail() }
  }
  const normalizedPassword = normalizeAppPasswordInput(appPassword)
  if (!normalizedPassword) {
    return { ok: false, error: community_bots_email_trigger_err_password_length() }
  }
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
      : { ok: false, error: res.error || community_bots_email_trigger_err_verify_password() }
  } catch (cause) {
    return isAbortError(cause)
      ? { ok: false, aborted: true }
      : { ok: false, error: getErrorMessage(cause, fallbackError) }
  }
}

type PolicyOption<T extends string> = { value: T; label: string; isDefault?: boolean; description: string }

function getOutboundOptions(): readonly PolicyOption<EmailOutboundPolicy>[] {
  return [
    {
      value: "approval_required",
      label: community_bots_email_outbound_ask_label(),
      isDefault: true,
      description: community_bots_email_outbound_ask_desc(),
    },
    {
      value: "auto_send",
      label: community_bots_email_outbound_auto_label(),
      description: community_bots_email_outbound_auto_desc(),
    },
  ]
}

function getReadScopeOptions(): readonly PolicyOption<EmailReadScope>[] {
  return [
    {
      value: "allowed_senders",
      label: community_bots_trigger_allowed_senders_only(),
      isDefault: true,
      description: community_bots_email_read_allowed_desc(),
    },
    {
      value: "folder",
      label: community_bots_email_read_folder_label(),
      description: community_bots_email_read_folder_desc(),
    },
  ]
}

function PolicyRadioGroup<T extends string>({
  label, name, value, options, disabled, testIdFor, onChange,
}: {
  label: string; name: string; value: T; options: readonly PolicyOption<T>[]
  disabled: boolean; testIdFor: (option: T) => string; onChange: (value: T) => void
}) {
  return (
    <div className="space-y-2">
      <Label>{label}</Label>
      <RadioGroup value={value} name={name} aria-label={label} onValueChange={(next) => onChange(next as T)} className="flex flex-col gap-2">
        {options.map((option) => {
          const selected = value === option.value
          return (
            <FieldLabel
              key={option.value}
              variant="option"
              data-selected={selected || undefined}
              data-testid={testIdFor(option.value)}
              className={cn(
                "items-start gap-2.5 p-2.5",
                disabled && "pointer-events-none opacity-40",
              )}
            >
              <RadioGroupItem value={option.value} disabled={disabled} className="mt-0.5 size-3.5" />
              <span className="min-w-0 flex-1 space-y-0.5">
                <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-foreground">
                  <span>{option.label}</span>
                  {option.isDefault ? (
                    <Badge variant="outline" className="text-xs font-normal">
                      {community_settings_server_theme_default()}
                    </Badge>
                  ) : null}
                </span>
                <span className="block text-xs leading-5 text-muted-foreground">{option.description}</span>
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
  idPrefix?: string; accountEmail: string; appPassword: string
  onAccountEmailChange: (value: string) => void; onAppPasswordChange: (value: string) => void
  isEdit: boolean; alreadyConnected: boolean; disabled: boolean; compact?: boolean
  defaultGuideOpen?: boolean; testIds?: { accountEmail?: string; appPassword?: string }
}) {
  const [showPassword, setShowPassword] = useState(false)
  const [guideOpen, setGuideOpen] = useState(defaultGuideOpen ?? false)
  const inputControl = compact ? "h-10 sm:h-8" : control
  const gmailCopy = getWebhookProviderCopy("gmail")
  const needsPassword = !isEdit || !alreadyConnected

  return (
    <div className={compact ? "space-y-3" : "space-y-4"}>
      <div className="space-y-1.5">
        <Label
          htmlFor={`${idPrefix}-address`}
          className={compact ? "text-xs font-medium text-foreground" : undefined}
        >
          {community_bots_email_address_label()}
        </Label>
        <Input
          id={`${idPrefix}-address`}
          data-testid={testIds?.accountEmail ?? tid.botEmailAddressInput}
          type="email"
          className={inputControl}
          value={accountEmail}
          placeholder={community_bots_email_address_placeholder()}
          autoComplete="email" spellCheck={false} required disabled={disabled}
          onChange={(event) => onAccountEmailChange(event.target.value)}
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <DisclosureToggle
          open={guideOpen}
          onToggle={() => setGuideOpen((open) => !open)}
          label={community_bots_email_app_password_guide()}
          compact
        />
        {guideOpen ? <SetupStepsList label={gmailCopy.label} steps={gmailCopy.setupSteps} boxed /> : null}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-app-password`} className={compact ? "text-xs font-medium text-foreground" : undefined}>
          {needsPassword
            ? community_bots_email_app_password_label()
            : community_bots_email_app_password_optional_label()}
        </Label>
        <div className="relative flex items-center">
          <Input
            id={`${idPrefix}-app-password`} data-testid={testIds?.appPassword ?? tid.botEmailAppPasswordInput}
            type={showPassword ? "text" : "password"} className={`${inputControl} pr-10 font-mono text-xs tracking-wider`}
            value={appPassword} maxLength={64} autoComplete="new-password" spellCheck={false}
            placeholder={
              needsPassword
                ? community_bots_email_app_password_placeholder()
                : community_bots_email_app_password_keep_placeholder()
            }
            required={needsPassword} disabled={disabled}
            onChange={(event) => onAppPasswordChange(event.target.value)}
          />
          <IconButton
            type="button" variant="ghost" size="icon-sm" disabled={disabled}
            tooltip={showPassword ? community_bots_email_hide_password() : community_bots_email_show_password()}
            aria-label={showPassword ? community_bots_email_hide_password() : community_bots_email_show_password()}
            className="absolute right-1 size-9 text-muted-foreground hover:text-foreground sm:size-7"
            onClick={() => setShowPassword((visible) => !visible)}
          >
            {showPassword ? <EyeOff className="size-3.5" aria-hidden /> : <Eye className="size-3.5" aria-hidden />}
          </IconButton>
        </div>
        <p className="text-xs leading-5 text-muted-foreground">
          {community_bots_email_app_password_spaces_hint()}
        </p>
        <p className="text-xs leading-5 text-muted-foreground">
          <Lock className="mr-1.5 inline-block size-3 align-[-0.14em] text-status-online" aria-hidden />
          {community_bots_email_local_storage_note()}
        </p>
      </div>
    </div>
  )
}

export function BotEmailTriggerFields({
  botName, draft, onChange, isEdit, alreadyConnected, disabled,
}: {
  botName: string; draft: EmailTriggerDraft; onChange: (next: EmailTriggerDraft) => void
  isEdit: boolean; alreadyConnected: boolean; disabled: boolean
}) {
  return (
    <div className="space-y-7">
      <EmailAccountCredentialInputs
        accountEmail={draft.accountEmail} appPassword={draft.appPassword}
        onAccountEmailChange={(accountEmail) => onChange({ ...draft, accountEmail })}
        onAppPasswordChange={(appPassword) => onChange({ ...draft, appPassword })}
        isEdit={isEdit} alreadyConnected={alreadyConnected} disabled={disabled}
      />
      <PolicyRadioGroup
        label={community_bots_email_outbound_policy_label({ botName })}
        name="email-outbound-policy"
        value={draft.outboundPolicy}
        options={getOutboundOptions()}
        disabled={disabled}
        testIdFor={tid.botEmailOutboundPolicy}
        onChange={(outboundPolicy) => onChange({ ...draft, outboundPolicy })}
      />
      <div className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="bot-email-allowed-senders">
            {community_bots_email_allowed_senders_label()}
          </Label>
          <Textarea
            id="bot-email-allowed-senders" data-testid={tid.botEmailAllowedSendersInput}
            rows={2} value={draft.allowedSendersText} spellCheck={false} disabled={disabled}
            placeholder={draft.accountEmail.trim() || community_bots_email_address_placeholder()}
            className="font-mono text-xs"
            onChange={(event) => onChange({ ...draft, allowedSendersText: event.target.value })}
          />
          <p className="text-xs leading-5 text-muted-foreground">
            {community_bots_email_allowed_senders_hint()}
          </p>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="bot-email-folder">
            {community_bots_email_folder_label()}
          </Label>
          <Input
            id="bot-email-folder"
            data-testid={tid.botEmailFolderInput}
            className={control}
            value={draft.folderOrLabel}
            maxLength={EMAIL_FOLDER_MAX_LENGTH}
            placeholder={home_preview_inbox()}
            autoComplete="off"
            disabled={disabled}
            onChange={(event) => onChange({ ...draft, folderOrLabel: event.target.value })}
          />
          <p className="text-xs leading-5 text-muted-foreground">
            {community_bots_email_folder_hint()}
          </p>
        </div>

        <PolicyRadioGroup
          label={community_bots_email_read_scope_label({ botName })}
          name="email-read-scope"
          value={draft.readScope}
          options={getReadScopeOptions()}
          disabled={disabled}
          testIdFor={tid.botEmailReadScope}
          onChange={(readScope) => onChange({ ...draft, readScope })}
        />
      </div>
    </div>
  )
}
