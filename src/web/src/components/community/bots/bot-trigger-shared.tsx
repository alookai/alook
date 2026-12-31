"use client"

import { common_action_copy } from "#paraglide/messages/common_action_copy"
import { common_state_copied } from "#paraglide/messages/common_state_copied"
import { community_bots_trigger_app_id_optional } from "#paraglide/messages/community_bots_trigger_app_id_optional"
import { community_bots_trigger_app_secret_label } from "#paraglide/messages/community_bots_trigger_app_secret_label"
import { community_bots_trigger_app_secret_new } from "#paraglide/messages/community_bots_trigger_app_secret_new"
import {
  community_bots_trigger_app_secret_replace,
} from "#paraglide/messages/community_bots_trigger_app_secret_replace"
import { community_bots_trigger_bot_token_label } from "#paraglide/messages/community_bots_trigger_bot_token_label"
import { community_bots_trigger_bot_token_new } from "#paraglide/messages/community_bots_trigger_bot_token_new"
import {
  community_bots_trigger_bot_token_replace,
} from "#paraglide/messages/community_bots_trigger_bot_token_replace"
import { community_bots_trigger_clear_event } from "#paraglide/messages/community_bots_trigger_clear_event"
import { community_bots_trigger_clear_match_rules } from "#paraglide/messages/community_bots_trigger_clear_match_rules"
import { community_bots_trigger_connected_via } from "#paraglide/messages/community_bots_trigger_connected_via"
import { community_bots_trigger_copy_err_enter } from "#paraglide/messages/community_bots_trigger_copy_err_enter"
import { community_bots_trigger_copy_err_manual } from "#paraglide/messages/community_bots_trigger_copy_err_manual"
import { community_bots_trigger_copy_pairing_code } from "#paraglide/messages/community_bots_trigger_copy_pairing_code"
import { community_bots_trigger_event_filter } from "#paraglide/messages/community_bots_trigger_event_filter"
import { community_bots_trigger_feishu_enc_label } from "#paraglide/messages/community_bots_trigger_feishu_enc_label"
import { community_bots_trigger_feishu_enc_ph } from "#paraglide/messages/community_bots_trigger_feishu_enc_ph"
import { community_bots_trigger_feishu_sec_hint } from "#paraglide/messages/community_bots_trigger_feishu_sec_hint"
import { community_bots_trigger_feishu_sec_toggle } from "#paraglide/messages/community_bots_trigger_feishu_sec_toggle"
import { community_bots_trigger_feishu_ver_label } from "#paraglide/messages/community_bots_trigger_feishu_ver_label"
import { community_bots_trigger_feishu_ver_ph } from "#paraglide/messages/community_bots_trigger_feishu_ver_ph"
import { community_bots_trigger_key_saved } from "#paraglide/messages/community_bots_trigger_key_saved"
import { community_bots_trigger_open_handle } from "#paraglide/messages/community_bots_trigger_open_handle"
import { community_bots_trigger_pair_expired } from "#paraglide/messages/community_bots_trigger_pair_expired"
import {
  community_bots_trigger_pair_generate_hint,
} from "#paraglide/messages/community_bots_trigger_pair_generate_hint"
import { community_bots_trigger_pair_im_hint } from "#paraglide/messages/community_bots_trigger_pair_im_hint"
import { community_bots_trigger_pair_tg_hint } from "#paraglide/messages/community_bots_trigger_pair_tg_hint"
import { community_bots_trigger_paste_key_from } from "#paraglide/messages/community_bots_trigger_paste_key_from"
import { community_bots_trigger_qr_error } from "#paraglide/messages/community_bots_trigger_qr_error"
import { community_bots_trigger_qr_expired } from "#paraglide/messages/community_bots_trigger_qr_expired"
import { community_bots_trigger_qr_generate } from "#paraglide/messages/community_bots_trigger_qr_generate"
import { community_bots_trigger_qr_generate_new } from "#paraglide/messages/community_bots_trigger_qr_generate_new"
import { community_bots_trigger_qr_generating } from "#paraglide/messages/community_bots_trigger_qr_generating"
import { community_bots_trigger_qr_refresh } from "#paraglide/messages/community_bots_trigger_qr_refresh"
import { community_bots_trigger_qr_rescan } from "#paraglide/messages/community_bots_trigger_qr_rescan"
import { community_bots_trigger_qr_scan_hint } from "#paraglide/messages/community_bots_trigger_qr_scan_hint"
import { community_bots_trigger_qr_scanned } from "#paraglide/messages/community_bots_trigger_qr_scanned"
import { community_bots_trigger_qr_scanned_hint } from "#paraglide/messages/community_bots_trigger_qr_scanned_hint"
import { community_bots_trigger_refresh_code } from "#paraglide/messages/community_bots_trigger_refresh_code"
import { community_bots_trigger_secret_keep_ph } from "#paraglide/messages/community_bots_trigger_secret_keep_ph"
import {
  community_bots_trigger_signing_secret_label,
} from "#paraglide/messages/community_bots_trigger_signing_secret_label"
import {
  community_bots_trigger_signing_secret_new,
} from "#paraglide/messages/community_bots_trigger_signing_secret_new"
import {
  community_bots_trigger_signing_secret_replace,
} from "#paraglide/messages/community_bots_trigger_signing_secret_replace"
import {
  community_bots_trigger_slack_token_label,
} from "#paraglide/messages/community_bots_trigger_slack_token_label"
import { community_bots_trigger_slack_token_new } from "#paraglide/messages/community_bots_trigger_slack_token_new"
import {
  community_bots_trigger_slack_token_replace,
} from "#paraglide/messages/community_bots_trigger_slack_token_replace"
import { community_bots_trigger_tg_token_ph } from "#paraglide/messages/community_bots_trigger_tg_token_ph"
import { community_bots_trigger_token_keep_ph } from "#paraglide/messages/community_bots_trigger_token_keep_ph"
import {
  community_bots_trigger_turn_off_dup_limit,
} from "#paraglide/messages/community_bots_trigger_turn_off_dup_limit"
import { community_bots_trigger_verify_account } from "#paraglide/messages/community_bots_trigger_verify_account"
import { community_bots_trigger_waiting_message } from "#paraglide/messages/community_bots_trigger_waiting_message"
import { community_bots_trigger_wechat_qr_hint } from "#paraglide/messages/community_bots_trigger_wechat_qr_hint"
import { community_bots_trigger_wechat_qr_req } from "#paraglide/messages/community_bots_trigger_wechat_qr_req"
import { community_bots_trigger_wechat_start } from "#paraglide/messages/community_bots_trigger_wechat_start"
import { community_bots_webhook_limit_duplicates } from "#paraglide/messages/community_bots_webhook_limit_duplicates"
import { community_bots_webhook_match_rules_all } from "#paraglide/messages/community_bots_webhook_match_rules_all"
import { community_bots_webhook_match_rules_any } from "#paraglide/messages/community_bots_webhook_match_rules_any"
import {
  community_bots_webhook_match_rules_label,
} from "#paraglide/messages/community_bots_webhook_match_rules_label"
import {
  community_onboarding_no_agents_refreshing,
} from "#paraglide/messages/community_onboarding_no_agents_refreshing"
import { community_settings_saving } from "#paraglide/messages/community_settings_saving"
import { community_social_bot_trigger_app_id } from "#paraglide/messages/community_social_bot_trigger_app_id"
import { security_cmd_copy_aria } from "#paraglide/messages/security_cmd_copy_aria"
import { tools_codex_save_prefix } from "#paraglide/messages/tools_codex_save_prefix"
import { useState, type ReactNode } from "react"
import {
  BOT_WEBHOOK_PROVIDER_META, BOT_WEBHOOK_SECRET_MAX_LENGTH, BOT_WEBHOOK_SECRET_MIN_LENGTH,
  BotWebhookUpdateSchema, formatCoalesceSummary, formatPayloadFilterRule, isFeishuFamilyProvider,
  type BotWebhookCoalesce, type BotWebhookPayloadFilter, type BotWebhookProvider,
} from "@alook/shared"
import { Check, CircleCheck, Copy, RefreshCw } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
import { useBotImQrStatus } from "@/hooks/community/use-bot-webhooks"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { getErrorMessage } from "@/lib/api/client"
import { copyTextToClipboard } from "@/lib/clipboard"
import { encodeQrCode } from "@/lib/community/qr-code"
import { isAbortError } from "@/lib/errors"
import { cn } from "@/lib/utils"
import { handleMessageExternalLinkClick } from "@/components/community/messages/markdown/message-external-link"
import {
  DisclosureToggle, MonoInputField, SetupStepsList, TRIGGER_COMPACT_CONTROL_CLASS, TRIGGER_CONTROL_CLASS,
} from "./bot-trigger-primitives"

