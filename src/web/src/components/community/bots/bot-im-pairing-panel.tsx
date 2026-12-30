"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { community_bots_im_pairing_verified_desc } from "#paraglide/messages/community_bots_im_pairing_verified_desc"
import { community_bots_im_pairing_verified_title } from "#paraglide/messages/community_bots_im_pairing_verified_title"
import { BOT_WEBHOOK_PROVIDER_META, type BotWebhookSummary } from "@alook/shared"
import { CircleCheck } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { getErrorMessage } from "@/lib/api/client"
import { tid } from "@/lib/community/testids"
import { isAbortError } from "@/lib/errors"
import { ImPairingCodeWell, TRIGGER_CONTROL_CLASS as control } from "./bot-trigger-shared"
import { effectiveWebhookProvider } from "./bot-triggers-list-panel"
import { WebhookProviderIcon } from "./webhook-provider-icon"

export function ImPairingSection({
  botName,
  webhook,
  refreshing,
  onRefreshCode,
}: {
  botName: string
  webhook: BotWebhookSummary
  refreshing: boolean
  onRefreshCode: (webhookId: string) => Promise<void>
}) {
  const [refreshError, setRefreshError] = useAtom(useCreateAtom<string | null>(null))
  const meta = BOT_WEBHOOK_PROVIDER_META[effectiveWebhookProvider(webhook)]
  const isPaired = webhook.accessPolicy === "anyone" || webhook.allowedSenders.length > 0
  const code = webhook.pairingCode
  const isExpired = !code && Boolean(webhook.pairingExpiresAt)

  const triggerRefresh = async () => {
    setRefreshError(null)
    try {
      await onRefreshCode(webhook.id)
    } catch (cause) {
      if (!isAbortError(cause)) {
        setRefreshError(getErrorMessage(cause, "Could not generate a new pairing code. Try again."))
      }
    }
  }

  if (isPaired) {
    return (
      <div
        data-testid={tid.botImPairingPanel}
        className="flex items-start gap-2.5 rounded-xl bg-muted/40 p-3.5"
      >
        <CircleCheck className="mt-0.5 size-4 shrink-0 text-status-online" aria-hidden />
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-sm font-medium text-foreground">
            {community_bots_im_pairing_verified_title()}
          </p>
          <p className="text-xs leading-5 text-muted-foreground">
            {community_bots_im_pairing_verified_desc({ botName, platform: meta.label })}
          </p>
        </div>
      </div>
    )
  }

  return (
    <div data-testid={tid.botImPairingPanel} className="pt-2">
      <ImPairingCodeWell
        sourceKey={`im-pair:${webhook.id}`}
        provider={webhook.provider}
        code={code}
        isExpired={isExpired}
        botUsername={webhook.botUsername}
        refreshing={refreshing}
        refreshError={refreshError}
        onRefresh={() => {
          void triggerRefresh()
        }}
        codeTestId={tid.botImPairingCode}
        refreshTestId={tid.botImPairingRefresh}
      />
    </div>
  )
}

export function ImPairingPanel({
  botName,
  webhook,
  refreshing,
  onRefreshCode,
  onDone,
}: {
  botName: string
  webhook: BotWebhookSummary
  refreshing: boolean
  onRefreshCode: (webhookId: string) => Promise<void>
  onDone: () => void
}) {
  const meta = BOT_WEBHOOK_PROVIDER_META[effectiveWebhookProvider(webhook)]
  const isPaired = webhook.accessPolicy === "anyone" || webhook.allowedSenders.length > 0

  return (
    <section className="space-y-6">
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <WebhookProviderIcon provider={webhook.provider} className="size-5 shrink-0" />
          <h3 className="text-base font-medium">
            {isPaired ? `${webhook.name} is ready` : `Verify ${webhook.name}`}
          </h3>
        </div>
        <p className="text-sm leading-6 text-muted-foreground">
          {isPaired
            ? `Your ${meta.label} account is linked to ${botName}.`
            : `Complete this quick check so only your messages can wake ${botName}.`}
        </p>
      </div>

      <ImPairingSection
        botName={botName}
        webhook={webhook}
        refreshing={refreshing}
        onRefreshCode={onRefreshCode}
      />

      <div className="flex justify-end gap-2">
        <Button type="button" variant={isPaired ? "default" : "ghost"} className={control} onClick={onDone}>
          {isPaired ? "Done" : "Skip for now"}
        </Button>
      </div>
    </section>
  )
}
