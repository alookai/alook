"use client"

import { agents_detail_cta_connect } from "#paraglide/messages/agents_detail_cta_connect"
import { community_machines_state_connecting } from "#paraglide/messages/community_machines_state_connecting"
import {
  community_social_bot_trigger_changes_applied,
} from "#paraglide/messages/community_social_bot_trigger_changes_applied"
import {
  community_social_bot_trigger_connection_ready,
} from "#paraglide/messages/community_social_bot_trigger_connection_ready"
import {
  community_social_bot_trigger_approve_reconnect,
} from "#paraglide/messages/community_social_bot_trigger_approve_reconnect"
import {
  community_social_bot_trigger_approve_rotate,
} from "#paraglide/messages/community_social_bot_trigger_approve_rotate"
import { community_social_bot_trigger_removed } from "#paraglide/messages/community_social_bot_trigger_removed"
import { community_social_bot_trigger_rotating } from "#paraglide/messages/community_social_bot_trigger_rotating"
import {
  community_social_bot_trigger_retry_connect,
} from "#paraglide/messages/community_social_bot_trigger_retry_connect"
import {
  community_social_bot_trigger_security_key_optional,
} from "#paraglide/messages/community_social_bot_trigger_security_key_optional"
import {
  community_social_bot_trigger_sender_added,
} from "#paraglide/messages/community_social_bot_trigger_sender_added"
import {
  community_social_bot_trigger_sender_already_allowed,
} from "#paraglide/messages/community_social_bot_trigger_sender_already_allowed"
import { community_social_bot_trigger_setup_steps } from "#paraglide/messages/community_social_bot_trigger_setup_steps"
import {
  community_social_bot_trigger_wechat_connected,
} from "#paraglide/messages/community_social_bot_trigger_wechat_connected"
import {
  community_social_bot_trigger_wechat_finish_phone,
} from "#paraglide/messages/community_social_bot_trigger_wechat_finish_phone"
import { community_social_email_status_declined } from "#paraglide/messages/community_social_email_status_declined"
import { community_social_request_approved } from "#paraglide/messages/community_social_request_approved"
import { community_social_request_decline } from "#paraglide/messages/community_social_request_decline"
import { community_social_request_declining } from "#paraglide/messages/community_social_request_declining"
import { community_bots_webhook_security_key_label } from "#paraglide/messages/community_bots_webhook_security_key_label"
import { community_social_bot_trigger_approve_first_hint } from "#paraglide/messages/community_social_bot_trigger_approve_first_hint"
import { community_social_bot_trigger_copy_once_hint } from "#paraglide/messages/community_social_bot_trigger_copy_once_hint"
import { community_social_bot_trigger_finish_on_computer } from "#paraglide/messages/community_social_bot_trigger_finish_on_computer"
import { community_social_bot_trigger_request_aria } from "#paraglide/messages/community_social_bot_trigger_request_aria"
import { community_social_bot_trigger_wechat_dms_only } from "#paraglide/messages/community_social_bot_trigger_wechat_dms_only"
import { community_social_bot_trigger_wechat_qr_heading } from "#paraglide/messages/community_social_bot_trigger_wechat_qr_heading"
import { community_social_bot_trigger_wechat_scan_qr } from "#paraglide/messages/community_social_bot_trigger_wechat_scan_qr"
import { community_social_waiting_bot_owner_approval } from "#paraglide/messages/community_social_waiting_bot_owner_approval"
import { useId, useState } from "react"
import { triggerMobileHaptic } from "@/lib/mobile-haptics"
import {
  BOT_WEBHOOK_PROVIDER_META,
  BOT_WEBHOOK_SECRET_MAX_LENGTH,
  BOT_WEBHOOK_SECRET_MIN_LENGTH,
  BotTriggerDecisionSchema,
  isFeishuFamilyProvider,
  type BotTriggerRequestPayload,
  type BotWebhookProvider,
} from "@alook/shared"
import { Check, CircleCheck, Smartphone, X } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ScrollArea as OverlayScrollArea } from "@/components/ui/scroll-area"
import {
  EmailAccountCredentialInputs,
  formatEmailOutboundPolicyLabel,
  runEmailConnectSafely,
  validateEmailCredentials,
} from "@/components/community/bots/bot-email-trigger-fields"
import {
  CopyableWellField,
  DisclosureToggle,
  ExternalSecretSaveForm,
  ImPairingCodeWell,
  ImProviderCredentialFields,
  MonoInputField,
  SetupStepsList,
  triggerUrlLabel,
  WeChatQrStage,
} from "@/components/community/bots/bot-trigger-shared"
import { WebhookProviderIcon } from "@/components/community/bots/webhook-provider-icon"
import {
  useBotTriggerConnectEmail,
  useBotTriggerDecision,
  useBotTriggerRefreshPairingCode,
  useBotTriggerSaveExternalSecret,
  useBotTriggerStartImQr,
  type BotTriggerDecisionResponse,
} from "@/hooks/community/mutations/bot-trigger-request"
import { getErrorMessage } from "@/lib/api/client"
import { tid } from "@/lib/community/testids"
import { isAbortError } from "@/lib/errors"
import { isOwnerSignCancelled } from "@/lib/owner-auth/egress-stub"
import { BotTriggerProposalDetails } from "./bot-trigger-proposal-details"

