"use client"

import type { BotWebhookSummary } from "@alook/shared"
import { useBotWebhookDeliveries } from "@/hooks/community/use-bot-webhooks"
import { BotTriggerHistoryList } from "./bot-triggers-list-panel"

export function BotTriggerHistoryPanel({
  botId,
  webhook,
  allowingSenderKey,
  onAllowSender,
}: {
  botId: string
  webhook: BotWebhookSummary
  allowingSenderKey: string | null
  onAllowSender: (webhook: BotWebhookSummary, senderId: string) => Promise<void>
}) {
  const deliveriesQuery = useBotWebhookDeliveries(botId, webhook.id, true)
  return (
    <BotTriggerHistoryList
      webhook={webhook}
      deliveries={deliveriesQuery.deliveries}
      isLoading={deliveriesQuery.isPending && !deliveriesQuery.data}
      isError={deliveriesQuery.isError}
      isRefreshing={deliveriesQuery.isFetching}
      allowingSenderKey={allowingSenderKey}
      onRefresh={() => {
        void deliveriesQuery.refetch()
      }}
      onAllowSender={onAllowSender}
    />
  )
}
