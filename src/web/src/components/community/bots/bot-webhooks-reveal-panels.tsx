"use client"

import { common_action_done } from "#paraglide/messages/common_action_done"
import { community_bots_trigger_send_test } from "#paraglide/messages/community_bots_trigger_send_test"
import {
  community_bots_webhook_back_to_triggers,
} from "#paraglide/messages/community_bots_webhook_back_to_triggers"
import {
  community_bots_webhook_saved_both_desc,
} from "#paraglide/messages/community_bots_webhook_saved_both_desc"
import {
  community_bots_webhook_saved_both_title,
} from "#paraglide/messages/community_bots_webhook_saved_both_title"
import {
  community_bots_webhook_saved_it_confirm,
} from "#paraglide/messages/community_bots_webhook_saved_it_confirm"
import {
  community_bots_webhook_saved_key_desc,
} from "#paraglide/messages/community_bots_webhook_saved_key_desc"
import {
  community_bots_webhook_saved_key_title,
} from "#paraglide/messages/community_bots_webhook_saved_key_title"
import {
  community_bots_webhook_saved_link_desc,
} from "#paraglide/messages/community_bots_webhook_saved_link_desc"
import {
  community_bots_webhook_saved_link_title,
} from "#paraglide/messages/community_bots_webhook_saved_link_title"
import {
  community_bots_webhook_saved_them_confirm,
} from "#paraglide/messages/community_bots_webhook_saved_them_confirm"
import {
  community_bots_webhook_security_key_label,
} from "#paraglide/messages/community_bots_webhook_security_key_label"
import { community_bots_webhook_sending_test } from "#paraglide/messages/community_bots_webhook_sending_test"
import {
  community_bots_webhook_wechat_machine_note,
} from "#paraglide/messages/community_bots_webhook_wechat_machine_note"
import { common_action_back } from "#paraglide/messages/common_action_back"
import { community_bots_trigger_your_machine } from "#paraglide/messages/community_bots_trigger_your_machine"
import { community_bots_webhook_err_wechat_qr } from "#paraglide/messages/community_bots_webhook_err_wechat_qr"
import { community_bots_webhook_later } from "#paraglide/messages/community_bots_webhook_later"
import {
  community_bots_webhook_reveal_banner_both,
} from "#paraglide/messages/community_bots_webhook_reveal_banner_both"
import { community_bots_webhook_reveal_banner_key } from "#paraglide/messages/community_bots_webhook_reveal_banner_key"
import {
  community_bots_webhook_reveal_banner_link,
} from "#paraglide/messages/community_bots_webhook_reveal_banner_link"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { BOT_WEBHOOK_PROVIDER_META, type BotWebhookSummary } from "@alook/shared"
import { ChevronLeft, Play } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { useSyncUnsavedDirty } from "@/hooks/use-unsaved-close-guard"
import { community_bots_err_trigger_paused } from "#paraglide/messages/community_bots_err_trigger_paused"
import { community_bots_err_wechat_upgrade } from "#paraglide/messages/community_bots_err_wechat_upgrade"
import { community_machines_err_offline } from "#paraglide/messages/community_machines_err_offline"
import { getErrorMessage, type FeatureErrorMap } from "@/lib/api/client"
import { getWebhookProviderCopy } from "@/lib/community/bots/webhook-provider-copy"
import { tid } from "@/lib/community/testids"
import { isAbortError } from "@/lib/errors"
import {
  CopyableWellField, ExternalSecretSaveForm, SetupStepsList,
  triggerUrlLabel, WeChatQrStage,
} from "./bot-trigger-shared"
import { ImPairingSection } from "./bot-im-pairing-panel"
import { effectiveWebhookProvider } from "./bot-triggers-list-panel"
import { WebhookProviderIcon } from "./webhook-provider-icon"

export type RevealedCredentials = {
  heading: string
  webhook: BotWebhookSummary
  webhookUrl?: string
  signingSecret: string | null
}