export { DisclosureToggle, MonoInputField, SetupStepsList, TRIGGER_CONTROL_CLASS }

export function triggerUrlLabel(provider: BotWebhookProvider): string {
  if (isFeishuFamilyProvider(provider)) return "Event Callback URL"
  if (provider === "slack") return "Event Request URL"
  return "Trigger link"
}

function useCopyText(sourceKey: string) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle")
  const source = useCommunityViewSource(sourceKey)

  const copy = async (text: string) => {
    const assert = source.capture()
    try {
      assert()
      await copyTextToClipboard(text)
      assert()
      setCopyState("copied")
    } catch (cause) {
      if (!isAbortError(cause)) {
        try {
          assert()
          setCopyState("error")
        } catch {
          return
        }
      }
    }
  }

  return { copyState, setCopyState, copy }
}

export function CopyableWellField({
  id,
  label,
  value,
  testId,
  compact = false,
}: {
  id: string
  label: string
  value: string
  testId: string
  compact?: boolean
}) {
  const { copyState, copy } = useCopyText(`webhook-copy:${id}`)
  const control = compact ? TRIGGER_COMPACT_CONTROL_CLASS : TRIGGER_CONTROL_CLASS

  return (
    <div
      data-slot="invite-link-well"
      className={compact ? "space-y-1.5 rounded-lg p-2.5" : "space-y-2 rounded-xl p-3"}
    >
      <Label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </Label>
      <div className={compact ? "flex items-center gap-1.5" : "flex items-center gap-2"}>
        <Input
          id={id}
          data-testid={testId}
          className={`${control} min-w-0 flex-1 font-mono text-xs`}
          readOnly
          value={value}
          autoComplete="off"
          spellCheck={false}
          onFocus={(event) => event.target.select()}
        />
        <Button
          type="button"
          variant="ghost"
          size={compact ? "sm" : undefined}
          className={cn(control, "shrink-0 gap-1.5", compact ? "px-2.5" : "px-3")}
          aria-label={security_cmd_copy_aria({ command: label })}
          onClick={() => {
            void copy(value)
          }}
        >
          {copyState === "copied" ? (
            <Check className={compact ? "size-3.5" : "size-4"} aria-hidden />
          ) : (
            <Copy className={compact ? "size-3.5" : "size-4"} aria-hidden />
          )}
          <span>{copyState === "copied" ? common_state_copied() : common_action_copy()}</span>
        </Button>
      </div>
      {copyState === "error" ? (
        <p role="status" className="text-xs text-muted-foreground">
          {community_bots_trigger_copy_err_manual()}
        </p>
      ) : null}
    </div>
  )
}

