"use client"

import { useRef } from "react"
import * as m from "#paraglide/messages"
import { Plus, RefreshCw } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { useBotLocalTriggers } from "@/hooks/community/use-bot-local-triggers"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useStartBotChat } from "@/hooks/community/use-start-bot-chat"
import { useSkeletonRevealMotion } from "@/hooks/use-surface-continuity-motion"
import { BotLocalTriggersList } from "./bot-local-triggers-list"
import { BotLocalTriggersPanel, BotLocalTriggersWorkspace } from "./bot-local-triggers-panel"
import {
  BotPrivacyManagedPanel,
  LocalMachineFetchingState,
  PrivacyReconnectMachineButton,
  PrivacyStatusBanner,
} from "./bot-privacy-panel-shell"

function useBotLocalTriggerChatStarter(botId: string) {
  const source = useCommunityViewSource(`local-triggers-chat:${botId}`)
  const { start, pending } = useStartBotChat(source)
  return {
    pending,
    startPrompt: (prompt: string = m.community_bots_local_triggers_default_prompt()) => {
      void start({
        botId,
        content: prompt,
        errorMessage: m.community_bots_local_triggers_start_chat_error(),
      })
    },
  }
}

function BotLocalTriggersPipeline({
  bot,
  machineId,
  online,
  onReconnectMachine,
}: {
  bot: { id: string; name: string; image?: string | null }
  machineId: string
  online: boolean
  onReconnectMachine?: () => void
}) {
  const live = useBotLocalTriggers(bot.id, machineId, online)
  const { startPrompt, pending: startingChat } = useBotLocalTriggerChatStarter(bot.id)
  const listRevealRef = useRef<HTMLDivElement>(null)
  useSkeletonRevealMotion({ ref: listRevealRef, loading: live.loading })

  const showReconnect = Boolean(live.machineOffline && (live.unavailable || live.error))
  const reconnectAction = showReconnect ? (
    <PrivacyReconnectMachineButton machineId={machineId} onReconnectMachine={onReconnectMachine} />
  ) : undefined

  return (
    <BotLocalTriggersWorkspace
      action={(
        <Button
          type="button"
          onClick={() => startPrompt()}
          disabled={startingChat}
          aria-busy={startingChat}
          data-testid="local-triggers-ask-bot"
          className="max-w-full gap-2 whitespace-normal px-4"
        >
          <Plus aria-hidden="true" className="size-4" />
          {startingChat
            ? m.community_bots_local_triggers_starting_chat()
            : m.community_bots_local_triggers_add_with_bot()}
        </Button>
      )}
      reload={(
        <Button
          variant="outline"
          className="gap-2"
          aria-busy={live.pending}
          disabled={live.pending || !online}
          onClick={() => {
            void live.reload()
          }}
        >
          <RefreshCw
            aria-hidden="true"
            className={live.pending ? "size-4 animate-spin motion-reduce:animate-none" : "size-4"}
          />
          {m.community_bots_local_triggers_reload()}
        </Button>
      )}
    >
      {live.triggers ? (
        <div ref={listRevealRef}>
          <BotLocalTriggersList
            botName={bot.name}
            triggers={live.triggers}
            pending={live.pending}
            unavailable={live.unavailable}
            machineOffline={live.machineOffline}
            reconnectAction={reconnectAction}
            error={live.error}
            onStartPreset={startPrompt}
            startingPreset={startingChat}
            onSetEnabled={(id, enabled) => {
              void live.setEnabled(id, enabled)
            }}
            onRunNow={(id) => {
              void live.runNow(id)
            }}
            onDelete={live.remove}
          />
        </div>
      ) : live.unavailable || live.error ? (
        <PrivacyStatusBanner
          role={live.error ? "alert" : "status"}
          message={live.unavailable ?? live.error ?? ""}
          action={reconnectAction}
        />
      ) : (
        <LocalMachineFetchingState label={m.community_bots_local_triggers_loading_label()} />
      )}
    </BotLocalTriggersWorkspace>
  )
}

export function BotLocalTriggersView({
  requestedBotId,
  onSelectBot,
  onReconnectMachine,
  embedded = false,
}: {
  requestedBotId?: string
  onSelectBot?: (id: string) => void
  onReconnectMachine?: (machineId: string) => void
  embedded?: boolean
} = {}) {
  return (
    <BotPrivacyManagedPanel
      requestedBotId={requestedBotId}
      onSelectBot={onSelectBot}
      onReconnectMachine={onReconnectMachine}
      embedded={embedded}
      errorSource="bot_local_triggers"
      renderShell={(shellProps) => <BotLocalTriggersPanel {...shellProps} />}
      renderPipeline={({ owner, bot, online, onReconnectMachine: reconnect }) => (
        <BotLocalTriggersPipeline
          key={`${owner}:${bot.id}:${bot.machineId}`}
          bot={bot}
          machineId={bot.machineId}
          online={online}
          onReconnectMachine={reconnect}
        />
      )}
    />
  )
}
