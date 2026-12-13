"use client"

import { useId, useState } from "react"
import {
  BOT_WEBHOOK_PROVIDER_META,
  BOT_WEBHOOK_SECRET_MAX_LENGTH,
  BOT_WEBHOOK_SECRET_MIN_LENGTH,
  BotTriggerDecisionSchema,
  isFeishuFamilyProvider,
  type BotTriggerRequestPayload,
  type BotWebhookProvider,
} from "@alook/shared"
import { Check, Smartphone, X } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ScrollArea as OverlayScrollArea } from "@/components/ui/scroll-area"
import {
  CopyableWellField,
  DisclosureToggle,
  ExternalSecretSaveForm,
  ImPairingCodeWell,
  MonoInputField,
  SetupStepsList,
  triggerUrlLabel,
  WeChatQrStage,
} from "@/components/community/bots/bot-trigger-shared"
import { WebhookProviderIcon } from "@/components/community/bots/webhook-provider-icon"
import {
  useBotTriggerDecision,
  useBotTriggerRefreshPairingCode,
  useBotTriggerSaveExternalSecret,
  useBotTriggerStartImQr,
  type BotTriggerDecisionResponse,
} from "@/hooks/community/mutations/bot-trigger-request"
import { getErrorMessage } from "@/lib/api/client"
import { tid } from "@/lib/community/testids"
import { isAbortError } from "@/lib/errors"
import { cn } from "@/lib/utils"

function actionEyebrow(request: BotTriggerRequestPayload, providerLabel: string): string {
  const pending = request.status === "pending"
  const isIm = request.category === "im"
  switch (request.action) {
    case "create":
      return pending
        ? `New ${providerLabel} ${isIm ? "IM trigger" : "webhook"}`
        : `${providerLabel} ${isIm ? "IM trigger" : "webhook"}`
    case "update":
      return pending ? `Update ${providerLabel} trigger` : `${providerLabel} trigger update`
    case "allow_sender":
      return pending ? `Allow ${providerLabel} sender` : `${providerLabel} sender access`
    case "delete":
      return pending ? `Delete ${providerLabel} trigger` : `${providerLabel} trigger removal`
  }
}

function approveButtonLabel(action: BotTriggerRequestPayload["action"], pending: boolean): string {
  switch (action) {
    case "create":
      return pending ? "Creating…" : "Approve & create"
    case "update":
      return pending ? "Updating…" : "Approve changes"
    case "allow_sender":
      return pending ? "Allowing…" : "Allow sender"
    case "delete":
      return pending ? "Deleting…" : "Delete trigger"
  }
}

function hasOtherUpdateFields(update: NonNullable<BotTriggerRequestPayload["update"]>): boolean {
  return (
    update.name !== undefined ||
    update.enabled !== undefined ||
    update.eventFilter !== undefined ||
    update.instruction !== undefined ||
    update.requireSecret !== undefined ||
    update.rotateCredentials === true ||
    update.feishuRegion !== undefined ||
    update.feishuAppId !== undefined ||
    update.accessPolicy !== undefined ||
    update.allowedSenders !== undefined ||
    update.requireMentionInGroups !== undefined ||
    update.regeneratePairingCode === true
  )
}

