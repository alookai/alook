"use client"

import { useRef } from "react"
import { common_action_reload } from "#paraglide/messages/common_action_reload"
import {
  community_bots_local_trigger_default_prompt,
} from "#paraglide/messages/community_bots_local_trigger_default_prompt"
import {
  community_bots_local_triggers_add_with_bot,
} from "#paraglide/messages/community_bots_local_triggers_add_with_bot"
import { community_bots_local_triggers_heading } from "#paraglide/messages/community_bots_local_triggers_heading"
import {
  community_bots_local_triggers_info_bullet_1,
} from "#paraglide/messages/community_bots_local_triggers_info_bullet_1"
import {
  community_bots_local_triggers_info_bullet_2,
} from "#paraglide/messages/community_bots_local_triggers_info_bullet_2"
import {
  community_bots_local_triggers_info_flow_label,
} from "#paraglide/messages/community_bots_local_triggers_info_flow_label"
import {
  community_bots_local_triggers_info_local_only,
} from "#paraglide/messages/community_bots_local_triggers_info_local_only"
import { community_bots_local_triggers_info_title } from "#paraglide/messages/community_bots_local_triggers_info_title"
import {
  community_bots_local_triggers_info_wake_bot,
} from "#paraglide/messages/community_bots_local_triggers_info_wake_bot"
import { community_bots_local_triggers_intro } from "#paraglide/messages/community_bots_local_triggers_intro"
import {
  community_bots_local_triggers_loading_label,
} from "#paraglide/messages/community_bots_local_triggers_loading_label"
import {
  community_bots_local_triggers_no_bots_desc,
} from "#paraglide/messages/community_bots_local_triggers_no_bots_desc"
import {
  community_bots_local_triggers_start_chat_error,
} from "#paraglide/messages/community_bots_local_triggers_start_chat_error"
import {
  community_bots_local_triggers_starting_chat,
} from "#paraglide/messages/community_bots_local_triggers_starting_chat"
import { community_bots_local_triggers_subtitle } from "#paraglide/messages/community_bots_local_triggers_subtitle"
import { community_bots_machine_label } from "#paraglide/messages/community_bots_machine_label"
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
    intro: community_bots_local_triggers_intro(),
    infoPopover: (
      <PrivacyLocalInfoPopover
        icon={Monitor}
        label={community_bots_local_triggers_info_local_only()}
        title={community_bots_local_triggers_info_title()}
        flowLabel={community_bots_local_triggers_info_flow_label()}
        triggerTestId="local-triggers-info-trigger"
        contentTestId="local-triggers-info-popover"
        steps={[
          { icon: Monitor, label: community_bots_machine_label() },
          { icon: Activity, label: community_bots_local_triggers_heading(), emphasized: true },
          { icon: Bot, label: community_bots_local_triggers_info_wake_bot() },
        ]}
        bullets={[
          community_bots_local_triggers_info_bullet_1(),
          community_bots_local_triggers_info_bullet_2(),
        ]}
      />
    ),
    emptyDescription: community_bots_local_triggers_no_bots_desc(),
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

  const startPrompt = (prompt: string = community_bots_local_trigger_default_prompt()) => {
    void start({ botId: bot.id, content: prompt, errorMessage: community_bots_local_triggers_start_chat_error() })
  }
  const showReconnect = Boolean(live.machineOffline && (live.unavailable || live.error))
  const reconnectAction = showReconnect ? (
    <PrivacyReconnectMachineButton machineId={machineId} onReconnectMachine={onReconnectMachine} />
  ) : undefined

  return (
    <section className="@container flex min-w-0 w-full max-w-2xl flex-col gap-4" aria-labelledby="local-triggers-list-heading">
      <div className="flex flex-col items-start gap-2.5 @md:flex-row @md:items-center @md:justify-between @md:gap-3">
        <div className="min-w-0">
          <h3 id="local-triggers-list-heading" className="text-base font-medium">
            {community_bots_local_triggers_heading()}
          </h3>
          <p className="text-xs text-muted-foreground">{community_bots_local_triggers_subtitle()}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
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
              ? community_bots_local_triggers_starting_chat()
              : community_bots_local_triggers_add_with_bot()}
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
            {common_action_reload()}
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
        <LocalMachineFetchingState label={community_bots_local_triggers_loading_label()} />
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
