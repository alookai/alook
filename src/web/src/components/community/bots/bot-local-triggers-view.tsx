"use client"

import { useRef } from "react"
import * as m from "#paraglide/messages"
import { Activity, Bot, Monitor, Plus, RefreshCw } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { useBotLocalTriggers } from "@/hooks/community/use-bot-local-triggers"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useStartBotChat } from "@/hooks/community/use-start-bot-chat"
import { useSkeletonRevealMotion } from "@/hooks/use-surface-continuity-motion"
import { BotLocalTriggersList } from "./bot-local-triggers-list"
import { PrivacyLocalInfoPopover, type PrivacyPanelShellConfig } from "./bot-pii-panel"
import {
  BotPrivacyManagedPanel,
  LocalMachineFetchingState,
  PrivacyReconnectMachineButton,
  PrivacyStatusBanner,
} from "./bot-privacy-panel-shell"

function buildLocalTriggersShellConfig(): PrivacyPanelShellConfig {
  return {
    intro: m.community_bots_local_triggers_intro(),
    infoPopover: (
      <PrivacyLocalInfoPopover
        icon={Monitor}
        label={m.community_bots_local_triggers_info_local_only()}
        title={m.community_bots_local_triggers_info_title()}
        flowLabel={m.community_bots_local_triggers_info_flow_label()}
        triggerTestId="local-triggers-info-trigger"
        contentTestId="local-triggers-info-popover"
        steps={[
          { icon: Monitor, label: m.community_bots_local_triggers_info_computer() },
          { icon: Activity, label: m.community_bots_local_triggers_heading(), emphasized: true },
          { icon: Bot, label: m.community_bots_local_triggers_info_wake_bot() },
        ]}
        bullets={[
          m.community_bots_local_triggers_info_bullet_1(),
          m.community_bots_local_triggers_info_bullet_2(),
        ]}
      />
    ),
    emptyDescription: m.community_bots_local_triggers_no_bots_desc(),
    headingId: "local-triggers-heading",
    botLabelId: "local-triggers-bot-label",
    selectTestId: "local-triggers-bot-select",
  }
}

function BotLocalTriggersPipeline({
  bot,
  machineId,
  online,
  onReconnectMachine,
}: {
  bot: { id: string; name: string; image?: string | null; isActive?: boolean }
  machineId: string
  online: boolean
  onReconnectMachine?: () => void
}) {
  const botInactive = bot.isActive === false
  const live = useBotLocalTriggers(bot.id, machineId, online, !botInactive)
  const source = useCommunityViewSource(`local-triggers-chat:${bot.id}`)
  const { start, pending: startingChat } = useStartBotChat(source)
  const listRevealRef = useRef<HTMLDivElement>(null)
  useSkeletonRevealMotion({ ref: listRevealRef, loading: live.loading })

  const startPrompt = (prompt: string = m.community_bots_local_triggers_default_prompt()) => {
    void start({ botId: bot.id, content: prompt, errorMessage: m.community_bots_local_triggers_start_chat_error() })
  }
  const showReconnect = Boolean(live.machineOffline && (live.unavailable || live.error))
  const reconnectAction = showReconnect ? (
    <PrivacyReconnectMachineButton machineId={machineId} onReconnectMachine={onReconnectMachine} />
  ) : undefined

  return (
    <section className="flex min-w-0 w-full max-w-2xl flex-col gap-4" aria-labelledby="local-triggers-list-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 id="local-triggers-list-heading" className="text-base font-medium">
            {m.community_bots_local_triggers_heading()}
          </h3>
          <p className="text-xs text-muted-foreground">{m.community_bots_local_triggers_subtitle()}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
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
          <Button
            variant="outline"
            className="gap-2"
            aria-busy={live.pending}
            disabled={live.pending || !online}
            onClick={() => { void live.reload() }}
          >
            <RefreshCw
              aria-hidden="true"
              className={live.pending ? "size-4 animate-spin motion-reduce:animate-none" : "size-4"}
            />
            {m.community_bots_local_triggers_reload()}
          </Button>
        </div>
      </div>
      {live.triggers ? (
        <div ref={listRevealRef}>
          <BotLocalTriggersList
            botName={bot.name}
            triggers={live.triggers}
            pending={live.pending}
            botInactive={botInactive}
            unavailable={live.unavailable}
            machineOffline={live.machineOffline}
            reconnectAction={reconnectAction}
            error={live.error}
            onStartPreset={startPrompt}
            startingPreset={startingChat}
            onSetEnabled={(id, enabled) => { if (!botInactive || !enabled) void live.setEnabled(id, enabled) }}
            onRunNow={(id) => { if (!botInactive) void live.runNow(id) }}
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
    </section>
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
      shell={buildLocalTriggersShellConfig()}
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
