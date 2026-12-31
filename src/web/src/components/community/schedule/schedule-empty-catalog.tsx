"use client"

import { common_action_jump } from "#paraglide/messages/common_action_jump"
import { community_bots_create_title } from "#paraglide/messages/community_bots_create_title"
import {
  community_bots_local_trigger_opening_chat,
} from "#paraglide/messages/community_bots_local_trigger_opening_chat"
import { community_schedule_ask_bot_named } from "#paraglide/messages/community_schedule_ask_bot_named"
import { community_schedule_ask_bot_new } from "#paraglide/messages/community_schedule_ask_bot_new"
import { community_schedule_ask_bot_schedule } from "#paraglide/messages/community_schedule_ask_bot_schedule"
import { community_schedule_bot_empty_desc } from "#paraglide/messages/community_schedule_bot_empty_desc"
import { community_schedule_bot_empty_title } from "#paraglide/messages/community_schedule_bot_empty_title"
import { community_schedule_choose_bot_label } from "#paraglide/messages/community_schedule_choose_bot_label"
import { community_schedule_empty_no_bots_desc } from "#paraglide/messages/community_schedule_empty_no_bots_desc"
import { community_schedule_empty_no_bots_title } from "#paraglide/messages/community_schedule_empty_no_bots_title"
import { community_schedule_empty_range_title } from "#paraglide/messages/community_schedule_empty_range_title"
import {
  community_schedule_empty_starter_one_of_bots,
} from "#paraglide/messages/community_schedule_empty_starter_one_of_bots"
import {
  community_schedule_empty_starter_subtitle,
} from "#paraglide/messages/community_schedule_empty_starter_subtitle"
import { community_schedule_idea_custom_cadence } from "#paraglide/messages/community_schedule_idea_custom_cadence"
import { community_schedule_idea_custom_desc } from "#paraglide/messages/community_schedule_idea_custom_desc"
import { community_schedule_idea_custom_prompt } from "#paraglide/messages/community_schedule_idea_custom_prompt"
import { community_schedule_idea_custom_title } from "#paraglide/messages/community_schedule_idea_custom_title"
import { community_schedule_idea_daily_cadence } from "#paraglide/messages/community_schedule_idea_daily_cadence"
import { community_schedule_idea_daily_desc } from "#paraglide/messages/community_schedule_idea_daily_desc"
import { community_schedule_idea_daily_prompt } from "#paraglide/messages/community_schedule_idea_daily_prompt"
import { community_schedule_idea_daily_title } from "#paraglide/messages/community_schedule_idea_daily_title"
import { community_schedule_idea_morning_cadence } from "#paraglide/messages/community_schedule_idea_morning_cadence"
import { community_schedule_idea_morning_desc } from "#paraglide/messages/community_schedule_idea_morning_desc"
import { community_schedule_idea_morning_prompt } from "#paraglide/messages/community_schedule_idea_morning_prompt"
import { community_schedule_idea_morning_title } from "#paraglide/messages/community_schedule_idea_morning_title"
import { community_schedule_idea_weekly_cadence } from "#paraglide/messages/community_schedule_idea_weekly_cadence"
import { community_schedule_idea_weekly_desc } from "#paraglide/messages/community_schedule_idea_weekly_desc"
import { community_schedule_idea_weekly_prompt } from "#paraglide/messages/community_schedule_idea_weekly_prompt"
import { community_schedule_idea_weekly_title } from "#paraglide/messages/community_schedule_idea_weekly_title"
import { community_schedule_jump_last_prefix } from "#paraglide/messages/community_schedule_jump_last_prefix"
import { community_schedule_jump_next_prefix } from "#paraglide/messages/community_schedule_jump_next_prefix"
import { community_schedule_show_all_bots } from "#paraglide/messages/community_schedule_show_all_bots"
import { useState } from "react"
import { Activity, ArrowRight, Bell, Bookmark, Bot, CalendarDays, ChevronDown, FileText } from "@/components/icons/lucide"
import { EmptyState } from "@/components/community/empty-state"
import { Button } from "@/components/ui/button"
import {
  trackEmptyStateCtaClick,
  useTrackEmptyStateShown,
} from "@/hooks/community/use-empty-state-telemetry"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { ScheduleActorAvatar } from "./schedule-actor"
import { formatScheduleJumpTime, type ScheduleRangeJumpTarget } from "./schedule-date"
import type { ScheduleActor } from "./schedule-types"

