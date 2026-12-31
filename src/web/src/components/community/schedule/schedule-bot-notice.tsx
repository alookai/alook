"use client"

import {
  community_bots_local_trigger_opening_chat,
} from "#paraglide/messages/community_bots_local_trigger_opening_chat"
import { community_bots_privacy_open_my_bots } from "#paraglide/messages/community_bots_privacy_open_my_bots"
import { community_schedule_ask_bot } from "#paraglide/messages/community_schedule_ask_bot"
import { community_schedule_ask_bot_schedule } from "#paraglide/messages/community_schedule_ask_bot_schedule"
import { community_schedule_choose_bot_to_message } from "#paraglide/messages/community_schedule_choose_bot_to_message"
import { community_schedule_notice_aria } from "#paraglide/messages/community_schedule_notice_aria"
import { community_schedule_notice_ask_bots } from "#paraglide/messages/community_schedule_notice_ask_bots"
import { community_schedule_notice_create_first } from "#paraglide/messages/community_schedule_notice_create_first"
import { useState } from "react"
import { Bot, ChevronDown, ExternalLink } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { tid } from "@/lib/community/testids"
import { ScheduleActorAvatar } from "./schedule-actor"
import type { ScheduleActor } from "./schedule-types"

const NOTICE_ACTION_CLASS =
  "h-8 shrink-0 gap-1.5 rounded-full border border-border/75 bg-background/90 px-3 text-xs font-medium text-foreground shadow-none hover:bg-muted dark:border-white/12 dark:bg-white/6 dark:hover:bg-white/10 sm:h-7"

export function ScheduleBotNotice({
  bots,
  botsLoading = false,
  selectedBot,
  onAskBot,
  askingBot = false,
  onOpenBots,
}: {
  bots: readonly ScheduleActor[]
  botsLoading?: boolean
  selectedBot: ScheduleActor | null
  onAskBot?: (botId: string) => void
  askingBot?: boolean
  onOpenBots?: () => void
}) {
  const [pickerOpen, setPickerOpen] = useState(false)
  const directBot = selectedBot ?? (bots.length === 1 ? bots[0] ?? null : null)
  const zeroBotsConfirmed = bots.length === 0 && !botsLoading

  return (
    <div
      role="note"
      aria-label={community_schedule_notice_aria()}
      className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 bg-muted/35 px-4 py-2 dark:bg-white/3 sm:px-6"
    >
      <p className="min-w-0 text-xs leading-relaxed text-muted-foreground">
        <Bot className="mr-1.5 inline-block size-3.5 align-[-0.18em] text-muted-foreground" aria-hidden />
        {zeroBotsConfirmed
          ? community_schedule_notice_create_first()
          : community_schedule_notice_ask_bots()}
      </p>

      {bots.length === 0 ? (
        zeroBotsConfirmed && onOpenBots ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid={tid.scheduleAskBot}
            onClick={onOpenBots}
            className={NOTICE_ACTION_CLASS}
          >
            <span>{community_bots_privacy_open_my_bots()}</span>
            <ExternalLink className="size-3 shrink-0 text-muted-foreground" aria-hidden />
          </Button>
        ) : null
      ) : directBot && onAskBot ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid={tid.scheduleAskBot}
          disabled={askingBot}
          aria-busy={askingBot}
          onClick={() => onAskBot(directBot.id)}
          className={NOTICE_ACTION_CLASS}
        >
          <ScheduleActorAvatar actor={directBot} size={16} />
          <span>
            {askingBot
              ? community_bots_local_trigger_opening_chat()
              : community_schedule_ask_bot_schedule({ name: directBot.name })}
          </span>
          <ExternalLink className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        </Button>
      ) : onAskBot ? (
        <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
          <PopoverTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid={tid.scheduleAskBot}
                disabled={askingBot}
                aria-busy={askingBot}
                className={NOTICE_ACTION_CLASS}
              />
            }
          >
            <span>
              {askingBot
                ? community_bots_local_trigger_opening_chat()
                : community_schedule_ask_bot()}
            </span>
            <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden />
          </PopoverTrigger>
          <PopoverContent align="end" className="w-56 p-1.5">
            <div className="px-2 py-1 text-2xs font-medium text-muted-foreground">
              {community_schedule_choose_bot_to_message()}
            </div>
            <div className="flex flex-col gap-0.5">
              {bots.map((bot) => (
                <button
                  key={bot.id}
                  type="button"
                  onClick={() => {
                    setPickerOpen(false)
                    onAskBot(bot.id)
                  }}
                  className="flex min-h-9 w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium text-foreground transition-colors duration-150 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none"
                >
                  <ScheduleActorAvatar actor={bot} size={20} />
                  <span className="min-w-0 flex-1 truncate">{bot.name}</span>
                  <ExternalLink className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                </button>
              ))}
            </div>
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  )
}
