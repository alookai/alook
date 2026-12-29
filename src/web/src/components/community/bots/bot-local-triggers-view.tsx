"use client"

import { useCallback, useRef } from "react"
import { isPresenceOnline } from "@alook/shared"
import * as m from "#paraglide/messages"
import { Plus, RefreshCw } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { useCommunityModuleLocation } from "@/contexts/community/module-route"
import { useBotLocalTriggers } from "@/hooks/community/use-bot-local-triggers"
import { useBots } from "@/hooks/community/use-bots"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useMachines } from "@/hooks/community/use-machines"
import { useRequestedBotSelection } from "@/hooks/community/use-requested-bot-selection"
import { useStartBotChat } from "@/hooks/community/use-start-bot-chat"
import { useSkeletonRevealMotion } from "@/hooks/use-surface-continuity-motion"
import { useUiHandlers } from "@/stores/community"
import { useCommunityWsStore } from "@/stores/community/ws"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"
import { BotLocalTriggersList } from "./bot-local-triggers-list"
import {
  BotLocalTriggersPanel,
  BotLocalTriggersWorkspace,
} from "./bot-local-triggers-panel"
import { BotPiiSkeleton } from "./bot-pii-skeleton"
import { LocalMachineFetchingState } from "./bot-privacy-panel-shell"

const DEFAULT_LOCAL_TRIGGER_PROMPT = "Help me add a trigger."

function useBotLocalTriggerChatStarter(botId: string) {
  const source = useCommunityViewSource(`local-triggers-chat:${botId}`)
  const { start, pending } = useStartBotChat(source)
  const startPrompt = useCallback(
    (prompt: string = DEFAULT_LOCAL_TRIGGER_PROMPT) => {
      void start({
        botId,
        content: prompt,
        errorMessage: "Couldn’t start the trigger chat. Try again.",
      })
    },
    [botId, start],
  )
  return { startPrompt, pending }
}

function OpenBotsButton() {
  const uiHandlers = useUiHandlers()
  const { router } = useCommunityModuleLocation()
  return (
    <Button
      onClick={() => {
        uiHandlers.cancelPendingNavigation?.()
        router.push("/c/me/bots")
      }}
    >
      {m.community_bots_privacy_open_my_bots()}
    </Button>
  )
}

function ReconnectMachineButton({
  machineId,
  onReconnectMachine,
}: {
  machineId: string
  onReconnectMachine?: () => void
}) {
  const uiHandlers = useUiHandlers()
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="min-h-11 shrink-0 sm:min-h-8"
      onClick={() => {
        if (onReconnectMachine) {
          onReconnectMachine()
          return
        }
        uiHandlers.cancelPendingNavigation?.()
        uiHandlers.navigatePath?.(`/c/me/machines?reconnect=${encodeURIComponent(machineId)}`)
      }}
    >
      {m.community_bots_privacy_reconnect_machine()}
    </Button>
  )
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
    <ReconnectMachineButton machineId={machineId} onReconnectMachine={onReconnectMachine} />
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
        <div
          role={live.error ? "alert" : "status"}
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted/40 px-4 py-3 text-sm text-muted-foreground"
        >
          <span>{live.unavailable ?? live.error}</span>
          {reconnectAction}
        </div>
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
  const owner = useCommunityWsStore((state) => `${state.profileViewerId}:${state.profileAccountEpoch}`)
  const bots = useBots()
  const machines = useMachines()
  const { chosenId, selectBot } = useRequestedBotSelection(requestedBotId, onSelectBot)
  const selected = bots.bots.find((bot) => bot.id === chosenId) ?? bots.bots[0]

  if (bots.isPending || bots.profilesPending) {
    if (embedded) {
      return (
        <div
          role="status"
          aria-busy="true"
          aria-label={m.community_bots_privacy_loading_bots()}
          className="flex flex-col gap-6"
        >
          <Skeleton className="h-5 w-80 max-w-full rounded" />
          <Skeleton className="h-12 w-full rounded-md sm:max-w-xs" />
        </div>
      )
    }
    return <BotPiiSkeleton includeHeader={false} label={m.community_bots_privacy_loading_bots()} />
  }

  if (bots.isError && !bots.data) {
    const errorFrame = (
      <ConversationResolutionErrorFrame
        as="div"
        title={m.community_bots_privacy_bots_error()}
        source="bot_local_triggers"
        error={bots.error}
        retrying={bots.isFetching}
        onRetry={() => {
          void bots.refetch()
        }}
      />
    )
    if (embedded) return errorFrame
    return (
      <div className="flex min-h-0 flex-1 flex-col p-6">
        <div data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex min-h-0 flex-1 flex-col`}>
          {errorFrame}
        </div>
      </div>
    )
  }

  const machine = machines.machines.find((item) => item.id === selected?.machineId)

  return (
    <BotLocalTriggersPanel
      bots={bots.bots}
      selectedId={selected?.id ?? ""}
      onSelect={selectBot}
      emptyAction={<OpenBotsButton />}
      embedded={embedded}
    >
      {selected && machines.isPending ? (
        <Skeleton className="h-20 w-full" />
      ) : selected && machine?.status === undefined ? (
        <div role="status" className="flex flex-col items-start gap-3">
          <p className="text-sm text-muted-foreground">
            {m.community_bots_privacy_machine_status_unknown()}
          </p>
          <Button
            variant="outline"
            onClick={() => {
              void machines.refetch()
            }}
          >
            {m.common_action_retry()}
          </Button>
        </div>
      ) : selected ? (
        <BotLocalTriggersPipeline
          key={`${owner}:${selected.id}:${selected.machineId}`}
          bot={selected}
          machineId={selected.machineId}
          online={isPresenceOnline(machine?.status)}
          onReconnectMachine={
            onReconnectMachine ? () => onReconnectMachine(selected.machineId) : undefined
          }
        />
      ) : null}
    </BotLocalTriggersPanel>
  )
}