function providerAcceptsOwnerSecretsOnCard(
  action: BotTriggerRequestPayload["action"],
  provider: BotWebhookProvider,
  updateCredentials: boolean,
): boolean {
  const meta = BOT_WEBHOOK_PROVIDER_META[provider]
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

function ProposalDetails({
  request,
  showFeishuAppIdRow,
}: {
  request: BotTriggerRequestPayload
  showFeishuAppIdRow: boolean
}) {
  const meta = BOT_WEBHOOK_PROVIDER_META[request.provider]

  if (request.action === "create" && request.create) {
    const spec = request.create
    const badges: string[] = []
    if (spec.feishuRegion) {
      badges.push(spec.feishuRegion === "global" ? "Lark" : "Feishu")
    }
    if (spec.accessPolicy) {
      badges.push(spec.accessPolicy === "anyone" ? "Anyone can message" : "Allowlist only")
    }
    if (meta.category === "im" && meta.supportsGroups && spec.requireMentionInGroups !== undefined) {
      badges.push(spec.requireMentionInGroups ? "Groups: @mention only" : "Groups: all messages")
    }
    if (spec.requireSecret === true) {
      badges.push("Verification key enabled")
    }
    if (request.provider === "wechat") {
      badges.push("1:1 DMs via QR login")
    }

    const hasDetails =
      badges.length > 0 ||
      (showFeishuAppIdRow && Boolean(spec.feishuAppId)) ||
      (spec.allowedSenders && spec.allowedSenders.length > 0) ||
      (spec.eventFilter && spec.eventFilter.length > 0) ||
      Boolean(spec.instruction)

    if (!hasDetails) return null

    return (
      <div className="space-y-2 border-t border-border/60 pt-2.5 text-xs">
        {badges.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {badges.map((item) => (
              <Badge key={item} variant="secondary" className="font-normal">
                {item}
              </Badge>
            ))}
          </div>
        ) : null}

        {showFeishuAppIdRow && spec.feishuAppId ? (
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-muted-foreground">App ID</span>
            <span className="truncate font-mono text-foreground">{spec.feishuAppId}</span>
          </div>
        ) : null}

        {spec.allowedSenders && spec.allowedSenders.length > 0 ? (
          <div className="space-y-1">
            <p className="text-muted-foreground">
              Allowed senders ({spec.allowedSenders.length})
            </p>
            <div className="flex flex-wrap gap-1">
              {spec.allowedSenders.map((sender) => (
                <Badge key={sender} variant="outline" className="max-w-full truncate font-mono font-normal">
                  {sender}
                </Badge>
              ))}
            </div>
          </div>
        ) : null}

        {spec.eventFilter && spec.eventFilter.length > 0 ? (
          <div className="space-y-1">
            <p className="text-muted-foreground">Event filter</p>
            <div className="flex flex-wrap gap-1">
              {spec.eventFilter.map((ev) => (
                <Badge key={ev} variant="outline" className="max-w-full truncate font-mono font-normal">
                  {ev}
                </Badge>
              ))}
            </div>
          </div>
        ) : null}

        {spec.instruction ? (
          <div className="space-y-0.5 rounded-lg bg-muted/40 p-2">
            <p className="font-medium text-foreground">Instruction</p>
            <p className="wrap-anywhere whitespace-pre-wrap leading-5 text-muted-foreground">
              {spec.instruction}
            </p>
          </div>
        ) : null}
      </div>
    )
  }

  if (request.action === "update" && request.update) {
    const u = request.update
    const rows: Array<{ key: string; label: string; value: string; mono?: boolean }> = []
    if (u.name !== undefined) rows.push({ key: "name", label: "Name", value: u.name })
    if (u.enabled !== undefined) {
      rows.push({ key: "enabled", label: "Status", value: u.enabled ? "Enable trigger" : "Pause trigger" })
    }
    if (u.feishuRegion !== undefined) {
      rows.push({
        key: "feishuRegion",
        label: "Region",
        value: u.feishuRegion === "global" ? "Lark" : "Feishu",
      })
    }
    if (u.feishuAppId !== undefined) {
      rows.push({ key: "feishuAppId", label: "App ID", value: u.feishuAppId, mono: true })
    }
    if (u.accessPolicy !== undefined) {
      rows.push({
        key: "accessPolicy",
        label: "Access",
        value: u.accessPolicy === "anyone" ? "Anyone" : "Allowlist only",
      })
    }
    if (u.requireMentionInGroups !== undefined) {
      rows.push({
        key: "requireMentionInGroups",
        label: "Groups",
        value: u.requireMentionInGroups ? "@mention only" : "All messages",
      })
    }
    if (u.requireSecret !== undefined) {
      rows.push({
        key: "requireSecret",
        label: "Verification key",
        value: u.requireSecret ? "Enable" : "Disable",
      })
    }
    if (u.rotateCredentials) {
      rows.push({ key: "rotate", label: "Credentials", value: "Rotate URL & verification key" })
    }
    if (u.updateCredentials) {
      rows.push({ key: "updateCreds", label: "Credentials", value: "Update provider secret (owner input)" })
    }
    if (u.regeneratePairingCode) {
      rows.push({ key: "pairing", label: "Pairing", value: "Generate new 6-digit code" })
    }

    return (
      <div className="space-y-2 border-t border-border/60 pt-2.5 text-xs">
        <p className="font-medium text-foreground">Proposed changes</p>
        {rows.length > 0 ? (
          <dl className="space-y-1.5">
            {rows.map((row) => (
              <div key={row.key} className="flex items-baseline justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">{row.label}</dt>
                <dd
                  className={cn(
                    "min-w-0 truncate text-right text-foreground",
                    row.mono && "font-mono",
                  )}
                >
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}

        {u.eventFilter !== undefined ? (
          <div className="space-y-1">
            <p className="text-muted-foreground">Event filter</p>
            {u.eventFilter && u.eventFilter.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {u.eventFilter.map((ev) => (
                  <Badge key={ev} variant="outline" className="max-w-full truncate font-mono font-normal">
                    {ev}
                  </Badge>
                ))}
              </div>
            ) : (
              <p className="text-foreground">Clear filter (accept all events)</p>
            )}
          </div>
        ) : null}

        {u.allowedSenders !== undefined ? (
          <div className="space-y-1">
            <p className="text-muted-foreground">
              Allowed senders ({u.allowedSenders.length})
            </p>
            {u.allowedSenders.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {u.allowedSenders.map((sender) => (
                  <Badge key={sender} variant="outline" className="max-w-full truncate font-mono font-normal">
                    {sender}
                  </Badge>
                ))}
              </div>
            ) : (
              <p className="text-foreground">Clear allowlist</p>
            )}
          </div>
        ) : null}

        {u.instruction !== undefined ? (
          <div className="space-y-0.5 rounded-lg bg-muted/40 p-2">
            <p className="font-medium text-foreground">Instruction</p>
            <p className="wrap-anywhere whitespace-pre-wrap leading-5 text-muted-foreground">
              {u.instruction ? u.instruction : "Clear instruction"}
            </p>
          </div>
        ) : null}
      </div>
    )
  }

  if (request.action === "allow_sender" && request.allowSender) {
    const { senderId, senderLabel, chatLabel } = request.allowSender
    return (
      <div className="space-y-1.5 border-t border-border/60 pt-2.5 text-xs">
        <div className="flex items-baseline justify-between gap-3">
          <span className="shrink-0 text-muted-foreground">Sender ID</span>
          <span className="min-w-0 truncate font-mono text-foreground">{senderId}</span>
        </div>
        {senderLabel ? (
          <div className="flex items-baseline justify-between gap-3">
            <span className="shrink-0 text-muted-foreground">Sender</span>
            <span className="min-w-0 truncate text-foreground">{senderLabel}</span>
          </div>
        ) : null}
        {chatLabel ? (
          <div className="flex items-baseline justify-between gap-3">
            <span className="shrink-0 text-muted-foreground">Chat</span>
            <span className="min-w-0 truncate text-foreground">{chatLabel}</span>
          </div>
        ) : null}
      </div>
    )
  }

  if (request.action === "delete" && request.status === "pending") {
    return (
      <div className="rounded-lg border border-destructive/25 bg-destructive/5 p-2.5 text-xs leading-5 text-destructive">
        Permanently removes <span className="font-medium">{request.targetName}</span>. Incoming{" "}
        {meta.label} events will stop waking this bot.
      </div>
    )
  }

  return null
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
  const [setupStepsOpen, setSetupStepsOpen] = useState(false)
  const [feishuSecurityOpen, setFeishuSecurityOpen] = useState(false)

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

  const mutationError = actionable && !isAbortError(decide.error) ? decide.error : null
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
      })
      setLocalDecision(res)
    } catch {
      // Displayed via decide.error
    }
  }

  const handleApprove = async () => {
    if (decide.isPending) return
    setValidationError(null)

    const trimmedBotToken = botToken.trim()
    const trimmedSigningSecret = signingSecret.trim()
    const trimmedFeishuAppId = feishuAppId.trim()
    const trimmedFeishuAppSecret = feishuAppSecret.trim()
    const trimmedFeishuVerifyToken = feishuVerificationToken.trim()
    const trimmedFeishuEncryptKey = feishuEncryptKey.trim()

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
          setValidationError("Slack Bot User OAuth Token (xoxb-...) is required.")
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
          `Verification key must be at least ${BOT_WEBHOOK_SECRET_MIN_LENGTH} characters.`,
        )
        return
      }
    } else if (isUpdateCredentials) {
      if (
        trimmedSigningSecret.length > 0 &&
        trimmedSigningSecret.length < BOT_WEBHOOK_SECRET_MIN_LENGTH
      ) {
        setValidationError(
          `Verification key must be at least ${BOT_WEBHOOK_SECRET_MIN_LENGTH} characters.`,
        )
        return
      }
      const anyCredentialProvided = Boolean(
        trimmedBotToken ||
          trimmedSigningSecret ||
          trimmedFeishuAppId ||
          trimmedFeishuAppSecret ||
          trimmedFeishuVerifyToken ||
          trimmedFeishuEncryptKey,
      )
      if (!anyCredentialProvided && effectiveRequest.update && !hasOtherUpdateFields(effectiveRequest.update)) {
        setValidationError("Enter at least one updated credential before approving.")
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
      setValidationError(parsedBody.error.issues[0]?.message ?? "Check the credentials and try again.")
      return
    }

    try {
      const res = await decide.mutateAsync({
        requestId: effectiveRequest.requestId,
        messageId,
        ...parsedBody.data,
      })
      setLocalDecision(res)
      if (res.webhook?.hasSigningSecret) {
        setPostExternalSecretSaved(true)
      }
      const createdTriggerId = res.webhook?.id ?? res.botTrigger.result?.triggerId ?? null
      if (
        res.botTrigger.status === "approved" &&
        res.botTrigger.provider === "wechat" &&
        res.botTrigger.action === "create" &&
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

  const urlLabel = triggerUrlLabel(effectiveRequest.provider)
  const displayName = effectiveRequest.result?.name ?? effectiveRequest.targetName

  const cardBody = (
    <article
      className="relative flex w-full min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-3.5"
      aria-label={displayName}
    >
      <div className="flex items-start gap-3">
        <div className="grid size-10 shrink-0 place-items-center rounded-xl border border-border/70 bg-secondary/50">
          <WebhookProviderIcon provider={effectiveRequest.provider} className="size-5" />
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
                {effectiveRequest.status === "approved" ? "Approved" : "Declined"}
              </Badge>
            ) : null}
          </div>
          <p
            title={displayName}
            className="truncate text-base font-semibold leading-snug tracking-tight text-foreground"
          >
            {displayName}
          </p>
        </div>
      </div>

      <OverlayScrollArea
        className="flex min-h-0 flex-col"
        viewportProps={{ tabIndex: 0, "aria-label": `${displayName} reason` }}
        viewportClassName="max-h-24 overscroll-y-contain rounded-sm pr-1 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <p className="wrap-anywhere whitespace-pre-wrap text-sm leading-relaxed text-muted-foreground">
          {effectiveRequest.reason}
        </p>
      </OverlayScrollArea>

      <ProposalDetails
        request={effectiveRequest}
        showFeishuAppIdRow={!showSecretInputs || !isFeishuFamilyProvider(effectiveRequest.provider)}
      />

      {showSecretInputs ? (
        <div className="space-y-3 border-t border-border/60 pt-3">
          {effectiveRequest.provider === "telegram" ? (
            <>
              <MonoInputField
                id={`${idPrefix}-tg-token`}
                label={isUpdateCredentials ? "New Bot Token" : "Bot Token"}
                testId={tid.botTriggerBotTokenInput}
                value={botToken}
                onChange={setBotToken}
                placeholder="123456789:AA..."
                required={!isUpdateCredentials}
                disabled={decide.isPending}
                compact
              />
              <div className="flex flex-col gap-1.5">
                <DisclosureToggle
                  open={setupStepsOpen}
                  onToggle={() => setSetupStepsOpen((open) => !open)}
                  label="How to get a Telegram Bot Token"
                  compact
                />
                {setupStepsOpen ? <SetupStepsList label="Telegram" steps={meta.setupSteps} boxed /> : null}
              </div>
            </>
          ) : isFeishuFamilyProvider(effectiveRequest.provider) ? (
            <>
              <MonoInputField
                id={`${idPrefix}-feishu-appid`}
                label={isUpdateCredentials ? "App ID (optional)" : "App ID"}
                testId={tid.botTriggerFeishuAppIdInput}
                type="text"
                autoComplete="off"
                value={feishuAppId}
                onChange={setFeishuAppId}
                placeholder="cli_a1b2c3d4e5f6"
                required={!isUpdateCredentials}
                disabled={decide.isPending}
                compact
              />
              <MonoInputField
                id={`${idPrefix}-feishu-secret`}
                label={isUpdateCredentials ? "New App Secret (optional)" : "App Secret"}
                testId={tid.botTriggerFeishuAppSecretInput}
                value={feishuAppSecret}
                onChange={setFeishuAppSecret}
                placeholder={meta.secretPlaceholder}
                required={!isUpdateCredentials}
                disabled={decide.isPending}
                compact
              />
              <div className="flex flex-col gap-1.5">
                <DisclosureToggle
                  open={feishuSecurityOpen}
                  onToggle={() => setFeishuSecurityOpen((open) => !open)}
                  label="Event verification & encryption (optional)"
                  compact
                />
                {feishuSecurityOpen ? (
                  <div className="space-y-2.5 pt-1">
                    <MonoInputField
                      id={`${idPrefix}-feishu-verify`}
                      label="Verification Token"
                      testId={tid.botTriggerFeishuVerificationTokenInput}
                      value={feishuVerificationToken}
                      onChange={setFeishuVerificationToken}
                      placeholder="Optional Verification Token"
                      disabled={decide.isPending}
                      compact
                    />
                    <MonoInputField
                      id={`${idPrefix}-feishu-encrypt`}
                      label="Encrypt Key"
                      testId={tid.botTriggerFeishuEncryptKeyInput}
                      value={feishuEncryptKey}
                      onChange={setFeishuEncryptKey}
                      placeholder="Optional Encrypt Key"
                      disabled={decide.isPending}
                      compact
                    />
                  </div>
                ) : null}
              </div>
              {!isUpdateCredentials ? (
                <div className="space-y-1.5">
                  <p className="text-xs leading-5 text-muted-foreground">
                    Next: Alook creates an Event Callback URL for {meta.label} Open Platform.
                  </p>
                  <DisclosureToggle
                    open={setupStepsOpen}
                    onToggle={() => setSetupStepsOpen((open) => !open)}
                    label={`How to get a ${meta.label} App ID & Secret`}
                    compact
                  />
                  {setupStepsOpen ? <SetupStepsList label={meta.label} steps={meta.setupSteps} boxed /> : null}
                </div>
              ) : null}
            </>
          ) : effectiveRequest.provider === "slack" ? (
            <>
              <MonoInputField
                id={`${idPrefix}-slack-signing`}
                label={isUpdateCredentials ? "New Signing Secret (optional)" : "Signing Secret"}
                testId={tid.botTriggerSigningSecretInput}
                value={signingSecret}
                onChange={setSigningSecret}
                maxLength={BOT_WEBHOOK_SECRET_MAX_LENGTH}
                placeholder={meta.secretPlaceholder}
                required={!isUpdateCredentials}
                disabled={decide.isPending}
                compact
              />
              <MonoInputField
                id={`${idPrefix}-slack-token`}
                label={
                  isUpdateCredentials
                    ? "New Bot Token (xoxb-..., optional)"
                    : "Bot User OAuth Token (xoxb-...)"
                }
                testId={tid.botTriggerBotTokenInput}
                value={botToken}
                onChange={setBotToken}
                placeholder="xoxb-..."
                required={!isUpdateCredentials}
                disabled={decide.isPending}
                compact
              />
              {!isUpdateCredentials ? (
                <div className="space-y-1.5">
                  <p className="text-xs leading-5 text-muted-foreground">
                    Next: Alook creates an Event Request URL for Slack Event Subscriptions.
                  </p>
                  <DisclosureToggle
                    open={setupStepsOpen}
                    onToggle={() => setSetupStepsOpen((open) => !open)}
                    label="How to get a Slack Signing Secret & Bot Token"
                    compact
                  />
                  {setupStepsOpen ? <SetupStepsList label="Slack" steps={meta.setupSteps} boxed /> : null}
                </div>
              ) : null}
            </>
          ) : (
            <>
              <MonoInputField
                id={`${idPrefix}-webhook-secret`}
                label={
                  isUpdateCredentials
                    ? "New Verification key"
                    : "Verification key (optional — or paste after approving)"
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
                  Approve first to get the Trigger link, then paste the key from {meta.label} below.
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {showCredentialsPanel ? (
        <div
          data-testid={tid.botTriggerCredentialsPanel}
          className="space-y-3 border-t border-border/60 pt-3"
        >
          {revealedUrl || revealedSecret ? (
            <p className="text-xs leading-5 text-muted-foreground">
              Copy now — not saved in chat history and hidden once you leave this view.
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
              label="Verification key"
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
                label={`Setup steps for ${meta.label}`}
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
          className="space-y-2.5 border-t border-border/60 pt-3"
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
            className="space-y-3 border-t border-border/60 pt-3"
          >
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-foreground">Link WeChat via QR</p>
              <span className="text-xs text-muted-foreground">1:1 DMs only</span>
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
          <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2.5">
            <span className="text-xs text-muted-foreground">
              {effectiveRequest.result?.connectionStatus === "connected"
                ? "WeChat connected."
                : "Finish linking WeChat on your phone."}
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
              Scan WeChat QR
            </Button>
          </div>
        )
      ) : null}

      {effectiveRequest.status === "approved" &&
      !showCredentialsPanel &&
      !showPairingPanel &&
      !isWeChatApproved ? (
        <div className="border-t border-border/60 pt-2.5 text-xs text-muted-foreground">
          {effectiveRequest.action === "delete"
            ? "Trigger deleted."
            : effectiveRequest.action === "allow_sender"
              ? effectiveRequest.result?.added === false
                ? "Sender was already allowed."
                : "Sender added to allowlist."
              : effectiveRequest.action === "update"
                ? "Changes applied."
                : "Trigger created."}
        </div>
      ) : null}
    </article>
  )

  return (
    <section
      className="flex w-full max-w-100 min-w-0 flex-col gap-2"
      aria-label="Bot trigger request"
      data-testid={tid.botTriggerRequestCard}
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
          <div className="flex justify-start gap-2" aria-busy={decide.isPending}>
            <Button
              type="submit"
              size="lg"
              variant={effectiveRequest.action === "delete" ? "destructive" : "default"}
              disabled={decide.isPending}
              data-testid={tid.botTriggerApprove}
            >
              {approveButtonLabel(
                effectiveRequest.action,
                decide.isPending && decide.variables?.decision === "approve",
              )}
            </Button>
            <Button
              type="button"
              size="lg"
              variant="ghost"
              disabled={decide.isPending}
              data-testid={tid.botTriggerDecline}
              onClick={() => {
                void handleDecline()
              }}
            >
              {decide.isPending && decide.variables?.decision === "decline"
                ? "Declining…"
                : "Decline"}
            </Button>
          </div>
        </form>
      ) : (
        <>
          {cardBody}
          {pending ? (
            <p role="status" className="text-xs font-medium text-muted-foreground">
              Waiting for your owner’s decision
            </p>
          ) : null}
        </>
      )}
    </section>
  )
}
