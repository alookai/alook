"use client"

import { useCommunityModuleLocation } from "@/contexts/community/module-route"
import { privacyHref } from "@/lib/community/navigation/community-route"
import { useUiHandlers } from "@/stores/community"
import { HomeMobileHeader } from "../home-mobile-header"
import { BotPiiView } from "./bot-pii-view"

export default function MePrivacyPage() {
  const handlers = useUiHandlers()
  const { router, searchParams } = useCommunityModuleLocation()
  const requestedBotId = searchParams.get("bot")?.trim() || undefined
  const requestedFilterId = searchParams.get("filter")?.trim() || undefined
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <HomeMobileHeader title="Privacy" onBack={() => handlers.goBackMobile?.()} />
      <BotPiiView
        requestedBotId={requestedBotId}
        requestedFilterId={requestedFilterId}
        onSelectBot={(botId) => {
          if (botId !== requestedBotId || requestedFilterId) {
            router.replace(privacyHref(botId))
          }
        }}
        onDismissFilterHighlight={(botId) => {
          if (requestedFilterId) {
            router.replace(privacyHref(botId ?? requestedBotId))
          }
        }}
        onReconnectMachine={(machineId) => {
          handlers.cancelPendingNavigation?.()
          router.push(`/c/me/machines?reconnect=${encodeURIComponent(machineId)}`)
        }}
      />
    </div>
  )
}