function actionEyebrow(request: BotTriggerRequestPayload, providerLabel: string): string {
  const pending = request.status === "pending"
  const isIm = request.category === "im"
  const isEmail = request.category === "email"
  const kindLabel = isEmail ? "email connection" : isIm ? "chat connection" : "app connection"
  switch (request.action) {
    case "create":
      return pending
        ? `New ${providerLabel} ${kindLabel}`
        : `${providerLabel} ${kindLabel}`
    case "update":
      return pending
        ? `Update ${providerLabel} ${isEmail || isIm ? "connection" : "app connection"}`
        : `${providerLabel} ${isEmail || isIm ? "connection" : "app connection"} update`
    case "allow_sender":
      return pending ? `Allow ${providerLabel} sender` : `${providerLabel} sender access`
    case "delete":
      return pending
        ? `Delete ${providerLabel} ${isEmail || isIm ? "connection" : "app connection"}`
        : `${providerLabel} ${isEmail || isIm ? "connection" : "app connection"} removal`
  }
}

function approveButtonLabel(
  request: Pick<BotTriggerRequestPayload, "action" | "category" | "provider" | "update">,
  pending: boolean,
): string {
  if (
    request.category === "email" &&
    (request.action === "create" || (request.action === "update" && Boolean(request.update?.updateCredentials)))
  ) {
    return pending ? "Connecting…" : "Approve & connect"
  }
  if (request.action === "update") {
    const meta = BOT_WEBHOOK_PROVIDER_META[request.provider]
    if (request.provider === "wechat" && Boolean(request.update?.updateCredentials)) {
      return pending
        ? community_machines_state_connecting()
        : community_social_bot_trigger_approve_reconnect()
    }
    if (
      Boolean(request.update?.rotateCredentials) ||
      (Boolean(request.update?.updateCredentials) && meta.secretMode === "generated")
    ) {
      return pending
        ? community_social_bot_trigger_rotating()
        : community_social_bot_trigger_approve_rotate()
    }
  }
  switch (request.action) {
    case "create":
      return pending ? "Creating…" : "Approve & create"
    case "update":
      return pending ? "Updating…" : "Approve changes"
    case "allow_sender":
      return pending ? "Allowing…" : "Allow sender"
    case "delete":
      return pending ? "Removing…" : "Remove connection"
  }
}

function hasOtherUpdateFields(update: NonNullable<BotTriggerRequestPayload["update"]>): boolean {
  return (
    update.name !== undefined ||
    update.enabled !== undefined ||
    update.eventFilter !== undefined ||
    update.payloadFilter !== undefined ||
    update.coalesce !== undefined ||
    update.instruction !== undefined ||
    update.requireSecret !== undefined ||
    update.rotateCredentials === true ||
    update.feishuRegion !== undefined ||
    update.feishuAppId !== undefined ||
    update.accessPolicy !== undefined ||
    update.allowedSenders !== undefined ||
    update.requireMentionInGroups !== undefined ||
    update.regeneratePairingCode === true ||
    update.accountEmail !== undefined ||
    update.folderOrLabel !== undefined ||
    update.outboundPolicy !== undefined ||
    update.readScope !== undefined
  )
}

function providerAcceptsOwnerSecretsOnCard(
  action: BotTriggerRequestPayload["action"],
  provider: BotWebhookProvider,
  updateCredentials: boolean,
): boolean {
  const meta = BOT_WEBHOOK_PROVIDER_META[provider]
  if (meta.category === "email") {
    return action === "create" || (action === "update" && updateCredentials)
  }
  if (action === "create") {
    if (provider === "telegram" || isFeishuFamilyProvider(provider) || provider === "slack") return true
    if (meta.category === "webhook" && meta.secretMode === "external") return true
    return false
  }
  if (action === "update" && updateCredentials) {
    return provider !== "wechat" && meta.secretMode !== "generated"
  }
  return false
}