export function describeOneTimeSecrets(hasUrl: boolean, hasSecret: boolean) {
  return {
    banner: hasUrl && hasSecret
      ? community_bots_webhook_reveal_banner_both()
      : hasUrl
        ? community_bots_webhook_reveal_banner_link()
        : community_bots_webhook_reveal_banner_key(),
    title: hasUrl && hasSecret
      ? community_bots_webhook_saved_both_title()
      : hasUrl
        ? community_bots_webhook_saved_link_title()
        : community_bots_webhook_saved_key_title(),
    description: hasUrl && hasSecret
      ? community_bots_webhook_saved_both_desc()
      : hasUrl
        ? community_bots_webhook_saved_link_desc()
        : community_bots_webhook_saved_key_desc(),
    confirmLabel: hasUrl && hasSecret
      ? community_bots_webhook_saved_them_confirm()
      : community_bots_webhook_saved_it_confirm(),
  }
}

export function CredentialsReveal({
  botName,
  revealed,
  liveWebhook,
  testing,
  updating,
  onDirtyChange,
  onSaveExternalSecret,
  onRefreshPairingCode,
  onSendTest,
  onRequestDone,
}: {
  botName: string
  revealed: RevealedCredentials
  liveWebhook: BotWebhookSummary
  testing: boolean
  updating: boolean
  onDirtyChange?: (dirty: boolean) => void
  onSaveExternalSecret: (webhookId: string, secret: string) => Promise<void>
  onRefreshPairingCode: (webhookId: string) => Promise<void>
  onSendTest: (webhook: BotWebhookSummary) => Promise<void>
  onRequestDone: (needsConfirm: boolean) => void
}) {
  const [externalSecret, setExternalSecret] = useAtom(useCreateAtom(""))
  const effectiveProvider = effectiveWebhookProvider(liveWebhook)
  const meta = BOT_WEBHOOK_PROVIDER_META[effectiveProvider]
  const copy = getWebhookProviderCopy(effectiveProvider)
  const isIm = liveWebhook.category === "im"
  const showImPairing =
    isIm &&
    liveWebhook.transport === "cloud_webhook" &&
    (liveWebhook.pairingCode !== null ||
      (liveWebhook.accessPolicy === "allowlist" && liveWebhook.allowedSenders.length === 0) ||
      (revealed.webhook.pairingCode !== null && liveWebhook.allowedSenders.length > 0))
  const needsExternalSecret = !isIm && meta.secretMode === "external"
  useSyncUnsavedDirty(
    needsExternalSecret &&
      !revealed.webhook.hasSigningSecret &&
      externalSecret.trim().length > 0 &&
      !updating,
    onDirtyChange,
  )
  const hasOneTimeSecret = Boolean(revealed.webhookUrl || revealed.signingSecret)
  const urlLabel = triggerUrlLabel(liveWebhook.provider)

  return (
    <section className="space-y-6" data-testid={tid.botWebhookCredentialsPanel}>
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <WebhookProviderIcon provider={revealed.webhook.provider} className="size-5 shrink-0" />
          <h3 className="text-base font-medium">{revealed.heading}</h3>
        </div>
        {hasOneTimeSecret ? (
          <p className="text-sm leading-6 text-muted-foreground">
            {describeOneTimeSecrets(Boolean(revealed.webhookUrl), Boolean(revealed.signingSecret)).banner}
          </p>
        ) : null}
      </div>

      <div className="space-y-4">
        {revealed.webhookUrl ? (
          <CopyableWellField
            id="bot-webhook-url"
            label={urlLabel}
            value={revealed.webhookUrl}
            testId={tid.botWebhookUrlValue}
          />
        ) : null}
        {revealed.signingSecret ? (
          <CopyableWellField
            id="bot-webhook-secret"
            label={community_bots_webhook_security_key_label()}
            value={revealed.signingSecret}
            testId={tid.botWebhookSecretValue}
          />
        ) : null}
      </div>

      {needsExternalSecret ? (
        <div className="space-y-2">
          <ExternalSecretSaveForm
            id="bot-webhook-external-secret"
            provider={liveWebhook.provider}
            saved={revealed.webhook.hasSigningSecret}
            saving={updating}
            value={externalSecret}
            onChange={setExternalSecret}
            onSave={(secret) => onSaveExternalSecret(revealed.webhook.id, secret)}
            inputTestId={tid.botWebhookExternalSecretInput}
            saveTestId={tid.botWebhookExternalSecretSave}
          />
        </div>
      ) : null}

      <SetupStepsList label={copy.label} steps={copy.setupSteps} />

      {showImPairing ? (
        <ImPairingSection
          botName={botName}
          webhook={liveWebhook}
          refreshing={updating}
          onRefreshCode={onRefreshPairingCode}
        />
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {!isIm ? (
          <Button
            type="button"
            variant="ghost"
            className="gap-1.5"
            disabled={testing}
            onClick={() => { void onSendTest(revealed.webhook) }}
          >
            <Play className="size-3.5" aria-hidden />
            <span>{testing ? community_bots_webhook_sending_test() : community_bots_trigger_send_test()}</span>
          </Button>
        ) : null}
        <Button
          type="button"
          onClick={() => onRequestDone(hasOneTimeSecret)}
        >
          {common_action_done()}
        </Button>
      </div>
    </section>
  )
}

const WECHAT_QR_ERROR_MAP: FeatureErrorMap = {
  daemon_upgrade_required: () => community_bots_err_wechat_upgrade(),
  machine_offline: () => community_machines_err_offline(),
  trigger_paused: () => community_bots_err_trigger_paused(),
}

export function WeChatQrPanel({
  botId,
  webhook,
  starting,
  onStartQr,
  onBack,
}: {
  botId: string
  webhook: BotWebhookSummary
  starting: boolean
  onStartQr: (triggerId: string) => Promise<void>
  onBack: () => void
}) {
  const [startError, setStartError] = useAtom(useCreateAtom<string | null>(null))
  const machineLabel = webhook.machineName ?? community_bots_trigger_your_machine()

  const triggerGenerate = async () => {
    setStartError(null)
    try {
      await onStartQr(webhook.id)
    } catch (cause) {
      if (!isAbortError(cause)) {
        setStartError(getErrorMessage(cause, community_bots_webhook_err_wechat_qr(), WECHAT_QR_ERROR_MAP))
      }
    }
  }

  const renderCloseButton = (label: string, variant?: "ghost") => (
    <Button type="button" variant={variant} onClick={onBack}>
      {label}
    </Button>
  )

  return (
    <section className="space-y-6" data-testid={tid.botImQrPanel}>
      <div className="space-y-2">
        <div className="flex items-center gap-1.5">
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tooltip={community_bots_webhook_back_to_triggers()}
            className="-ml-1.5 size-11 text-muted-foreground hover:text-foreground sm:size-7"
            onClick={onBack}
          >
            <ChevronLeft className="size-4" aria-hidden />
          </IconButton>
          <WebhookProviderIcon provider="wechat" className="size-5 shrink-0" />
          <h3 className="text-base font-medium">{webhook.name}</h3>
        </div>
        <p className="text-xs leading-5 text-muted-foreground">
          {(() => {
            const note = community_bots_webhook_wechat_machine_note({ machine: "\u0000" })
            const [before, after = ""] = note.split("\u0000")
            return (
              <>
                {before}
                <span className="font-medium text-foreground">{machineLabel}</span>
                {after}
              </>
            )
          })()}
        </p>
      </div>

      <WeChatQrStage
        botId={botId}
        triggerId={webhook.id}
        machineName={webhook.machineName}
        machineOnline={webhook.machineOnline}
        starting={starting}
        startError={startError}
        initialConnected={webhook.connectionStatus === "connected"}
        initialAccountLabel={webhook.botAccountLabel}
        initialDaemonError={webhook.connectionStatus === "error" ? webhook.daemonLastError : null}
        onGenerate={() => {
          void triggerGenerate()
        }}
        svgTestId={tid.botImQrSvg}
        statusTestId={tid.botImQrStatus}
        generateTestId={tid.botImQrGenerate}
        backAction={renderCloseButton(common_action_back(), "ghost")}
        laterAction={renderCloseButton(community_bots_webhook_later(), "ghost")}
        doneAction={renderCloseButton(common_action_done())}
      />
    </section>
  )
}
