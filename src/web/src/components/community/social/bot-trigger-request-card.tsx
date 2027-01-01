"use client"

import * as m from "#paraglide/messages"
import { useId, useState } from "react"
import { triggerMobileHaptic } from "@/lib/mobile-haptics"
import {
  BOT_WEBHOOK_PROVIDER_META,
  BOT_WEBHOOK_SECRET_MAX_LENGTH,
  BOT_WEBHOOK_SECRET_MIN_LENGTH,
  BotTriggerDecisionSchema,
  isFeishuFamilyProvider,
  type BotTriggerRequestPayload,
} from "@alook/shared"
import { CircleCheck, Smartphone } from "@/components/icons/lucide"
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
import { getWebhookProviderCopy } from "@/lib/community/bots/webhook-provider-copy"
import { tid } from "@/lib/community/testids"
import { isAbortError } from "@/lib/errors"
import { isOwnerSignCancelled } from "@/lib/owner-auth/egress-stub"
import { ApprovalHiddenCharsNotice, createApprovalTextFormatter } from "./approval-hidden-chars-notice"
import {
  actionEyebrow,
  approveButtonLabel,
  BotTriggerProposalDetails,
  hasBotTriggerProposalHiddenChars,
  hasOtherUpdateFields,
  providerAcceptsOwnerSecretsOnCard,
} from "./bot-trigger-proposal-details"
import { OwnerApprovalCardHeader, OwnerApprovalCardShell } from "./owner-approval-card-shell"

type TrimmedTriggerCredentials = {
  botToken: string
  signingSecret: string
  feishuAppId: string
  feishuAppSecret: string
  feishuVerificationToken: string
  feishuEncryptKey: string
}

function validateTriggerApprovalCredentials(
  request: BotTriggerRequestPayload,
  providerLabel: string,
  isUpdateCredentials: boolean,
  creds: TrimmedTriggerCredentials,
  hasEmailCredentials: boolean,
): string | null {
  const meta = BOT_WEBHOOK_PROVIDER_META[request.provider]
  const shortOptionalSecret =
    creds.signingSecret.length > 0 && creds.signingSecret.length < BOT_WEBHOOK_SECRET_MIN_LENGTH
  if (request.action === "create") {
    if (request.provider === "telegram" && !creds.botToken) {
      return m.community_social_bot_trigger_err_telegram_token()
    }
    if (isFeishuFamilyProvider(request.provider)) {
      if (!creds.feishuAppId) return m.community_social_bot_trigger_err_app_id({ provider: providerLabel })
      if (!creds.feishuAppSecret) return m.community_social_bot_trigger_err_app_secret({ provider: providerLabel })
    }
    if (request.provider === "slack") {
      if (creds.signingSecret.length < BOT_WEBHOOK_SECRET_MIN_LENGTH) {
        return m.community_social_bot_trigger_err_slack_secret_min({ min: BOT_WEBHOOK_SECRET_MIN_LENGTH })
      }
      if (!creds.botToken) return m.community_social_bot_trigger_err_slack_token_prefix()
    }
    if (meta.category === "webhook" && meta.secretMode === "external" && shortOptionalSecret) {
      return m.community_social_bot_trigger_err_security_key_min({ min: BOT_WEBHOOK_SECRET_MIN_LENGTH })
    }
    return null
  }
  if (!isUpdateCredentials) return null

  if (shortOptionalSecret) {
    return m.community_social_bot_trigger_err_security_key_min({ min: BOT_WEBHOOK_SECRET_MIN_LENGTH })
  }
  if (request.provider === "slack" && creds.botToken.length > 0 && !creds.botToken.startsWith("xoxb-")) {
    return m.community_social_bot_trigger_err_slack_token_prefix()
  }
  const anyCredentialProvided = hasEmailCredentials || Object.values(creds).some((value) => value.length > 0)
  const serverOrQrRotatedUpdate = meta.secretMode === "generated" || request.provider === "wechat"
  if (!serverOrQrRotatedUpdate && !anyCredentialProvided && request.update && !hasOtherUpdateFields(request.update)) {
    return m.community_social_bot_trigger_err_fill_one_field()
  }
  return null
}

