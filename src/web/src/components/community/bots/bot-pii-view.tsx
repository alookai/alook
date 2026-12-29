"use client"

import { useEffect, useRef, useState } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import * as m from "#paraglide/messages"
import { RefreshCw } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { useConversationActivity } from "@/contexts/view-activity"
import { useBotPii } from "@/hooks/community/use-bot-pii"
import { useSkeletonRevealMotion } from "@/hooks/use-surface-continuity-motion"
import { BotPiiChatAction, useBotPiiChatStarter } from "./bot-pii-chat-action"
import { BotPiiList } from "./bot-pii-list"
import { BotPiiPanel, BotPiiWorkspace } from "./bot-pii-panel"
import { BotPiiPlayground } from "./bot-pii-playground"
import {
  BotPrivacyManagedPanel,
  LocalMachineFetchingState,
  PrivacyReconnectMachineButton,
  PrivacyStatusBanner,
} from "./bot-privacy-panel-shell"

function BotPipeline({
  botId,
  botName,
  machineId,
  online,
  highlightedFilterId,
  onDismissFilterHighlight,
  onReconnectMachine,
}: {
  botId: string
  botName: string
  machineId: string
  online: boolean
  highlightedFilterId?: string
  onDismissFilterHighlight?: () => void
  onReconnectMachine?: () => void
}) {
  const pii = useBotPii(botId, machineId, online)
  const { startPrompt, pending: startingPreset } = useBotPiiChatStarter(botId)
  const [input, setInput] = useAtom(useCreateAtom(""))
  const active = useConversationActivity()
  const { clearPreview } = pii
  const listRevealRef = useRef<HTMLDivElement>(null)
  const loadingFilters = !pii.snapshot && !pii.unavailable && !pii.error
  useSkeletonRevealMotion({ ref: listRevealRef, loading: loadingFilters })
  useEffect(() => {
    if (!active) {
      setInput("")
      clearPreview()
    }
  }, [active, setInput, clearPreview])

  const showReconnect = Boolean(pii.machineOffline && (pii.unavailable || pii.error))
  const reconnectAction = showReconnect ? (
    <PrivacyReconnectMachineButton machineId={machineId} onReconnectMachine={onReconnectMachine} />
  ) : undefined
  const enabledFilterCount = pii.snapshot
    ? pii.snapshot.plugins.filter((plugin) => plugin.enabled).length
    : undefined

  return (
    <BotPiiWorkspace
      action={<BotPiiChatAction botId={botId} />}
      reload={(
        <Button
          variant="outline"
          className="gap-2"
          aria-busy={pii.pending && !pii.previewPending}
          disabled={pii.pending || !online}
          onClick={() => {
            void pii.reload()
          }}
        >
          <RefreshCw
            aria-hidden="true"
            className={pii.pending && !pii.previewPending ? "animate-spin motion-reduce:animate-none" : undefined}
          />
          Reload filters
        </Button>
      )}
      playground={(
        <BotPiiPlayground
          value={input}
          onValueChange={(value) => {
            setInput(value)
            pii.clearPreview()
          }}
          result={pii.output}
          triggeredFilters={pii.triggeredFilters}
          enabledFilterCount={enabledFilterCount}
          pending={pii.previewPending}
          error={pii.previewError ?? pii.unavailable}
          disabled={pii.pending || !pii.snapshot || Boolean(pii.unavailable)}
          onRun={() => {
            void pii.preview(input)
          }}
        />
      )}
    >
      {pii.snapshot ? (
        <div ref={listRevealRef}>
          <BotPiiList
            botName={botName}
            plugins={pii.snapshot.plugins}
            pending={pii.pending}
            error={pii.error}
            unavailable={pii.unavailable}
            machineOffline={pii.machineOffline}
            reconnectAction={reconnectAction}
            onStartPreset={startPrompt}
            startingPreset={startingPreset}
            highlightedFilterId={highlightedFilterId}
            onDismissHighlight={onDismissFilterHighlight}
            onSetEnabled={(id, enabled) => {
              void pii.setEnabled(id, enabled)
            }}
            onDelete={pii.remove}
          />
        </div>
      ) : pii.unavailable || pii.error ? (
        <PrivacyStatusBanner
          role={pii.error ? "alert" : "status"}
          message={pii.unavailable ?? pii.error ?? ""}
          action={reconnectAction}
        />
      ) : (
        <LocalMachineFetchingState label={m.community_bots_pii_loading_label()} />
      )}
    </BotPiiWorkspace>
  )
}

export function BotPiiView({
  requestedBotId,
  requestedFilterId,
  onSelectBot,
  onDismissFilterHighlight,
  onReconnectMachine,
  embedded = false,
}: {
  requestedBotId?: string
  requestedFilterId?: string
  onSelectBot?: (id: string) => void
  onDismissFilterHighlight?: (botId?: string) => void
  onReconnectMachine?: (machineId: string) => void
  embedded?: boolean
} = {}) {
  const [dismissedFilterKey, setDismissedFilterKey] = useState<string | null>(null)
  if (!requestedFilterId && dismissedFilterKey !== null) {
    setDismissedFilterKey(null)
  }

  return (
    <BotPrivacyManagedPanel
      requestedBotId={requestedBotId}
      onSelectBot={(nextId) => {
        if (requestedFilterId) setDismissedFilterKey(`${nextId}:${requestedFilterId}`)
        onSelectBot?.(nextId)
      }}
      onReconnectMachine={onReconnectMachine}
      embedded={embedded}
      errorSource="bot_pii"
      renderShell={(shellProps) => <BotPiiPanel {...shellProps} />}
      renderPipeline={({ owner, bot, online, onReconnectMachine: reconnect }) => {
        const matchesRequestedBot = !requestedBotId || bot.id === requestedBotId
        const filterKey = requestedFilterId && matchesRequestedBot ? `${bot.id}:${requestedFilterId}` : null
        const activeHighlightedFilterId =
          filterKey && dismissedFilterKey !== filterKey ? requestedFilterId : undefined
        return (
          <BotPipeline
            key={`${owner}:${bot.id}:${bot.machineId}`}
            botId={bot.id}
            botName={bot.name}
            machineId={bot.machineId}
            online={online}
            highlightedFilterId={activeHighlightedFilterId}
            onDismissFilterHighlight={() => {
              if (!filterKey) return
              setDismissedFilterKey(filterKey)
              onDismissFilterHighlight?.(bot.id)
            }}
            onReconnectMachine={reconnect}
          />
        )
      }}
    />
  )
}
