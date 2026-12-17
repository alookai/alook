"use client"

import { lazy, Suspense, useCallback, useState, type ComponentProps } from "react"
import { CommunityChunkErrorBoundary } from "../shell/community-chunk-error-boundary"
import type { BotTokenUsagePanel as BotTokenUsagePanelComponent } from "./bot-token-usage-chart"
import { BotTokenUsageSkeleton } from "./bot-token-usage-skeleton"

type BotTokenUsagePanelProps = ComponentProps<typeof BotTokenUsagePanelComponent>

let pendingModule: Promise<{ default: typeof BotTokenUsagePanelComponent }> | null = null

function loadBotTokenUsagePanel() {
  if (!pendingModule) {
    pendingModule = import("./bot-token-usage-chart")
      .then((mod) => ({ default: mod.BotTokenUsagePanel }))
      .catch((error: unknown) => {
        pendingModule = null
        LazyBotTokenUsagePanel = lazy(loadBotTokenUsagePanel)
        throw error
      })
  }
  return pendingModule
}

let LazyBotTokenUsagePanel = lazy(loadBotTokenUsagePanel)

function resetBotTokenUsagePanel() {
  pendingModule = null
  LazyBotTokenUsagePanel = lazy(loadBotTokenUsagePanel)
}

export function preloadBotTokenUsagePanel(): void {
  void loadBotTokenUsagePanel().catch(() => undefined)
}

export function BotTokenUsagePanelSlot(props: BotTokenUsagePanelProps) {
  const [retryNonce, setRetryNonce] = useState(0)
  const handleRetry = useCallback(() => {
    resetBotTokenUsagePanel()
    setRetryNonce((nonce) => nonce + 1)
  }, [])
  const Panel = LazyBotTokenUsagePanel
  return (
    <CommunityChunkErrorBoundary
      resetKey="bot-usage-panel"
      compact
      onRetry={handleRetry}
      onError={resetBotTokenUsagePanel}
    >
      <Suspense key={retryNonce} fallback={<BotTokenUsageSkeleton />}>
        <Panel {...props} />
      </Suspense>
    </CommunityChunkErrorBoundary>
  )
}
