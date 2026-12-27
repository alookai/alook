"use client"

import { useState } from "react"
import { Activity, Bell, Bookmark, Bot, CalendarDays, FileText } from "@/components/icons/lucide"
import { EmptyState } from "@/components/community/empty-state"
import { Button } from "@/components/ui/button"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { ScheduleActorAvatar } from "./schedule-actor"
import type { ScheduleActor } from "./schedule-types"

const SCHEDULE_STARTER_TEMPLATES = [
  {
    id: "daily-standup",
    title: "Daily summary",
    description: "Summarize channel updates every weekday at 9:00 AM.",
    cadence: "Weekdays · 9:00 AM",
    icon: FileText,
    prompt:
      "Set up a recurring schedule every weekday at 9:00 AM to summarize recent channel updates into a short standup digest. First confirm which channel to summarize and where to post it.",
  },
  {
    id: "pr-ci-watch",
    title: "Morning project check",
    description: "Check open tasks and flag anything that needs attention every morning.",
    cadence: "Weekdays · 10:00 AM",
    icon: Activity,
    prompt:
      "Set up a recurring weekday 10:00 AM schedule to check open pull requests and failing CI runs, then report blockers. First ask which repository and conversation to post updates in.",
  },
  {
    id: "weekly-recap",
    title: "Weekly recap",
    description: "Compile key decisions and open threads every Friday afternoon.",
    cadence: "Fridays · 4:00 PM",
    icon: Bookmark,
    prompt:
      "Set up a weekly Friday 4:00 PM schedule to compile a concise recap of decisions and open threads from the week. First ask which channels to include and where to post the recap.",
  },
  {
    id: "custom-reminder",
    title: "Custom reminder",
    description: "Create a one-time or recurring reminder in any channel or DM.",
    cadence: "Flexible",
    icon: Bell,
    prompt:
      "Help me set up a custom one-time or recurring reminder. First ask me what you should remind me about, when it should run, and which conversation to post in.",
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
  includeEmptyTestId = false,
}: {
  bots: readonly ScheduleActor[]
  botsLoading?: boolean
  selectedBot: ScheduleActor | null
  onAskBot?: (botId: string, prompt?: string) => void
  askingBot?: boolean
  onOpenBots?: () => void
  onClearBotFilter?: () => void
  includeEmptyTestId?: boolean
}) {
  const [expandedTemplateId, setExpandedTemplateId] = useState<string | null>(null)
  const directBot = selectedBot ?? (bots.length === 1 ? bots[0] ?? null : null)

  if (bots.length === 0) {
    if (botsLoading) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center px-6 py-12">
          <EmptyState
            icon={CalendarDays}
            label="No scheduled tasks in this range."
          />
        </div>
      )
    }
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-12">
        <EmptyState
          icon={Bot}
          label="No scheduled tasks yet"
          description="Schedules are run by your bots. Create a bot first to automate recurring digests, checks, and reminders."
          action={
            onOpenBots ? (
              <Button
                type="button"
                size="sm"
                data-testid={includeEmptyTestId ? tid.scheduleAskBot : undefined}
                className="min-h-11 sm:min-h-9"
                onClick={onOpenBots}
              >
                Create a bot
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
          label={`No scheduled tasks for ${selectedBot.name} in this range`}
          description={`Ask ${selectedBot.name} to set up a recurring or one-time schedule, or view all bots.`}
          action={
            <>
              {onAskBot ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={askingBot}
                  aria-busy={askingBot}
                  className="min-h-11 sm:min-h-9"
                  onClick={() => onAskBot(selectedBot.id)}
                >
                  {askingBot ? "Starting chat…" : `Ask ${selectedBot.name}`}
                </Button>
              ) : null}
              {onClearBotFilter ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 sm:min-h-9"
                  onClick={onClearBotFilter}
                >
                  Show all bots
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
        <h2 className="text-base font-medium text-foreground">No scheduled tasks in this range</h2>
        <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
          Pick a starter schedule to start a chat with {directBot ? directBot.name : "one of your bots"}, or ask a bot to schedule anything.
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
                    onAskBot(directBot.id, template.prompt)
                    return
                  }
                  setExpandedTemplateId((current) => (current === template.id ? null : template.id))
                }}
                className="flex min-h-11 w-full flex-1 flex-col items-start gap-2 rounded-lg p-4 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:text-muted-foreground"
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2 text-sm font-medium text-foreground">
                    <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                    {template.title}
                  </span>
                  <span className="shrink-0 font-mono text-xs text-muted-foreground">
                    {template.cadence}
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {template.description}
                </p>
              </button>

              {isExpanded && onAskBot ? (
                <div className="flex flex-wrap items-center gap-1.5 border-t border-border/50 px-4 py-2.5">
                  <span className="mr-1 text-xs text-muted-foreground">Choose bot:</span>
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
                        onAskBot(bot.id, template.prompt)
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
