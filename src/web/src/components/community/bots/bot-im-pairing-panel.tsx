"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { common_action_done } from "#paraglide/messages/common_action_done"
import { community_bots_im_pairing_check_desc } from "#paraglide/messages/community_bots_im_pairing_check_desc"
import { community_bots_im_pairing_linked_desc } from "#paraglide/messages/community_bots_im_pairing_linked_desc"
import { community_bots_im_pairing_verified_desc } from "#paraglide/messages/community_bots_im_pairing_verified_desc"
import { community_bots_im_pairing_verified_title } from "#paraglide/messages/community_bots_im_pairing_verified_title"
import { community_bots_im_pairing_verify_title } from "#paraglide/messages/community_bots_im_pairing_verify_title"
import { community_bots_trigger_err_refresh_code } from "#paraglide/messages/community_bots_trigger_err_refresh_code"
import { community_bots_trigger_ready_title } from "#paraglide/messages/community_bots_trigger_ready_title"
import { community_shell_onboarding_skip } from "#paraglide/messages/community_shell_onboarding_skip"
import type { BotWebhookSummary } from "@alook/shared"
import { CircleCheck } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { getErrorMessage } from "@/lib/api/client"
import { getWebhookProviderLabel } from "@/lib/community/bots/webhook-provider-copy"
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
  const providerLabel = getWebhookProviderLabel(effectiveWebhookProvider(webhook))
  const isPaired = webhook.accessPolicy === "anyone" || webhook.allowedSenders.length > 0
  const code = webhook.pairingCode
  const isExpired = !code && Boolean(webhook.pairingExpiresAt)

  const triggerRefresh = async () => {
    setRefreshError(null)
    try {
      await onRefreshCode(webhook.id)
    } catch (cause) {
      if (!isAbortError(cause)) {
        setRefreshError(getErrorMessage(cause, community_bots_trigger_err_refresh_code()))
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
            {community_bots_im_pairing_verified_desc({ botName, platform: providerLabel })}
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
  const providerLabel = getWebhookProviderLabel(effectiveWebhookProvider(webhook))
  const isPaired = webhook.accessPolicy === "anyone" || webhook.allowedSenders.length > 0

  return (
    <section className="space-y-6">
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <WebhookProviderIcon provider={webhook.provider} className="size-5 shrink-0" />
          <h3 className="text-base font-medium">
            {isPaired
              ? community_bots_trigger_ready_title({ name: webhook.name })
              : community_bots_im_pairing_verify_title({ name: webhook.name })}
          </h3>
        </div>
        <p className="text-sm leading-6 text-muted-foreground">
          {isPaired
            ? community_bots_im_pairing_linked_desc({ platform: providerLabel, botName })
            : community_bots_im_pairing_check_desc({ botName })}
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
          {isPaired ? common_action_done() : community_shell_onboarding_skip()}
        </Button>
      </div>
    </section>
  )
}
