"use client"

import type { ComponentProps } from "react"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { ViewRecovery } from "@/lib/view-recovery"
import { CommunityChunkErrorBoundary } from "../shell/community-chunk-error-boundary"
import type { BotTokenUsagePanel as BotTokenUsagePanelComponent } from "./bot-token-usage-chart"
import { BotTokenUsageSkeleton } from "./bot-token-usage-skeleton"

type BotTokenUsagePanelProps = ComponentProps<typeof BotTokenUsagePanelComponent>

const panel = createPreloadableLazy(
  () => import("./bot-token-usage-chart").then(mod => mod.BotTokenUsagePanel),
  () => <BotTokenUsageSkeleton />,
  { view: ViewRecovery, compact: true },
)

export function preloadBotTokenUsagePanel(): void {
  void panel.preload().catch(() => undefined)
}

export function BotTokenUsagePanelSlot(props: BotTokenUsagePanelProps) {
  return (
    <CommunityChunkErrorBoundary resetKey="bot-usage-panel" compact>
      <panel.Component {...props} />
    </CommunityChunkErrorBoundary>
  )
}