const SCHEDULE_STARTER_TEMPLATES = [
  {
    id: "daily-standup",
    title: community_schedule_idea_daily_title,
    description: community_schedule_idea_daily_desc,
    cadence: community_schedule_idea_daily_cadence,
    icon: FileText,
    prompt: community_schedule_idea_daily_prompt,
  },
  {
    id: "pr-ci-watch",
    title: community_schedule_idea_morning_title,
    description: community_schedule_idea_morning_desc,
    cadence: community_schedule_idea_morning_cadence,
    icon: Activity,
    prompt: community_schedule_idea_morning_prompt,
  },
  {
    id: "weekly-recap",
    title: community_schedule_idea_weekly_title,
    description: community_schedule_idea_weekly_desc,
    cadence: community_schedule_idea_weekly_cadence,
    icon: Bookmark,
    prompt: community_schedule_idea_weekly_prompt,
  },
  {
    id: "custom-reminder",
    title: community_schedule_idea_custom_title,
    description: community_schedule_idea_custom_desc,
    cadence: community_schedule_idea_custom_cadence,
    icon: Bell,
    prompt: community_schedule_idea_custom_prompt,
  },
] as const

export function ScheduleEmptyCatalog({
  bots,
  botsLoading = false,
  selectedBot,
  onAskBot,
  askingBot = false,
  onOpenBots,
  onClearBotFilter,
  outsideRangeJump = null,
  onJumpToSchedule,
  includeEmptyTestId = false,
}: {
  bots: readonly ScheduleActor[]
  botsLoading?: boolean
  selectedBot: ScheduleActor | null
  onAskBot?: (botId: string, prompt?: string) => void
  askingBot?: boolean
  onOpenBots?: () => void
  onClearBotFilter?: () => void
  outsideRangeJump?: ScheduleRangeJumpTarget | null
  onJumpToSchedule?: (targetDate: Date) => void
  includeEmptyTestId?: boolean
}) {
  const [expandedTemplateId, setExpandedTemplateId] = useState<string | null>(null)
  const [jumpBotPickerOpen, setJumpBotPickerOpen] = useState(false)
  const directBot = selectedBot ?? (bots.length === 1 ? bots[0] ?? null : null)
  const emptyVariant = outsideRangeJump && onJumpToSchedule
    ? "range_jump"
    : bots.length === 0
      ? (botsLoading ? null : "no_bots")
      : selectedBot
        ? "bot_filtered"
        : "starter_catalog"
  useTrackEmptyStateShown("schedule_catalog", emptyVariant, emptyVariant !== null)

  if (outsideRangeJump && onJumpToSchedule) {
    const jumpTimeLabel = formatScheduleJumpTime(outsideRangeJump.iso)
    const jumpPrefix = outsideRangeJump.kind === "next"
      ? community_schedule_jump_next_prefix()
      : community_schedule_jump_last_prefix()
    const emptyTitle = selectedBot
      ? community_schedule_bot_empty_title({ name: selectedBot.name })
      : community_schedule_empty_range_title()
    const targetEvent = outsideRangeJump.event

    return (
      <div
        data-slot="schedule-range-jump"
        data-jump-kind={outsideRangeJump.kind}
        className="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center gap-5 px-4 py-12 text-center sm:px-6"
      >
        <div
          data-slot="empty-state-icon"
          className="grid size-12 place-items-center rounded-full bg-muted text-muted-foreground"
        >
          <CalendarDays aria-hidden="true" className="size-6" />
        </div>

        <div className="flex flex-col items-center gap-1.5">
          <h2 className="text-base font-medium text-foreground">
            <span>{emptyTitle}</span>
          </h2>
          <p className="text-xs text-muted-foreground">
            <span>{targetEvent.title}</span>
            <span aria-hidden="true"> · </span>
            <span>@{targetEvent.creator.name}</span>
          </p>
        </div>

        <div
          className={cn(
            "flex w-full flex-col items-center justify-between gap-3 rounded-xl",
            "border border-border/50 bg-card/40 px-4 py-3 sm:flex-row",
          )}
        >
          <div className="flex min-w-0 flex-col items-center gap-0.5 sm:items-start">
            <span className="text-xs font-medium text-muted-foreground">
              {jumpPrefix}
            </span>
            <span className="text-sm font-semibold tabular-nums text-foreground">
              {jumpTimeLabel}
            </span>
          </div>
          <Button
            type="button"
            size="sm"
            className="min-h-10 w-full shrink-0 gap-1.5 sm:min-h-8 sm:w-auto"
            onClick={() => {
              trackEmptyStateCtaClick("schedule_catalog", "range_jump", "jump")
              onJumpToSchedule(outsideRangeJump.targetDate)
            }}
          >
            <span>{common_action_jump()}</span>
            <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground">
          {selectedBot && onClearBotFilter ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 px-2.5 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => {
                trackEmptyStateCtaClick("schedule_catalog", "range_jump", "clear_bot_filter")
                onClearBotFilter()
              }}
            >
              <span>{community_schedule_show_all_bots()}</span>
            </Button>
          ) : null}

          {directBot && onAskBot ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={askingBot}
              aria-busy={askingBot}
              className="h-8 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => {
                trackEmptyStateCtaClick("schedule_catalog", "range_jump", "ask_bot")
                onAskBot(directBot.id)
              }}
            >
              <ScheduleActorAvatar actor={directBot} size={15} />
              <span>
                {askingBot
                  ? community_bots_local_trigger_opening_chat()
                  : community_schedule_ask_bot_schedule({ name: directBot.name })}
              </span>
            </Button>
          ) : bots.length > 1 && onAskBot ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={askingBot}
              aria-busy={askingBot}
              aria-expanded={jumpBotPickerOpen}
              className="h-8 gap-1 px-2.5 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => setJumpBotPickerOpen((open) => !open)}
            >
              <span>
                {askingBot
                  ? community_bots_local_trigger_opening_chat()
                  : community_schedule_ask_bot_new()}
              </span>
              <ChevronDown
                className={cn("size-3 shrink-0 transition-transform duration-150", jumpBotPickerOpen && "rotate-180")}
                aria-hidden="true"
              />
            </Button>
          ) : null}
        </div>

        {jumpBotPickerOpen && !directBot && bots.length > 1 && onAskBot ? (
          <div className="flex flex-wrap items-center justify-center gap-1.5">
            {bots.map((bot) => (
              <button
                key={bot.id}
                type="button"
                disabled={askingBot}
                onClick={() => {
                  setJumpBotPickerOpen(false)
                  trackEmptyStateCtaClick("schedule_catalog", "range_jump", "ask_bot")
                  onAskBot(bot.id)
                }}
                className={cn(
                  "inline-flex min-h-11 items-center gap-1.5 rounded-full border border-border/50 sm:min-h-8",
                  "bg-background px-2.5 py-1 text-xs font-medium text-foreground",
                  "transition-colors duration-150 hover:bg-accent motion-reduce:transition-none",
                  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                )}
              >
                <ScheduleActorAvatar actor={bot} size={16} />
                <span>{bot.name}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    )
  }

  if (bots.length === 0) {
    if (botsLoading) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center px-6 py-12">
          <EmptyState
            icon={CalendarDays}
            label={community_schedule_empty_range_title()}
          />
        </div>
      )
    }
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-12">
        <EmptyState
          icon={Bot}
          label={community_schedule_empty_no_bots_title()}
          description={community_schedule_empty_no_bots_desc()}
          action={
            onOpenBots ? (
              <Button
                type="button"
                size="sm"
                data-testid={includeEmptyTestId ? tid.scheduleAskBot : undefined}
                className="min-h-11 sm:min-h-9"
                onClick={() => {
                  trackEmptyStateCtaClick("schedule_catalog", "no_bots", "create_bot")
                  onOpenBots()
                }}
              >
                {community_bots_create_title()}
              </Button>
            ) : undefined
          }
        />
      </div>
    )
  }

  if (selectedBot) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-12">
        <EmptyState
          icon={CalendarDays}
          label={community_schedule_bot_empty_title({ name: selectedBot.name })}
          description={community_schedule_bot_empty_desc({ name: selectedBot.name })}
          action={
            <>
              {onAskBot ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={askingBot}
                  aria-busy={askingBot}
                  className="min-h-11 sm:min-h-9"
                  onClick={() => {
                    trackEmptyStateCtaClick("schedule_catalog", "bot_filtered", "ask_bot")
                    onAskBot(selectedBot.id)
                  }}
                >
                  <span>
                    {askingBot
                      ? community_bots_local_trigger_opening_chat()
                      : community_schedule_ask_bot_named({ name: selectedBot.name })}
                  </span>
                </Button>
              ) : null}
              {onClearBotFilter ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 sm:min-h-9"
                  onClick={() => {
                    trackEmptyStateCtaClick("schedule_catalog", "bot_filtered", "clear_bot_filter")
                    onClearBotFilter()
                  }}
                >
                  {community_schedule_show_all_bots()}
                </Button>
              ) : null}
            </>
          }
        />
      </div>
    )
  }

  return (
    <div
      data-slot="schedule-empty-catalog"
      className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center gap-6 px-4 py-10 sm:px-6"
    >
      <div className="flex flex-col items-center gap-2 text-center">
        <div data-slot="empty-state-icon" className="grid size-12 place-items-center rounded-full bg-muted text-muted-foreground">
          <CalendarDays aria-hidden="true" className="size-6" />
        </div>
        <h2 className="text-base font-medium text-foreground">
          {community_schedule_empty_range_title()}
        </h2>
        <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
          <span>
            {community_schedule_empty_starter_subtitle({
              target: directBot ? directBot.name : community_schedule_empty_starter_one_of_bots(),
            })}
          </span>
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {SCHEDULE_STARTER_TEMPLATES.map((template) => {
          const Icon = template.icon
          const isExpanded = expandedTemplateId === template.id && !directBot && bots.length > 1
          return (
            <div
              key={template.id}
              data-slot="schedule-starter-card"
              className={cn(
                "flex flex-col rounded-lg border border-border/50 bg-card/40 transition-colors duration-150 motion-reduce:transition-none",
                !isExpanded && "hover:border-foreground/20 hover:bg-accent/35",
              )}
            >
              <button
                type="button"
                disabled={askingBot || !onAskBot}
                aria-expanded={!directBot && bots.length > 1 ? isExpanded : undefined}
                onClick={() => {
                  if (!onAskBot || askingBot) return
                  if (directBot) {
                    trackEmptyStateCtaClick("schedule_catalog", "starter_catalog", "pick_template")
                    onAskBot(directBot.id, template.prompt())
                    return
                  }
                  setExpandedTemplateId((current) => (current === template.id ? null : template.id))
                }}
                className="flex min-h-11 w-full flex-1 flex-col items-start gap-2 rounded-lg p-4 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:text-muted-foreground"
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2 text-sm font-medium text-foreground">
                    <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                    {template.title()}
                  </span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {template.cadence()}
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {template.description()}
                </p>
              </button>

              {isExpanded && onAskBot ? (
                <div className="flex flex-wrap items-center gap-1.5 bg-muted/35 px-4 py-2.5">
                  <span className="mr-1 text-xs text-muted-foreground">
                    {community_schedule_choose_bot_label()}
                  </span>
                  {bots.map((bot) => (
                    <Button
                      key={bot.id}
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={askingBot}
                      className="min-h-11 gap-1.5 px-2.5 text-xs sm:min-h-8"
                      onClick={() => {
                        setExpandedTemplateId(null)
                        trackEmptyStateCtaClick("schedule_catalog", "starter_catalog", "pick_template")
                        onAskBot(bot.id, template.prompt())
                      }}
                    >
                      <ScheduleActorAvatar actor={bot} size={16} />
                      <span className="max-w-32 truncate">{bot.name}</span>
                    </Button>
                  ))}
                </div>
              ) : null}
            </div>
          )
        })}
      </div>
    </div>
  )
}
