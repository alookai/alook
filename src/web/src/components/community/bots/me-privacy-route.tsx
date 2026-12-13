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
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <HomeMobileHeader title="Privacy" onBack={() => handlers.goBackMobile?.()} />
      <BotPiiView
        requestedBotId={requestedBotId}
        onSelectBot={(botId) => {
          if (botId !== requestedBotId) {
            router.replace(privacyHref(botId))
          }
        }}
      />
    </div>
  )
}