export function ExternalSecretSaveForm({
  id,
  provider,
  saved,
  saving,
  value,
  onChange,
  onSave,
  inputTestId,
  saveTestId,
  compact = false,
}: {
  id: string
  provider: BotWebhookProvider
  saved: boolean
  saving: boolean
  value: string
  onChange: (value: string) => void
  onSave: (secret: string) => Promise<void>
  inputTestId: string
  saveTestId: string
  compact?: boolean
}) {
  const [error, setError] = useState<string | null>(null)
  const meta = BOT_WEBHOOK_PROVIDER_META[provider]
  const control = compact ? TRIGGER_COMPACT_CONTROL_CLASS : TRIGGER_CONTROL_CLASS

  if (saved) {
    return (
      <p className={cn("flex items-center gap-2 text-foreground", compact ? "text-xs" : "text-sm")}>
        <Check className="size-4 shrink-0 text-status-online" aria-hidden />
        <span>{community_bots_trigger_key_saved({ provider: meta.label })}</span>
      </p>
    )
  }

  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault()
        if (saving) return
        setError(null)
        const parsed = BotWebhookUpdateSchema.safeParse({ signingSecret: value })
        if (!parsed.success || !parsed.data.signingSecret) {
          setError(
            parsed.error?.issues[0]?.message ??
              `Key must be at least ${BOT_WEBHOOK_SECRET_MIN_LENGTH} characters.`,
          )
          return
        }
        void onSave(parsed.data.signingSecret)
          .then(() => {
            onChange("")
          })
          .catch((cause) => {
            if (!isAbortError(cause)) {
              setError(getErrorMessage(cause, "Could not save security key. Try again."))
            }
          })
      }}
    >
      <Label htmlFor={id} className={compact ? "text-xs" : undefined}>
        {community_bots_trigger_paste_key_from({ provider: meta.label })}
      </Label>
      <div className={compact ? "flex items-center gap-1.5" : "flex items-center gap-2"}>
        <Input
          id={id}
          data-testid={inputTestId}
          type="password"
          className={`${control} min-w-0 flex-1 font-mono text-xs`}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          maxLength={BOT_WEBHOOK_SECRET_MAX_LENGTH}
          placeholder={meta.secretPlaceholder}
          autoComplete="new-password"
          disabled={saving}
        />
        <Button
          type="submit"
          variant={compact ? "default" : "secondary"}
          size={compact ? "sm" : undefined}
          className={cn(control, "shrink-0", compact ? undefined : "px-3")}
          data-testid={saveTestId}
          disabled={saving || value.trim().length === 0}
        >
          {saving ? community_settings_saving() : tools_codex_save_prefix().trim()}
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  )
}

