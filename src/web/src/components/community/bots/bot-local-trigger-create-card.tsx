"use client"

import { useRef } from "react"
import { community_bots_local_trigger_ask_bot } from "#paraglide/messages/community_bots_local_trigger_ask_bot"
import {
  community_bots_local_trigger_back_tooltip,
} from "#paraglide/messages/community_bots_local_trigger_back_tooltip"
import {
  community_bots_local_trigger_default_prompt,
} from "#paraglide/messages/community_bots_local_trigger_default_prompt"
import { community_bots_local_trigger_intro } from "#paraglide/messages/community_bots_local_trigger_intro"
import { community_bots_local_trigger_note } from "#paraglide/messages/community_bots_local_trigger_note"
import {
  community_bots_local_trigger_opening_chat,
} from "#paraglide/messages/community_bots_local_trigger_opening_chat"
import { community_bots_local_trigger_start_error } from "#paraglide/messages/community_bots_local_trigger_start_error"
import { community_bots_local_trigger_title } from "#paraglide/messages/community_bots_local_trigger_title"
import {
  community_bots_local_trigger_view_privacy,
} from "#paraglide/messages/community_bots_local_trigger_view_privacy"
import {
  community_bots_local_triggers_info_flow_label,
} from "#paraglide/messages/community_bots_local_triggers_info_flow_label"
import {
  community_bots_local_triggers_info_wake_bot,
} from "#paraglide/messages/community_bots_local_triggers_info_wake_bot"
import { community_bots_machine_label } from "#paraglide/messages/community_bots_machine_label"
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  Bot,
  ChevronLeft,
  MessageSquare,
  Monitor,
} from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { useCommunityRouter } from "@/contexts/community/module-route"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useStartBotChat } from "@/hooks/community/use-start-bot-chat"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { privacyHref } from "@/lib/community/navigation/community-route"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { useUiHandlers } from "@/stores/community"
import { TRIGGER_CONTROL_CLASS } from "./bot-trigger-shared"

const control = TRIGGER_CONTROL_CLASS

export function BotLocalTriggerCreateCard({
  bot,
  onBack,
  onCloseSheet,
}: {
  bot: { id: string; name: string }
  onBack: () => void
  onCloseSheet: () => void
}) {
  const source = useCommunityViewSource(`local-trigger-sheet:${bot.id}`)
  const { start, pending } = useStartBotChat(source)
  const startingChatRef = useRef(false)
  const router = useCommunityRouter()
  const uiHandlers = useUiHandlers()

  const handleAskBot = () => {
    if (startingChatRef.current) return
    startingChatRef.current = true
    trackAnalyticsEvent({
      kind: "interaction",
      name: "bot_triggers.local_ask_bot",
      surface: "bot_triggers_sheet",
      target: "ask_bot",
    })
    void Promise.resolve(
      start({
        botId: bot.id,
        content: community_bots_local_trigger_default_prompt(),
        onAccepted: onCloseSheet,
        errorMessage: community_bots_local_trigger_start_error(),
      }),
    ).finally(() => {
      startingChatRef.current = false
    })
  }

  return (
    <section
      className="space-y-6"
      data-testid={tid.botLocalTriggerPanel}
      aria-labelledby="bot-local-trigger-heading"
    >
      <div className="space-y-4">
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <IconButton
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid={tid.botWebhookChangeProvider}
              tooltip={community_bots_local_trigger_back_tooltip()}
              className="-ml-1.5 size-11 text-muted-foreground hover:text-foreground sm:size-7"
              onClick={onBack}
              disabled={pending}
            >
              <ChevronLeft className="size-4" aria-hidden />
            </IconButton>
            <Monitor className="size-5 shrink-0 text-foreground" aria-hidden />
            <h3
              id="bot-local-trigger-heading"
              className="text-base font-medium leading-snug text-foreground"
            >
              {community_bots_local_trigger_title()}
            </h3>
          </div>
          <p className="max-w-prose text-xs leading-relaxed text-muted-foreground">
            {community_bots_local_trigger_intro({ botName: bot.name })}
          </p>
        </div>

        <div className="space-y-2.5 rounded-xl bg-muted/40 p-3.5">
          <div
            aria-label={community_bots_local_triggers_info_flow_label()}
            className="flex flex-wrap items-center gap-1 sm:gap-1.5"
          >
            <Badge variant="secondary" className="gap-1 px-1.5 sm:px-2">
              <Monitor aria-hidden="true" className="size-3" />
              {community_bots_machine_label()}
            </Badge>
            <span className="inline-flex items-center gap-1 sm:gap-1.5">
              <ArrowRight
                aria-hidden="true"
                className="size-3 shrink-0 text-muted-foreground"
              />
              <Badge variant="outline" className="gap-1 bg-background px-1.5 sm:px-2">
                <Activity aria-hidden="true" className="size-3" />
                {community_bots_local_trigger_title()}
              </Badge>
            </span>
            <span className="inline-flex items-center gap-1 sm:gap-1.5">
              <ArrowRight
                aria-hidden="true"
                className="size-3 shrink-0 text-muted-foreground"
              />
              <Badge variant="secondary" className="gap-1 px-1.5 sm:px-2">
                <Bot aria-hidden="true" className="size-3" />
                {community_bots_local_triggers_info_wake_bot()}
              </Badge>
            </span>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {community_bots_local_trigger_note({ botName: bot.name })}
          </p>
        </div>
      </div>

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
        <Button
          type="button"
          variant="ghost"
          className={cn(
            control,
            "gap-1.5 px-2.5 text-muted-foreground hover:text-foreground",
          )}
          data-testid={tid.botLocalTriggerOpenPrivacy}
          disabled={pending}
          onClick={() => {
            trackAnalyticsEvent({
              kind: "interaction",
              name: "bot_triggers.local_view_privacy",
              surface: "bot_triggers_sheet",
              target: "privacy_local_triggers",
            })
            uiHandlers.cancelPendingNavigation?.()
            onCloseSheet()
            router.push(privacyHref(bot.id, undefined, { tab: "triggers" }))
          }}
        >
          <span>{community_bots_local_trigger_view_privacy()}</span>
          <ArrowUpRight className="size-3.5 shrink-0" aria-hidden />
        </Button>

        <Button
          type="button"
          className={cn(control, "min-w-0 max-w-full gap-1.5 px-4")}
          data-testid={tid.botLocalTriggerAskBot}
          disabled={pending}
          aria-busy={pending}
          onClick={handleAskBot}
        >
          <MessageSquare className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate leading-snug">
            {pending
              ? community_bots_local_trigger_opening_chat()
              : community_bots_local_trigger_ask_bot({ botName: bot.name })}
          </span>
        </Button>
      </div>
    </section>
  )
}
