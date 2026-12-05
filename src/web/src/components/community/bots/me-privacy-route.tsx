"use client"

import { useUiHandlers } from "@/stores/community"
import { HomeMobileHeader } from "../home-mobile-header"
import { BotPiiView } from "./bot-pii-view"

export default function MePrivacyPage() {
  const handlers = useUiHandlers()
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <HomeMobileHeader title="Privacy" onBack={() => handlers.goBackMobile?.()} />
      <BotPiiView />
    </div>
  )
}