export function ImPairingCodeWell({
  sourceKey,
  provider,
  code,
  isExpired = false,
  botUsername,
  refreshing,
  refreshError,
  onRefresh,
  codeTestId,
  refreshTestId,
  compact = false,
}: {
  sourceKey: string
  provider: BotWebhookProvider
  code: string | null
  isExpired?: boolean
  botUsername: string | null
  refreshing: boolean
  refreshError: string | null
  onRefresh: () => void
  codeTestId: string
  refreshTestId: string
  compact?: boolean
}) {
  const { copyState, setCopyState, copy } = useCopyText(sourceKey)
  const meta = BOT_WEBHOOK_PROVIDER_META[provider]
  const formattedCode = code && code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code
  const tgHandle =
    provider === "telegram" && botUsername ? botUsername.replace(/^@/, "") : null
  const control = compact ? TRIGGER_COMPACT_CONTROL_CLASS : TRIGGER_CONTROL_CLASS

  return (
    <>
      <div className={compact ? "space-y-0.5" : "space-y-1 pt-1"}>
        <p className={cn("font-medium text-foreground", compact ? "text-xs" : "text-sm")}>
          {community_bots_trigger_verify_account({ provider: meta.label })}
        </p>
        <p className="text-xs leading-5 text-muted-foreground">
          {tgHandle
            ? community_bots_trigger_pair_tg_hint({ handle: tgHandle })
            : community_bots_trigger_pair_im_hint({ provider: meta.label })}
        </p>
      </div>

      {code && !isExpired ? (
        <div
          data-slot="invite-link-well"
          className={compact ? "space-y-2 rounded-lg p-2.5" : "space-y-2 rounded-xl p-3"}
        >
          <div className="flex items-center justify-between gap-2">
            <span
              data-testid={codeTestId}
              className={cn(
                "font-mono font-semibold tracking-widest text-foreground",
                compact ? "text-lg" : "text-xl",
              )}
            >
              {formattedCode}
            </span>
            <Button
              type="button"
              variant="ghost"
              size={compact ? "sm" : undefined}
              className={cn(control, "shrink-0 gap-1.5", compact ? "px-2.5" : "px-3")}
              aria-label={community_bots_trigger_copy_pairing_code()}
              onClick={() => {
                void copy(code)
              }}
            >
              {copyState === "copied" ? (
                <Check className={compact ? "size-3.5" : "size-4"} aria-hidden />
              ) : (
                <Copy className={compact ? "size-3.5" : "size-4"} aria-hidden />
              )}
              <span>{copyState === "copied" ? common_state_copied() : common_action_copy()}</span>
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="inline-block size-1.5 rounded-full bg-warning" />
              <span>{community_bots_trigger_waiting_message()}</span>
            </span>
            {tgHandle ? (
              <a
                href={`https://t.me/${encodeURIComponent(tgHandle)}?start=${encodeURIComponent(code)}`}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => {
                  void handleMessageExternalLinkClick(event, event.currentTarget.href)
                }}
                className="font-medium text-foreground underline underline-offset-2"
              >
                {community_bots_trigger_open_handle({ handle: tgHandle })}
              </a>
            ) : null}
          </div>

          {copyState === "error" ? (
            <p role="status" className="text-xs text-muted-foreground">
              {community_bots_trigger_copy_err_enter({ code, provider: meta.label })}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="rounded-xl border border-border/70 bg-muted/40 p-3.5">
          <p className="text-xs leading-5 text-muted-foreground">
            {isExpired
              ? community_bots_trigger_pair_expired()
              : community_bots_trigger_pair_generate_hint()}
          </p>
        </div>
      )}

      {refreshError ? (
        <p role="alert" className="text-xs text-destructive">
          {refreshError}
        </p>
      ) : null}

      <div className="flex items-center justify-between gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn(
            "gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground",
            compact ? "-ml-2 h-8" : "h-9 sm:h-7",
          )}
          data-testid={refreshTestId}
          disabled={refreshing}
          onClick={() => {
            setCopyState("idle")
            onRefresh()
          }}
        >
          <RefreshCw className="size-3.5" aria-hidden />
          <span>
            {refreshing ? community_onboarding_no_agents_refreshing() : community_bots_trigger_refresh_code()}
          </span>
        </Button>
      </div>
    </>
  )
}