export function BotTriggerRequestCard({
  request,
  messageId,
  viewerUserId,
}: {
  request: BotTriggerRequestPayload
  messageId: string
  viewerUserId?: string
}) {
  const idPrefix = useId()
  const decide = useBotTriggerDecision()
  const saveExternalSecret = useBotTriggerSaveExternalSecret(request.requesterId)
  const refreshPairing = useBotTriggerRefreshPairingCode(request.requesterId)
  const startImQr = useBotTriggerStartImQr(request.requesterId)
  const connectEmail = useBotTriggerConnectEmail(request.requesterId)

  const [localDecision, setLocalDecision] = useState<BotTriggerDecisionResponse | null>(null)
  const [validationError, setValidationError] = useState<string | null>(null)

  const [botToken, setBotToken] = useState("")
  const [signingSecret, setSigningSecret] = useState("")
  const [feishuAppId, setFeishuAppId] = useState(
    () => request.create?.feishuAppId ?? request.update?.feishuAppId ?? "",
  )
  const [feishuAppSecret, setFeishuAppSecret] = useState("")
  const [feishuVerificationToken, setFeishuVerificationToken] = useState("")
  const [feishuEncryptKey, setFeishuEncryptKey] = useState("")
  const [emailAddress, setEmailAddress] = useState(
    () => request.create?.accountEmail ?? request.update?.accountEmail ?? "",
  )
  const [emailAppPassword, setEmailAppPassword] = useState("")
  const [connectedEmailAddress, setConnectedEmailAddress] = useState<string | null>(null)
  const [postEmailConnectError, setPostEmailConnectError] = useState<string | null>(null)

  const [postExternalSecret, setPostExternalSecret] = useState("")
  const [postExternalSecretSaved, setPostExternalSecretSaved] = useState(false)
  const [postSetupStepsOpen, setPostSetupStepsOpen] = useState(false)

  const [pairingOverride, setPairingOverride] = useState<string | null>(null)
  const [pairingRefreshError, setPairingRefreshError] = useState<string | null>(null)

  const [qrOpen, setQrOpen] = useState(false)
  const [qrStartError, setQrStartError] = useState<string | null>(null)

  const matchedDecision =
    localDecision?.botTrigger.requestId === request.requestId ? localDecision : null
  const effectiveRequest =
    request.status !== "pending" ? request : (matchedDecision?.botTrigger ?? request)
  const meta = BOT_WEBHOOK_PROVIDER_META[effectiveRequest.provider]
  const pending = effectiveRequest.status === "pending"
  const isOwner = viewerUserId === effectiveRequest.ownerUserId
  const actionable = pending && isOwner

  const isUpdateCredentials =
    effectiveRequest.action === "update" && Boolean(effectiveRequest.update?.updateCredentials)
  const showSecretInputs =
    actionable &&
    providerAcceptsOwnerSecretsOnCard(
      effectiveRequest.action,
      effectiveRequest.provider,
      isUpdateCredentials,
    )

  const isEmail = effectiveRequest.category === "email"
  const isBusy = decide.isPending || connectEmail.isPending
  const mutationError = actionable && !isAbortError(decide.error) && !isOwnerSignCancelled(decide.error)
    ? decide.error
    : null
  const displayError = validationError ?? mutationError?.message ?? null

  const triggerId =
    matchedDecision?.webhook?.id ??
    effectiveRequest.result?.triggerId ??
    effectiveRequest.targetTriggerId ??
    null
  const revealedUrl = matchedDecision?.webhookUrl
  const revealedSecret = matchedDecision?.signingSecret ?? null
  const needsPostExternalSecret =
    effectiveRequest.action === "create" &&
    meta.category === "webhook" &&
    meta.secretMode === "external"
  const hasSavedExternalSecret =
    postExternalSecretSaved || Boolean(matchedDecision?.webhook?.hasSigningSecret)
  const showCredentialsPanel =
    effectiveRequest.status === "approved" &&
    Boolean(revealedUrl || revealedSecret || (matchedDecision && needsPostExternalSecret))

  const activePairingCode =
    pairingOverride ?? matchedDecision?.pairingCode ?? matchedDecision?.webhook?.pairingCode ?? null
  const botUsername =
    matchedDecision?.webhook?.botUsername ?? effectiveRequest.result?.botUsername ?? null
  const showPairingPanel =
    effectiveRequest.status === "approved" && Boolean(activePairingCode)

  const isWeChatApproved =
    effectiveRequest.status === "approved" &&
    effectiveRequest.provider === "wechat" &&
    effectiveRequest.action !== "delete" &&
    isOwner &&
    Boolean(triggerId)

  const triggerStartWeChatQr = async (targetTriggerId: string) => {
    setQrStartError(null)
    try {
      await startImQr.mutateAsync({ triggerId: targetTriggerId })
    } catch (cause) {
      if (!isAbortError(cause)) {
        setQrStartError(getErrorMessage(cause, "Could not generate a WeChat QR code. Try again."))
      }
    }
  }

  const handleDecline = async () => {
    if (decide.isPending) return
    setValidationError(null)
    try {
      const res = await decide.mutateAsync({
        requestId: effectiveRequest.requestId,
        messageId,
        decision: "decline",
        triggerRequest: effectiveRequest,
      })
      triggerMobileHaptic("warning")
      setLocalDecision(res)
    } catch {
      // Displayed via decide.error
    }
  }

  const handleApprove = async () => {
    if (isBusy) return
    setValidationError(null)

    const trimmedBotToken = botToken.trim()
    const trimmedSigningSecret = signingSecret.trim()
    const trimmedFeishuAppId = feishuAppId.trim()
    const trimmedFeishuAppSecret = feishuAppSecret.trim()
    const trimmedFeishuVerifyToken = feishuVerificationToken.trim()
    const trimmedFeishuEncryptKey = feishuEncryptKey.trim()

    let validatedEmailConnect: { accountEmail: string; appPassword: string } | null = null
    if (isEmail && showSecretInputs) {
      const checked = validateEmailCredentials(emailAddress, emailAppPassword)
      if (!checked.ok) {
        setValidationError(checked.error)
        return
      }
      validatedEmailConnect = checked.credentials
    }

    if (effectiveRequest.action === "create") {
      if (effectiveRequest.provider === "telegram" && !trimmedBotToken) {
        setValidationError("Telegram Bot Token is required.")
        return
      }
      if (isFeishuFamilyProvider(effectiveRequest.provider)) {
        if (!trimmedFeishuAppId) {
          setValidationError(`${meta.label} App ID is required.`)
          return
        }
        if (!trimmedFeishuAppSecret) {
          setValidationError(`${meta.label} App Secret is required.`)
          return
        }
      }
      if (effectiveRequest.provider === "slack") {
        if (trimmedSigningSecret.length < BOT_WEBHOOK_SECRET_MIN_LENGTH) {
          setValidationError(
            `Slack Signing Secret must be at least ${BOT_WEBHOOK_SECRET_MIN_LENGTH} characters.`,
          )
          return
        }
        if (!trimmedBotToken) {
          setValidationError("Enter your Slack Bot Token (starts with xoxb-).")
          return
        }
      }
      if (
        meta.category === "webhook" &&
        meta.secretMode === "external" &&
        trimmedSigningSecret.length > 0 &&
        trimmedSigningSecret.length < BOT_WEBHOOK_SECRET_MIN_LENGTH
      ) {
        setValidationError(
          `Security key must be at least ${BOT_WEBHOOK_SECRET_MIN_LENGTH} characters.`,
        )
        return
      }
    } else if (isUpdateCredentials) {
      if (
        trimmedSigningSecret.length > 0 &&
        trimmedSigningSecret.length < BOT_WEBHOOK_SECRET_MIN_LENGTH
      ) {
        setValidationError(
          `Security key must be at least ${BOT_WEBHOOK_SECRET_MIN_LENGTH} characters.`,
        )
        return
      }
      if (
        effectiveRequest.provider === "slack" &&
        trimmedBotToken.length > 0 &&
        !trimmedBotToken.startsWith("xoxb-")
      ) {
        setValidationError("Enter your Slack Bot Token (starts with xoxb-).")
        return
      }
      const anyCredentialProvided = Boolean(
        validatedEmailConnect ||
          trimmedBotToken ||
          trimmedSigningSecret ||
          trimmedFeishuAppId ||
          trimmedFeishuAppSecret ||
          trimmedFeishuVerifyToken ||
          trimmedFeishuEncryptKey,
      )
      const serverOrQrRotatedUpdate =
        meta.secretMode === "generated" || effectiveRequest.provider === "wechat"
      if (
        !serverOrQrRotatedUpdate &&
        !anyCredentialProvided &&
        effectiveRequest.update &&
        !hasOtherUpdateFields(effectiveRequest.update)
      ) {
        setValidationError("Fill in at least one updated field before approving.")
        return
      }
    }

    const decisionBody = {
      decision: "approve" as const,
      ...(trimmedSigningSecret ? { signingSecret: trimmedSigningSecret } : {}),
      ...(trimmedBotToken ? { botToken: trimmedBotToken } : {}),
      ...(trimmedFeishuAppId &&
      isFeishuFamilyProvider(effectiveRequest.provider) &&
      (effectiveRequest.action === "create" || isUpdateCredentials)
        ? { feishuAppId: trimmedFeishuAppId }
        : {}),
      ...(trimmedFeishuAppSecret ? { feishuAppSecret: trimmedFeishuAppSecret } : {}),
      ...(trimmedFeishuVerifyToken ? { feishuVerificationToken: trimmedFeishuVerifyToken } : {}),
      ...(trimmedFeishuEncryptKey ? { feishuEncryptKey: trimmedFeishuEncryptKey } : {}),
    }

    const parsedBody = BotTriggerDecisionSchema.safeParse(decisionBody)
    if (!parsedBody.success) {
      setValidationError("Check the details you entered and try again.")
      return
    }

    try {
      const res = await decide.mutateAsync({
        requestId: effectiveRequest.requestId,
        messageId,
        triggerRequest: effectiveRequest,
        ...parsedBody.data,
      })
      triggerMobileHaptic("success")
      setLocalDecision(res)
      if (res.webhook?.hasSigningSecret) {
        setPostExternalSecretSaved(true)
      }
      const createdTriggerId = res.webhook?.id ?? res.botTrigger.result?.triggerId ?? null
      if (validatedEmailConnect && res.botTrigger.status === "approved" && createdTriggerId) {
        const outcome = await runEmailConnectSafely(
          (id, input) => connectEmail.mutateAsync({ triggerId: id, ...input }),
          createdTriggerId,
          validatedEmailConnect,
          "Approved, but could not verify your Google App Password. Retry below.",
        )
        if (!outcome.ok) {
          if (!outcome.aborted && outcome.error) setPostEmailConnectError(outcome.error)
          return
        }
        setEmailAppPassword("")
        setPostEmailConnectError(null)
        setConnectedEmailAddress(outcome.accountEmail)
      }
      if (
        res.botTrigger.status === "approved" &&
        res.botTrigger.provider === "wechat" &&
        (res.botTrigger.action === "create" ||
          (res.botTrigger.action === "update" && isUpdateCredentials)) &&
        createdTriggerId
      ) {
        setQrOpen(true)
        if (res.webhook?.machineOnline !== false) {
          void triggerStartWeChatQr(createdTriggerId)
        }
      }
    } catch {
      // Displayed via decide.error; card stays pending so owner can retry.
    }
  }

  const handleRefreshPairing = async () => {
    if (!triggerId || refreshPairing.isPending) return
    setPairingRefreshError(null)
    try {
      const updated = await refreshPairing.mutateAsync({ triggerId })
      if (updated.webhook.pairingCode) {
        setPairingOverride(updated.webhook.pairingCode)
      }
    } catch (cause) {
      if (!isAbortError(cause)) {
        setPairingRefreshError(
          getErrorMessage(cause, "Could not generate a new pairing code. Try again."),
        )
      }
    }
  }

  const handlePostEmailConnect = async () => {
    if (!triggerId || connectEmail.isPending) return
    setPostEmailConnectError(null)
    const checked = validateEmailCredentials(emailAddress, emailAppPassword)
    if (!checked.ok) {
      setPostEmailConnectError(checked.error)
      return
    }
    const outcome = await runEmailConnectSafely(
      (id, input) => connectEmail.mutateAsync({ triggerId: id, ...input }),
      triggerId,
      checked.credentials,
      "Could not connect Gmail. Make sure your computer is online and try again.",
    )
    if (!outcome.ok) {
      if (!outcome.aborted && outcome.error) setPostEmailConnectError(outcome.error)
      return
    }
    setEmailAppPassword("")
    setConnectedEmailAddress(outcome.accountEmail)
  }

  const isEmailConnected = Boolean(
    !postEmailConnectError &&
      !connectEmail.isPending &&
      (connectedEmailAddress ||
        (!isUpdateCredentials &&
          (matchedDecision?.webhook?.connectionStatus === "connected" ||
            effectiveRequest.result?.connectionStatus === "connected"))),
  )

  const urlLabel = triggerUrlLabel(effectiveRequest.provider)
  const displayName = effectiveRequest.result?.name ?? effectiveRequest.targetName

  const cardBody = (
    <article
      className="relative flex w-full min-w-0 flex-col gap-2.5 rounded-xl border border-border bg-card p-3"
      aria-label={displayName}
    >
      <div className="flex items-start gap-2.5">
        <div className="grid size-9 shrink-0 place-items-center rounded-lg border border-border/70 bg-secondary/50">
          <WebhookProviderIcon provider={effectiveRequest.provider} className="size-4" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-xs font-medium text-muted-foreground">
              {actionEyebrow(effectiveRequest, meta.label)}
            </span>
            {!pending ? (
              <Badge
                variant="secondary"
                className={
                  effectiveRequest.status === "approved"
                    ? "shrink-0 gap-1 text-approval-pass"
                    : "shrink-0 gap-1 text-destructive"
                }
              >
                {effectiveRequest.status === "approved" ? (
                  <Check aria-hidden className="size-3" />
                ) : (
                  <X aria-hidden className="size-3" />
                )}
                <span>
                  {effectiveRequest.status === "approved"
                    ? community_social_request_approved()
                    : community_social_email_status_declined()}
                </span>
              </Badge>
            ) : null}
          </div>
          <p
            title={displayName}
            className="truncate text-sm font-semibold leading-snug tracking-tight text-foreground"
          >
            {displayName}
          </p>
        </div>
      </div>

      <OverlayScrollArea
        className="flex min-h-0 flex-col"
        viewportProps={{ tabIndex: 0, "aria-label": `${displayName} reason` }}
        viewportClassName={
          "max-h-20 overscroll-y-contain rounded-sm pr-1 outline-none " +
          "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        }
      >
        <p className="wrap-anywhere whitespace-pre-wrap text-xs leading-5 text-muted-foreground">
          {effectiveRequest.reason}
        </p>
      </OverlayScrollArea>

      <BotTriggerProposalDetails
        request={effectiveRequest}
        showFeishuAppIdRow={!showSecretInputs || !isFeishuFamilyProvider(effectiveRequest.provider)}
        showEmailAccountRow={!showSecretInputs}
        showSecretInputs={showSecretInputs}
      />

      {showSecretInputs ? (
        <div className="space-y-3 pt-1">
          {isEmail ? (
            <EmailAccountCredentialInputs
              idPrefix={`${idPrefix}-email`}
              accountEmail={emailAddress}
              appPassword={emailAppPassword}
              onAccountEmailChange={setEmailAddress}
              onAppPasswordChange={setEmailAppPassword}
              isEdit={isUpdateCredentials}
              alreadyConnected={false}
              disabled={isBusy}
              compact
              testIds={{
                accountEmail: tid.botTriggerEmailAddressInput,
                appPassword: tid.botTriggerEmailAppPasswordInput,
              }}
            />
          ) : effectiveRequest.provider === "telegram" ||
          isFeishuFamilyProvider(effectiveRequest.provider) ||
          effectiveRequest.provider === "slack" ? (
            <ImProviderCredentialFields
              provider={effectiveRequest.provider}
              mode="card"
              isEdit={isUpdateCredentials}
              disabled={decide.isPending}
              idPrefix={idPrefix}
              testIds={{
                botToken: tid.botTriggerBotTokenInput,
                signingSecret: tid.botTriggerSigningSecretInput,
                feishuAppId: tid.botTriggerFeishuAppIdInput,
                feishuAppSecret: tid.botTriggerFeishuAppSecretInput,
                feishuVerificationToken: tid.botTriggerFeishuVerificationTokenInput,
                feishuEncryptKey: tid.botTriggerFeishuEncryptKeyInput,
              }}
              values={{ botToken, signingSecret, feishuAppId, feishuAppSecret, feishuVerificationToken, feishuEncryptKey }}
              onChange={(field, value) => ({
                botToken: setBotToken,
                signingSecret: setSigningSecret,
                feishuAppId: setFeishuAppId,
                feishuAppSecret: setFeishuAppSecret,
                feishuVerificationToken: setFeishuVerificationToken,
                feishuEncryptKey: setFeishuEncryptKey,
              }[field](value))}
            />
          ) : (
            <>
              <MonoInputField
                id={`${idPrefix}-webhook-secret`}
                label={
                  isUpdateCredentials
                    ? community_bots_webhook_security_key_label()
                    : community_social_bot_trigger_security_key_optional()
                }
                testId={tid.botTriggerSigningSecretInput}
                value={signingSecret}
                onChange={setSigningSecret}
                maxLength={BOT_WEBHOOK_SECRET_MAX_LENGTH}
                placeholder={meta.secretPlaceholder}
                disabled={decide.isPending}
                compact
              />
              {!isUpdateCredentials ? (
                <p className="text-xs leading-5 text-muted-foreground">
                  {community_social_bot_trigger_approve_first_hint({ provider: meta.label })}
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {showCredentialsPanel ? (
        <div
          data-testid={tid.botTriggerCredentialsPanel}
          className="space-y-3 pt-1"
        >
          {revealedUrl || revealedSecret ? (
            <p className="text-xs leading-5 text-muted-foreground">
              {community_social_bot_trigger_copy_once_hint({ provider: meta.label })}
            </p>
          ) : null}

          {revealedUrl ? (
            <CopyableWellField
              id={`${idPrefix}-revealed-url`}
              label={urlLabel}
              value={revealedUrl}
              testId={tid.botTriggerUrlValue}
              compact
            />
          ) : null}

          {revealedSecret ? (
            <CopyableWellField
              id={`${idPrefix}-revealed-secret`}
              label={community_bots_webhook_security_key_label()}
              value={revealedSecret}
              testId={tid.botTriggerSecretValue}
              compact
            />
          ) : null}

          {needsPostExternalSecret && (hasSavedExternalSecret || (isOwner && triggerId)) ? (
            <ExternalSecretSaveForm
              id={`${idPrefix}-post-external-secret`}
              provider={effectiveRequest.provider}
              saved={hasSavedExternalSecret}
              saving={saveExternalSecret.isPending}
              value={postExternalSecret}
              onChange={setPostExternalSecret}
              onSave={async (secret) => {
                if (!triggerId) return
                await saveExternalSecret.mutateAsync({ triggerId, signingSecret: secret })
                setPostExternalSecretSaved(true)
              }}
              inputTestId={tid.botTriggerExternalSecretInput}
              saveTestId={tid.botTriggerExternalSecretSave}
              compact
            />
          ) : null}

          {meta.setupSteps.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <DisclosureToggle
                open={postSetupStepsOpen}
                onToggle={() => setPostSetupStepsOpen((open) => !open)}
                label={community_social_bot_trigger_setup_steps({ provider: meta.label })}
                compact
              />
              {postSetupStepsOpen ? (
                <SetupStepsList label={meta.label} steps={meta.setupSteps} boxed />
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {showPairingPanel && activePairingCode ? (
        <div
          data-testid={tid.botTriggerPairingPanel}
          className="space-y-2.5 pt-1"
        >
          <ImPairingCodeWell
            sourceKey={`bot-trigger-pair:${effectiveRequest.provider}:${activePairingCode}`}
            provider={effectiveRequest.provider}
            code={activePairingCode}
            botUsername={botUsername}
            refreshing={refreshPairing.isPending}
            refreshError={pairingRefreshError}
            onRefresh={() => {
              void handleRefreshPairing()
            }}
            codeTestId={tid.botTriggerPairingCode}
            refreshTestId={tid.botTriggerPairingRefresh}
            compact
          />
        </div>
      ) : null}

      {isWeChatApproved && triggerId ? (
        qrOpen ? (
          <div
            data-testid={tid.botTriggerQrPanel}
            className="space-y-3 pt-1"
          >
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-foreground">{community_social_bot_trigger_wechat_qr_heading()}</p>
              <span className="text-xs text-muted-foreground">{community_social_bot_trigger_wechat_dms_only()}</span>
            </div>
            <WeChatQrStage
              botId={effectiveRequest.requesterId}
              triggerId={triggerId}
              machineName={matchedDecision?.webhook?.machineName ?? null}
              machineOnline={matchedDecision?.webhook?.machineOnline ?? null}
              starting={startImQr.isPending}
              startError={qrStartError}
              onGenerate={() => {
                void triggerStartWeChatQr(triggerId)
              }}
              svgTestId={tid.botTriggerQrSvg}
              statusTestId={tid.botTriggerQrStatus}
              generateTestId={tid.botTriggerQrGenerate}
              compact
            />
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="text-xs text-muted-foreground">
              {effectiveRequest.result?.connectionStatus === "connected"
                ? community_social_bot_trigger_wechat_connected()
                : community_social_bot_trigger_wechat_finish_phone()}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 text-xs"
              data-testid={tid.botTriggerQrOpen}
              onClick={() => {
                setQrOpen(true)
              }}
            >
              <Smartphone aria-hidden className="size-3.5" />
              {community_social_bot_trigger_wechat_scan_qr()}
            </Button>
          </div>
        )
      ) : null}

      {effectiveRequest.status === "approved" &&
      !showCredentialsPanel &&
      !showPairingPanel &&
      !isWeChatApproved ? (
        isEmail &&
        (effectiveRequest.action === "create" ||
          (effectiveRequest.action === "update" && Boolean(effectiveRequest.update?.updateCredentials))) ? (
          isEmailConnected ? (
            <div className="flex items-start gap-2 pt-1 text-xs">
              <CircleCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-status-online" />
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="font-medium text-foreground">{meta.label} connected</p>
                <p className="wrap-break-word leading-5 text-muted-foreground">
                  {[
                    connectedEmailAddress ??
                      matchedDecision?.webhook?.accountEmail ??
                      effectiveRequest.result?.accountEmail ??
                      effectiveRequest.create?.accountEmail,
                    (matchedDecision?.webhook?.machineName ?? effectiveRequest.result?.machineName)
                      ? `via ${matchedDecision?.webhook?.machineName ?? effectiveRequest.result?.machineName}`
                      : null,
                    formatEmailOutboundPolicyLabel(
                      matchedDecision?.webhook?.outboundPolicy ??
                        effectiveRequest.result?.outboundPolicy ??
                        effectiveRequest.create?.outboundPolicy,
                    ),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </div>
            </div>
          ) : isOwner && triggerId ? (
            <div className="space-y-3 pt-1">
              <EmailAccountCredentialInputs
                idPrefix={`${idPrefix}-post-email`}
                accountEmail={emailAddress}
                appPassword={emailAppPassword}
                onAccountEmailChange={setEmailAddress}
                onAppPasswordChange={setEmailAppPassword}
                isEdit={false}
                alreadyConnected={false}
                disabled={connectEmail.isPending}
                compact
                testIds={{
                  accountEmail: tid.botTriggerEmailAddressInput,
                  appPassword: tid.botTriggerEmailAppPasswordInput,
                }}
              />
              {postEmailConnectError ? (
                <p role="alert" className="wrap-anywhere text-xs text-destructive">
                  {postEmailConnectError}
                </p>
              ) : null}
              <Button
                type="button"
                size="sm"
                className="h-9 sm:h-8"
                disabled={connectEmail.isPending}
                onClick={() => {
                  void handlePostEmailConnect()
                }}
              >
                {connectEmail.isPending
                  ? community_machines_state_connecting()
                  : postEmailConnectError
                    ? community_social_bot_trigger_retry_connect({ provider: meta.label })
                    : agents_detail_cta_connect({ name: meta.label })}
              </Button>
            </div>
          ) : (
            <div className="pt-1 text-xs text-muted-foreground">
              {community_social_bot_trigger_finish_on_computer({ provider: meta.label })}
            </div>
          )
        ) : (
          <div className="pt-1 text-xs text-muted-foreground">
            {effectiveRequest.action === "delete"
              ? community_social_bot_trigger_removed()
              : effectiveRequest.action === "allow_sender"
                ? effectiveRequest.result?.added === false
                  ? community_social_bot_trigger_sender_already_allowed()
                  : community_social_bot_trigger_sender_added()
                : effectiveRequest.action === "update"
                  ? community_social_bot_trigger_changes_applied()
                  : community_social_bot_trigger_connection_ready()}
          </div>
        )
      ) : null}
    </article>
  )

  return (
    <section
      className="flex w-full max-w-100 min-w-0 flex-col gap-2"
      aria-label={community_social_bot_trigger_request_aria()}
      data-testid={tid.botTriggerRequestCard}
      data-message-interactive-surface=""
      data-request-status={effectiveRequest.status}
      data-request-action={effectiveRequest.action}
    >
      {actionable ? (
        <form
          className="flex flex-col gap-2"
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            void handleApprove()
          }}
        >
          {cardBody}
          {displayError ? (
            <p role="alert" className="wrap-anywhere text-sm text-destructive">
              {displayError}
            </p>
          ) : null}
          <div className="flex justify-start gap-2" aria-busy={isBusy}>
            <Button
              type="submit"
              size="default"
              variant={effectiveRequest.action === "delete" ? "destructive" : "default"}
              disabled={isBusy}
              data-testid={tid.botTriggerApprove}
            >
              {approveButtonLabel(
                effectiveRequest,
                connectEmail.isPending || (decide.isPending && decide.variables?.decision === "approve"),
              )}
            </Button>
            <Button
              type="button"
              size="default"
              variant="ghost"
              disabled={isBusy}
              data-testid={tid.botTriggerDecline}
              onClick={() => {
                void handleDecline()
              }}
            >
              {decide.isPending && decide.variables?.decision === "decline"
                ? community_social_request_declining()
                : community_social_request_decline()}
            </Button>
          </div>
        </form>
      ) : (
        <>
          {cardBody}
          {pending ? (
            <p role="status" className="text-xs font-medium text-muted-foreground">
              {community_social_waiting_bot_owner_approval()}
            </p>
          ) : null}
        </>
      )}
    </section>
  )
}