function approvedSummaryCopy(request: BotTriggerRequestPayload): string {
  if (request.action === "delete") return m.community_social_bot_trigger_removed()
  if (request.action === "allow_sender") {
    return request.result?.added === false
      ? m.community_social_bot_trigger_sender_already_allowed()
      : m.community_social_bot_trigger_sender_added()
  }
  if (request.action === "update") return m.community_social_bot_trigger_changes_applied()
  return m.community_social_bot_trigger_connection_ready()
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
  const [credentials, setCredentials] = useState<TrimmedTriggerCredentials>(() => ({
    botToken: "",
    signingSecret: "",
    feishuAppId: request.create?.feishuAppId ?? request.update?.feishuAppId ?? "",
    feishuAppSecret: "",
    feishuVerificationToken: "",
    feishuEncryptKey: "",
  }))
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

  const matchedDecision = localDecision?.botTrigger.requestId === request.requestId ? localDecision : null
  const effectiveRequest = request.status !== "pending" ? request : (matchedDecision?.botTrigger ?? request)
  const meta = BOT_WEBHOOK_PROVIDER_META[effectiveRequest.provider]
  const providerCopy = getWebhookProviderCopy(effectiveRequest.provider)
  const pending = effectiveRequest.status === "pending"
  const isOwner = viewerUserId === effectiveRequest.ownerUserId
  const actionable = pending && isOwner

  const isUpdateCredentials =
    effectiveRequest.action === "update" && Boolean(effectiveRequest.update?.updateCredentials)
  const showSecretInputs =
    actionable &&
    providerAcceptsOwnerSecretsOnCard(effectiveRequest.action, effectiveRequest.provider, isUpdateCredentials)

  const isEmail = effectiveRequest.category === "email"
  const isBusy = decide.isPending || connectEmail.isPending
  const mutationError =
    actionable && !isAbortError(decide.error) && !isOwnerSignCancelled(decide.error) ? decide.error : null
  const displayError = validationError ?? mutationError?.message ?? null

  const triggerId =
    matchedDecision?.webhook?.id ?? effectiveRequest.result?.triggerId ?? effectiveRequest.targetTriggerId ?? null
  const revealedUrl = matchedDecision?.webhookUrl
  const revealedSecret = matchedDecision?.signingSecret ?? null
  const needsPostExternalSecret =
    effectiveRequest.action === "create" && meta.category === "webhook" && meta.secretMode === "external"
  const hasSavedExternalSecret = postExternalSecretSaved || Boolean(matchedDecision?.webhook?.hasSigningSecret)
  const showCredentialsPanel =
    effectiveRequest.status === "approved" &&
    Boolean(revealedUrl || revealedSecret || (matchedDecision && needsPostExternalSecret))

  const activePairingCode =
    pairingOverride ?? matchedDecision?.pairingCode ?? matchedDecision?.webhook?.pairingCode ?? null
  const botUsername = matchedDecision?.webhook?.botUsername ?? effectiveRequest.result?.botUsername ?? null
  const showPairingPanel = effectiveRequest.status === "approved" && Boolean(activePairingCode)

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
        setQrStartError(getErrorMessage(cause, m.community_bots_webhook_err_wechat_qr()))
      }
    }
  }

  const executeEmailConnect = async (
    targetTriggerId: string,
    emailCreds: { accountEmail: string; appPassword: string },
    fallbackError: string,
  ) => {
    const outcome = await runEmailConnectSafely(
      (id, input) => connectEmail.mutateAsync({ triggerId: id, ...input }),
      targetTriggerId,
      emailCreds,
      fallbackError,
    )
    if (!outcome.ok) {
      if (!outcome.aborted && outcome.error) setPostEmailConnectError(outcome.error)
      return
    }
    setEmailAppPassword("")
    setPostEmailConnectError(null)
    setConnectedEmailAddress(outcome.accountEmail)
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

    const creds = Object.fromEntries(
      Object.entries(credentials).map(([key, value]) => [key, value.trim()]),
    ) as TrimmedTriggerCredentials

    let validatedEmailConnect: { accountEmail: string; appPassword: string } | null = null
    if (isEmail && showSecretInputs) {
      const checked = validateEmailCredentials(emailAddress, emailAppPassword)
      if (!checked.ok) {
        setValidationError(checked.error)
        return
      }
      validatedEmailConnect = checked.credentials
    }

    const credError = validateTriggerApprovalCredentials(
      effectiveRequest,
      providerCopy.label,
      isUpdateCredentials,
      creds,
      Boolean(validatedEmailConnect),
    )
    if (credError) {
      setValidationError(credError)
      return
    }

    const decisionBody = {
      decision: "approve" as const,
      ...(creds.signingSecret ? { signingSecret: creds.signingSecret } : {}),
      ...(creds.botToken ? { botToken: creds.botToken } : {}),
      ...(creds.feishuAppId &&
      isFeishuFamilyProvider(effectiveRequest.provider) &&
      (effectiveRequest.action === "create" || isUpdateCredentials)
        ? { feishuAppId: creds.feishuAppId }
        : {}),
      ...(creds.feishuAppSecret ? { feishuAppSecret: creds.feishuAppSecret } : {}),
      ...(creds.feishuVerificationToken ? { feishuVerificationToken: creds.feishuVerificationToken } : {}),
      ...(creds.feishuEncryptKey ? { feishuEncryptKey: creds.feishuEncryptKey } : {}),
    }

    const parsedBody = BotTriggerDecisionSchema.safeParse(decisionBody)
    if (!parsedBody.success) {
      setValidationError(m.community_social_bot_trigger_err_check_details())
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
      if (res.webhook?.hasSigningSecret) setPostExternalSecretSaved(true)
      const createdTriggerId = res.webhook?.id ?? res.botTrigger.result?.triggerId ?? null
      if (validatedEmailConnect && res.botTrigger.status === "approved" && createdTriggerId) {
        await executeEmailConnect(
          createdTriggerId,
          validatedEmailConnect,
          m.community_social_bot_trigger_err_approved_verify_gmail(),
        )
        return
      }
      if (
        res.botTrigger.status === "approved" &&
        res.botTrigger.provider === "wechat" &&
        (res.botTrigger.action === "create" || (res.botTrigger.action === "update" && isUpdateCredentials)) &&
        createdTriggerId
      ) {
        setQrOpen(true)
        if (res.webhook?.machineOnline !== false) void triggerStartWeChatQr(createdTriggerId)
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
      if (updated.webhook.pairingCode) setPairingOverride(updated.webhook.pairingCode)
    } catch (cause) {
      if (!isAbortError(cause)) {
        setPairingRefreshError(getErrorMessage(cause, m.community_bots_trigger_err_refresh_code()))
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
    await executeEmailConnect(triggerId, checked.credentials, m.community_social_bot_trigger_err_connect_gmail())
  }

  const renderEmailInputs = (suffix: string, isEdit: boolean, disabled: boolean) => (
    <EmailAccountCredentialInputs
      idPrefix={`${idPrefix}-${suffix}`}
      accountEmail={emailAddress}
      appPassword={emailAppPassword}
      onAccountEmailChange={setEmailAddress}
      onAppPasswordChange={setEmailAppPassword}
      isEdit={isEdit}
      alreadyConnected={false}
      disabled={disabled}
      compact
      testIds={{
        accountEmail: tid.botTriggerEmailAddressInput,
        appPassword: tid.botTriggerEmailAppPasswordInput,
      }}
    />
  )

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
  const safe = createApprovalTextFormatter()
  const safeDisplayName = safe.format(displayName)
  const safeReason = safe.format(effectiveRequest.reason)
  const safeBotUsername = botUsername ? safe.format(botUsername) : null
  const rawConnectedEmail =
    connectedEmailAddress ??
    matchedDecision?.webhook?.accountEmail ??
    effectiveRequest.result?.accountEmail ??
    effectiveRequest.create?.accountEmail
  const safeConnectedEmail = rawConnectedEmail ? safe.format(rawConnectedEmail) : null
  const rawConnectedMachine = matchedDecision?.webhook?.machineName ?? effectiveRequest.result?.machineName
  const safeConnectedMachine = rawConnectedMachine ? safe.format(rawConnectedMachine) : null
  const hasHiddenChars = safe.hasHiddenChars || hasBotTriggerProposalHiddenChars(effectiveRequest)

  return (
    <OwnerApprovalCardShell
      ariaLabel={m.community_social_bot_trigger_request_aria()}
      cardAriaLabel={safeDisplayName}
      testId={tid.botTriggerRequestCard}
      requestStatus={effectiveRequest.status}
      requestAction={effectiveRequest.action}
      pending={pending}
      actionable={actionable}
      form={{ onSubmit: () => { void handleApprove() } }}
      error={displayError}
      actionBar={{
        busy: isBusy,
        declining: decide.isPending && decide.variables?.decision === "decline",
        approveType: "submit",
        approveVariant: effectiveRequest.action === "delete" ? "destructive" : "default",
        approveLabel: approveButtonLabel(
          effectiveRequest,
          connectEmail.isPending || (decide.isPending && decide.variables?.decision === "approve"),
        ),
        approveTestId: tid.botTriggerApprove,
        declineTestId: tid.botTriggerDecline,
        onDecline: () => { void handleDecline() },
      }}
    >
      <OwnerApprovalCardHeader
        icon={
          <div className="grid size-9 shrink-0 place-items-center rounded-lg border border-border/70 bg-secondary/50">
            <WebhookProviderIcon provider={effectiveRequest.provider} className="size-4" />
          </div>
        }
        eyebrow={actionEyebrow(effectiveRequest, providerCopy.label)}
        status={effectiveRequest.status}
        title={safeDisplayName}
      />

      <OverlayScrollArea
        className="flex min-h-0 flex-col"
        viewportProps={{
          tabIndex: 0,
          "aria-label": m.community_social_bot_trigger_reason_aria({ name: safeDisplayName }),
        }}
        viewportClassName={
          "max-h-20 overscroll-y-contain rounded-sm pr-1 outline-none " +
          "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        }
      >
        <p className="wrap-anywhere whitespace-pre-wrap text-xs leading-5 text-muted-foreground">{safeReason}</p>
      </OverlayScrollArea>

      <BotTriggerProposalDetails
        request={effectiveRequest}
        showFeishuAppIdRow={!showSecretInputs || !isFeishuFamilyProvider(effectiveRequest.provider)}
        showEmailAccountRow={!showSecretInputs}
        showSecretInputs={showSecretInputs}
      />

      <ApprovalHiddenCharsNotice visible={hasHiddenChars} />

      {showSecretInputs ? (
        <div className="space-y-3 pt-1">
          {isEmail ? (
            renderEmailInputs("email", isUpdateCredentials, isBusy)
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
              values={credentials}
              onChange={(field, value) => setCredentials((prev) => ({ ...prev, [field]: value }))}
            />
          ) : (
            <>
              <MonoInputField
                id={`${idPrefix}-webhook-secret`}
                label={
                  isUpdateCredentials
                    ? m.community_bots_webhook_security_key_label()
                    : m.community_social_bot_trigger_security_key_optional()
                }
                testId={tid.botTriggerSigningSecretInput}
                value={credentials.signingSecret}
                onChange={(value) => setCredentials((prev) => ({ ...prev, signingSecret: value }))}
                maxLength={BOT_WEBHOOK_SECRET_MAX_LENGTH}
                placeholder={providerCopy.secretPlaceholder}
                disabled={decide.isPending}
                compact
              />
              {!isUpdateCredentials ? (
                <p className="text-xs leading-5 text-muted-foreground">
                  {m.community_social_bot_trigger_approve_first_hint({ provider: providerCopy.label })}
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {showCredentialsPanel ? (
        <div data-testid={tid.botTriggerCredentialsPanel} className="space-y-3 pt-1">
          {revealedUrl || revealedSecret ? (
            <p className="text-xs leading-5 text-muted-foreground">
              {m.community_social_bot_trigger_copy_once_hint({ provider: providerCopy.label })}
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
              label={m.community_bots_webhook_security_key_label()}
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

          {providerCopy.setupSteps.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <DisclosureToggle
                open={postSetupStepsOpen}
                onToggle={() => setPostSetupStepsOpen((open) => !open)}
                label={m.community_social_bot_trigger_setup_steps({ provider: providerCopy.label })}
                compact
              />
              {postSetupStepsOpen ? (
                <SetupStepsList label={providerCopy.label} steps={providerCopy.setupSteps} boxed />
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {showPairingPanel && activePairingCode ? (
        <div data-testid={tid.botTriggerPairingPanel} className="space-y-2.5 pt-1">
          <ImPairingCodeWell
            sourceKey={`bot-trigger-pair:${effectiveRequest.provider}:${activePairingCode}`}
            provider={effectiveRequest.provider}
            code={activePairingCode}
            botUsername={safeBotUsername}
            refreshing={refreshPairing.isPending}
            refreshError={pairingRefreshError}
            onRefresh={() => { void handleRefreshPairing() }}
            codeTestId={tid.botTriggerPairingCode}
            refreshTestId={tid.botTriggerPairingRefresh}
            compact
          />
        </div>
      ) : null}

      {isWeChatApproved && triggerId ? (
        qrOpen ? (
          <div data-testid={tid.botTriggerQrPanel} className="space-y-3 pt-1">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-foreground">
                {m.community_social_bot_trigger_wechat_qr_heading()}
              </p>
              <span className="text-xs text-muted-foreground">
                {m.community_social_bot_trigger_wechat_dms_only()}
              </span>
            </div>
            <WeChatQrStage
              botId={effectiveRequest.requesterId}
              triggerId={triggerId}
              machineName={matchedDecision?.webhook?.machineName ?? null}
              machineOnline={matchedDecision?.webhook?.machineOnline ?? null}
              starting={startImQr.isPending}
              startError={qrStartError}
              onGenerate={() => { void triggerStartWeChatQr(triggerId) }}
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
                ? m.community_social_bot_trigger_wechat_connected()
                : m.community_social_bot_trigger_wechat_finish_phone()}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 text-xs"
              data-testid={tid.botTriggerQrOpen}
              onClick={() => setQrOpen(true)}
            >
              <Smartphone aria-hidden className="size-3.5" />
              {m.community_social_bot_trigger_wechat_scan_qr()}
            </Button>
          </div>
        )
      ) : null}

      {effectiveRequest.status === "approved" && !showCredentialsPanel && !showPairingPanel && !isWeChatApproved ? (
        isEmail &&
        (effectiveRequest.action === "create" ||
          (effectiveRequest.action === "update" && Boolean(effectiveRequest.update?.updateCredentials))) ? (
          isEmailConnected ? (
            <div className="flex items-start gap-2 pt-1 text-xs">
              <CircleCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-status-online" />
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="font-medium text-foreground">
                  {m.community_bots_webhook_toast_connected_name({ name: providerCopy.label })}
                </p>
                <p className="wrap-break-word leading-5 text-muted-foreground">
                  {[
                    safeConnectedEmail,
                    safeConnectedMachine
                      ? m.community_bots_trigger_subtitle_via_machine({ machine: safeConnectedMachine })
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
              {renderEmailInputs("post-email", false, connectEmail.isPending)}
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
                onClick={() => { void handlePostEmailConnect() }}
              >
                {connectEmail.isPending
                  ? m.community_machines_state_connecting()
                  : postEmailConnectError
                    ? m.community_social_bot_trigger_retry_connect({ provider: providerCopy.label })
                    : m.agents_detail_cta_connect({ name: providerCopy.label })}
              </Button>
            </div>
          ) : (
            <div className="pt-1 text-xs text-muted-foreground">
              {m.community_social_bot_trigger_finish_on_computer({ provider: providerCopy.label })}
            </div>
          )
        ) : (
          <div className="pt-1 text-xs text-muted-foreground">{approvedSummaryCopy(effectiveRequest)}</div>
        )
      ) : null}
    </OwnerApprovalCardShell>
  )
}