export function WeChatQrStage({
  botId,
  triggerId,
  machineName,
  machineOnline,
  starting,
  startError,
  initialConnected = false,
  initialAccountLabel = null,
  initialDaemonError = null,
  onGenerate,
  svgTestId,
  statusTestId,
  generateTestId,
  compact = false,
  backAction,
  laterAction,
  doneAction,
}: {
  botId: string
  triggerId: string
  machineName: string | null
  machineOnline: boolean | null
  starting: boolean
  startError: string | null
  initialConnected?: boolean
  initialAccountLabel?: string | null
  initialDaemonError?: string | null
  onGenerate: () => void
  svgTestId: string
  statusTestId: string
  generateTestId: string
  compact?: boolean
  backAction?: ReactNode
  laterAction?: ReactNode
  doneAction?: ReactNode
}) {
  const qrQuery = useBotImQrStatus(botId, triggerId, !starting)
  const qrState = qrQuery.qrState
  const machineLabel = machineName ?? "your machine"
  const isOffline = machineOnline === false || qrState?.connectionStatus === "machine_offline"
  const control = compact ? TRIGGER_COMPACT_CONTROL_CLASS : TRIGGER_CONTROL_CLASS
  const qrSize = compact ? 176 : 200
  const skeletonSizeClass = compact ? "size-44" : "size-50"

  const qrStatus =
    qrState?.qrStatus ??
    (qrState?.connectionStatus === "connected" || initialConnected ? "confirmed" : "idle")
  const qrUrl = qrState?.qrUrl ?? null
  const accountLabel = qrState?.botAccountLabel ?? initialAccountLabel
  const errorText = startError ?? qrState?.error ?? initialDaemonError

  let qrMatrix: ReturnType<typeof encodeQrCode> | null = null
  if (qrUrl && (qrStatus === "pending" || qrStatus === "scanned")) {
    try {
      qrMatrix = encodeQrCode(qrUrl)
    } catch {
      qrMatrix = null
    }
  }

  if (isOffline) {
    return (
      <div className={compact ? "space-y-2.5" : "space-y-4"}>
        <p className={cn("text-warning", compact ? "text-xs" : "text-sm")} data-testid={statusTestId}>
          {community_bots_trigger_wechat_start({ machine: machineLabel })}
        </p>
        <div className={cn("flex gap-2", compact ? "justify-start" : "justify-end")}>
          {backAction}
          <Button
            type="button"
            size={compact ? "sm" : undefined}
            variant={compact ? "secondary" : "default"}
            className={control}
            data-testid={generateTestId}
            disabled
          >
            {community_bots_trigger_qr_generate()}
          </Button>
        </div>
      </div>
    )
  }

  if (starting) {
    return (
      <div
        className={cn("flex flex-col items-center", compact ? "gap-2.5 py-2" : "gap-3 py-4")}
        data-testid={statusTestId}
      >
        <Skeleton className={`${skeletonSizeClass} rounded-xl`} aria-label={community_bots_trigger_qr_generating()} />
        <p className="text-xs text-muted-foreground">
          {community_bots_trigger_wechat_qr_req({ machine: machineLabel })}
        </p>
      </div>
    )
  }

  if (qrStatus === "confirmed") {
    return (
      <div className={compact ? "space-y-2" : "space-y-5 py-2"} data-testid={statusTestId}>
        <div
          className={cn(
            "flex items-center font-medium text-foreground",
            compact ? "gap-2 text-xs" : "gap-2.5 text-sm",
          )}
        >
          <CircleCheck
            className={cn("shrink-0 text-status-online", compact ? "size-4" : "size-5")}
            aria-hidden
          />
          <span>{community_bots_trigger_connected_via({ machine: machineLabel })}</span>
        </div>
        {accountLabel ? (
          <p className="font-mono text-xs text-muted-foreground">{accountLabel}</p>
        ) : null}
        <div className={cn("flex gap-2", compact ? "justify-start" : "justify-end")}>
          <Button
            type="button"
            variant="ghost"
            size={compact ? "sm" : undefined}
            className={compact ? "h-8 px-2 text-xs" : control}
            data-testid={generateTestId}
            onClick={onGenerate}
          >
            {community_bots_trigger_qr_rescan()}
          </Button>
          {doneAction}
        </div>
      </div>
    )
  }

  if (qrStatus === "pending" || qrStatus === "scanned") {
    return (
      <div className={cn("flex flex-col items-center", compact ? "gap-2.5 py-1" : "gap-4 py-2")}>
        <div
          className={cn(
            "relative inline-flex items-center justify-center rounded-xl bg-white shadow-xs",
            compact ? "p-2.5" : "p-3",
          )}
        >
          {qrMatrix ? (
            <svg
              data-testid={svgTestId}
              role="img"
              aria-label="WeChat login QR code"
              viewBox={`0 0 ${qrMatrix.size} ${qrMatrix.size}`}
              width={qrSize}
              height={qrSize}
              shapeRendering="crispEdges"
              className={cn("text-black", qrStatus === "scanned" && "opacity-35")}
            >
              <rect width={qrMatrix.size} height={qrMatrix.size} className="fill-white" />
              <path d={qrMatrix.pathData} fill="currentColor" />
            </svg>
          ) : (
            <div
              className={`flex ${skeletonSizeClass} items-center justify-center text-center text-xs text-black/70`}
            >
              {community_bots_trigger_qr_error()}
            </div>
          )}
          {qrStatus === "scanned" ? (
            <div className="absolute inset-0 flex items-center justify-center p-3 text-center">
              <span className="rounded-lg bg-black/90 px-2.5 py-1 text-xs font-medium text-white">
                {community_bots_trigger_qr_scanned()}
              </span>
            </div>
          ) : null}
        </div>
        <p className="text-center text-xs text-muted-foreground" data-testid={statusTestId}>
          {qrStatus === "scanned"
            ? community_bots_trigger_qr_scanned_hint()
            : community_bots_trigger_qr_scan_hint()}
        </p>
        <div className={cn("flex gap-2", compact ? "justify-center" : "w-full justify-end")}>
          {laterAction}
          <Button
            type="button"
            variant="secondary"
            size={compact ? "sm" : undefined}
            className={control}
            data-testid={generateTestId}
            onClick={onGenerate}
          >
            {community_bots_trigger_qr_refresh()}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className={compact ? "space-y-2.5" : "space-y-4"}>
      {qrStatus === "expired" ? (
        <p className={cn("text-warning", compact ? "text-xs" : "text-sm")} data-testid={statusTestId}>
          {errorText || community_bots_trigger_qr_expired()}
        </p>
      ) : errorText ? (
        <p
          role="alert"
          className={cn("text-destructive", compact ? "text-xs" : "text-sm")}
          data-testid={statusTestId}
        >
          {errorText}
        </p>
      ) : (
        <p
          className={cn("text-muted-foreground", compact ? "text-xs" : "text-sm")}
          data-testid={statusTestId}
        >
          {community_bots_trigger_wechat_qr_hint()}
        </p>
      )}
      <div className={cn("flex gap-2", compact ? "justify-start" : "justify-end")}>
        {backAction}
        <Button
          type="button"
          size={compact ? "sm" : undefined}
          className={control}
          data-testid={generateTestId}
          onClick={onGenerate}
        >
          {qrStatus === "expired" || errorText
            ? community_bots_trigger_qr_generate_new()
            : community_bots_trigger_qr_generate()}
        </Button>
      </div>
    </div>
  )
}

export function TriggerProposalFilterDetails({
  mode,
  eventFilter,
  payloadFilter,
  coalesce,
}: {
  mode: "create" | "update"
  eventFilter?: string[] | null
  payloadFilter?: BotWebhookPayloadFilter | null
  coalesce?: BotWebhookCoalesce | null
}) {
  const showEvent = mode === "update" ? eventFilter !== undefined : Boolean(eventFilter?.length)
  const showPayload =
    mode === "update" ? payloadFilter !== undefined : Boolean(payloadFilter?.rules.length)
  const showCoalesce = mode === "update" ? coalesce !== undefined : Boolean(coalesce)
  if (!showEvent && !showPayload && !showCoalesce) return null

  return (
    <>
      {showEvent ? (
        <div className="space-y-1">
          <p className="text-muted-foreground">{community_bots_trigger_event_filter()}</p>
          {eventFilter && eventFilter.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {eventFilter.map((ev) => (
                <Badge key={ev} variant="outline" className="max-w-full truncate font-mono font-normal">
                  {ev}
                </Badge>
              ))}
            </div>
          ) : (
            <p className="text-foreground">{community_bots_trigger_clear_event()}</p>
          )}
        </div>
      ) : null}

      {showPayload ? (
        <div className="space-y-1">
          <p className="text-muted-foreground">
            {payloadFilter && payloadFilter.rules.length > 0
              ? payloadFilter.match === "any"
                ? community_bots_webhook_match_rules_any()
                : community_bots_webhook_match_rules_all()
              : community_bots_webhook_match_rules_label()}
          </p>
          {payloadFilter && payloadFilter.rules.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {payloadFilter.rules.map((rule, index) => (
                <span
                  key={`${index}:${rule.path}:${rule.op}`}
                  className="inline-block max-w-full wrap-anywhere rounded-md border border-border/75 bg-muted/40 px-2 py-0.5 font-mono text-xs leading-5 text-foreground"
                >
                  {formatPayloadFilterRule(rule)}
                </span>
              ))}
            </div>
          ) : (
            <p className="text-foreground">{community_bots_trigger_clear_match_rules()}</p>
          )}
        </div>
      ) : null}

      {showCoalesce ? (
        <div className="space-y-0.5">
          <p className="text-muted-foreground">{community_bots_webhook_limit_duplicates()}</p>
          <p className={cn("wrap-anywhere text-foreground", coalesce && "font-mono")}>
            {coalesce ? formatCoalesceSummary(coalesce) : community_bots_trigger_turn_off_dup_limit()}
          </p>
        </div>
      ) : null}
    </>
  )
}

type ImCredentialFields = {
  botToken: string
  signingSecret: string
  feishuAppId: string
  feishuAppSecret: string
  feishuVerificationToken: string
  feishuEncryptKey: string
}

export function ImProviderCredentialFields({
  provider,
  mode,
  isEdit,
  disabled,
  idPrefix,
  hasOutboundCredentials = false,
  hasSigningSecret = false,
  testIds,
  values,
  onChange,
}: {
  provider: "telegram" | "feishu" | "lark" | "slack"
  mode: "sheet" | "card"
  isEdit: boolean
  disabled: boolean
  idPrefix: string
  hasOutboundCredentials?: boolean
  hasSigningSecret?: boolean
  testIds: Record<keyof ImCredentialFields, string>
  values: ImCredentialFields
  onChange: (field: keyof ImCredentialFields, value: string) => void
}) {
  const [setupStepsOpen, setSetupStepsOpen] = useState(false)
  const [feishuSecurityOpen, setFeishuSecurityOpen] = useState(false)
  const meta = BOT_WEBHOOK_PROVIDER_META[provider]
  const compact = mode === "card"
  const renderStepsDisclosure = (toggleLabel: string, stepsLabel: string, intro?: string) => (
    <div className={intro ? (compact ? "space-y-1.5" : "space-y-2") : "flex flex-col gap-1.5"}>
      {intro ? <p className="text-xs leading-5 text-muted-foreground">{intro}</p> : null}
      <div className="flex flex-col gap-1.5">
        <DisclosureToggle
          open={setupStepsOpen}
          onToggle={() => setSetupStepsOpen((open) => !open)}
          label={toggleLabel}
          compact={compact}
        />
        {setupStepsOpen ? <SetupStepsList label={stepsLabel} steps={meta.setupSteps} boxed={compact} /> : null}
      </div>
    </div>
  )

  if (provider === "telegram") {
    return (
      <>
        <MonoInputField
          id={`${idPrefix}-tg-token`}
          label={
            compact
              ? isEdit
                ? community_bots_trigger_bot_token_new()
                : community_bots_trigger_bot_token_label()
              : hasOutboundCredentials
                ? community_bots_trigger_bot_token_replace()
                : community_bots_trigger_bot_token_label()
          }
          testId={testIds.botToken}
          value={values.botToken}
          onChange={(value) => onChange("botToken", value)}
          placeholder={
            !compact && hasOutboundCredentials
              ? community_bots_trigger_token_keep_ph()
              : community_bots_trigger_tg_token_ph()
          }
          required={!isEdit}
          disabled={disabled}
          compact={compact}
        />
        {renderStepsDisclosure("How to get a Telegram Bot Token", "Telegram")}
      </>
    )
  }

  if (isFeishuFamilyProvider(provider)) {
    return (
      <>
        <MonoInputField
          id={`${idPrefix}-feishu-appid`}
          label={
            compact && isEdit
              ? community_bots_trigger_app_id_optional()
              : community_social_bot_trigger_app_id()
          }
          testId={testIds.feishuAppId}
          type="text"
          autoComplete="off"
          value={values.feishuAppId}
          onChange={(value) => onChange("feishuAppId", value)}
          placeholder="cli_a1b2c3d4e5f6"
          required={!isEdit}
          disabled={disabled}
          compact={compact}
        />
        <MonoInputField
          id={`${idPrefix}-feishu-secret`}
          label={
            compact
              ? isEdit
                ? community_bots_trigger_app_secret_new()
                : community_bots_trigger_app_secret_label()
              : hasOutboundCredentials
                ? community_bots_trigger_app_secret_replace()
                : community_bots_trigger_app_secret_label()
          }
          testId={testIds.feishuAppSecret}
          value={values.feishuAppSecret}
          onChange={(value) => onChange("feishuAppSecret", value)}
          placeholder={
            !compact && hasOutboundCredentials
              ? community_bots_trigger_secret_keep_ph()
              : meta.secretPlaceholder
          }
          required={!isEdit}
          disabled={disabled}
          compact={compact}
        />
        <div className={compact ? "flex flex-col gap-1.5" : "flex flex-col gap-2"}>
          <DisclosureToggle
            open={feishuSecurityOpen}
            onToggle={() => setFeishuSecurityOpen((open) => !open)}
            label={community_bots_trigger_feishu_sec_toggle()}
            compact={compact}
          />
          {feishuSecurityOpen ? (
            <div className={compact ? "space-y-2.5 pt-1" : "space-y-3 pt-1"}>
              <p className="text-xs leading-5 text-muted-foreground">
                {community_bots_trigger_feishu_sec_hint()}
              </p>
              <MonoInputField
                id={`${idPrefix}-feishu-verify`}
                label={community_bots_trigger_feishu_ver_label()}
                testId={testIds.feishuVerificationToken}
                value={values.feishuVerificationToken}
                onChange={(value) => onChange("feishuVerificationToken", value)}
                placeholder={community_bots_trigger_feishu_ver_ph()}
                disabled={disabled}
                compact
              />
              <MonoInputField
                id={`${idPrefix}-feishu-encrypt`}
                label={community_bots_trigger_feishu_enc_label()}
                testId={testIds.feishuEncryptKey}
                value={values.feishuEncryptKey}
                onChange={(value) => onChange("feishuEncryptKey", value)}
                placeholder={community_bots_trigger_feishu_enc_ph()}
                disabled={disabled}
                compact
              />
            </div>
          ) : null}
        </div>
        {!isEdit
          ? renderStepsDisclosure(
              `How to get a ${meta.label} App ID & Secret`,
              meta.label,
              compact
                ? `Next: Alook creates an Event Callback URL for ${meta.label} Open Platform.`
                : `Next: Alook creates an Event Callback URL for you to paste into ${meta.label} Open Platform.`,
            )
          : !compact
            ? <SetupStepsList label={meta.label} steps={meta.setupSteps} />
            : null}
      </>
    )
  }

  return (
    <>
      <MonoInputField
        id={`${idPrefix}-slack-signing`}
        label={
          compact
            ? isEdit
              ? community_bots_trigger_signing_secret_new()
              : community_bots_trigger_signing_secret_label()
            : hasSigningSecret
              ? community_bots_trigger_signing_secret_replace()
              : community_bots_trigger_signing_secret_label()
        }
        testId={testIds.signingSecret}
        value={values.signingSecret}
        onChange={(value) => onChange("signingSecret", value)}
        maxLength={BOT_WEBHOOK_SECRET_MAX_LENGTH}
        placeholder={
          !compact && hasSigningSecret
            ? community_bots_trigger_secret_keep_ph()
            : meta.secretPlaceholder
        }
        required={!isEdit}
        disabled={disabled}
        compact={compact}
      />
      <MonoInputField
        id={`${idPrefix}-slack-token`}
        label={
          compact
            ? isEdit
              ? community_bots_trigger_slack_token_new()
              : community_bots_trigger_slack_token_label()
            : hasOutboundCredentials
              ? community_bots_trigger_slack_token_replace()
              : community_bots_trigger_slack_token_label()
        }
        testId={testIds.botToken}
        value={values.botToken}
        onChange={(value) => onChange("botToken", value)}
        placeholder={
          !compact && hasOutboundCredentials
            ? community_bots_trigger_token_keep_ph()
            : "xoxb-..."
        }
        required={!isEdit}
        disabled={disabled}
        compact={compact}
      />
      {!isEdit
        ? renderStepsDisclosure(
            "How to get a Slack Signing Secret & Bot Token",
            "Slack",
            compact
              ? "Next: Alook creates an Event Request URL for Slack Event Subscriptions."
              : "Next: Alook creates an Event Request URL to paste into Slack Event Subscriptions.",
          )
        : !compact
          ? <SetupStepsList label="Slack" steps={meta.setupSteps} />
          : null}
    </>
  )
}
