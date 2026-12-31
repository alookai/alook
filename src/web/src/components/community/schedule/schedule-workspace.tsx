"use client"

import { common_action_back } from "#paraglide/messages/common_action_back"
import { community_schedule_all_bots } from "#paraglide/messages/community_schedule_all_bots"
import { community_schedule_filter_by_bot_aria } from "#paraglide/messages/community_schedule_filter_by_bot_aria"
import { community_schedule_heading } from "#paraglide/messages/community_schedule_heading"
import { community_schedule_jump_date_aria } from "#paraglide/messages/community_schedule_jump_date_aria"
import { community_schedule_loading_range_aria } from "#paraglide/messages/community_schedule_loading_range_aria"
import { community_schedule_nav_earlier } from "#paraglide/messages/community_schedule_nav_earlier"
import { community_schedule_nav_later } from "#paraglide/messages/community_schedule_nav_later"
import { community_schedule_nav_next_week } from "#paraglide/messages/community_schedule_nav_next_week"
import { community_schedule_nav_prev_week } from "#paraglide/messages/community_schedule_nav_prev_week"
import { community_schedule_tasks_count_one } from "#paraglide/messages/community_schedule_tasks_count_one"
import { community_schedule_tasks_count_other } from "#paraglide/messages/community_schedule_tasks_count_other"
import { community_schedule_tasks_count_zero } from "#paraglide/messages/community_schedule_tasks_count_zero"
import { errors_updating } from "#paraglide/messages/errors_updating"
import { home_demo_agenda } from "#paraglide/messages/home_demo_agenda"
import { home_demo_schedule_view_aria } from "#paraglide/messages/home_demo_schedule_view_aria"
import { home_demo_today } from "#paraglide/messages/home_demo_today"
import { home_demo_week } from "#paraglide/messages/home_demo_week"
import { useMemo, useState } from "react"
import { Bot, ChevronDown, ChevronLeft, ChevronRight } from "@/components/icons/lucide"
import { ConversationResolutionErrorFrame } from "@/components/community/channels/conversation-resolution-error-frame"
import { Button } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useIsMobile } from "@/hooks/use-mobile"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { ScheduleActorAvatar } from "./schedule-actor"
import { ScheduleAgendaView } from "./schedule-agenda-view"
import { ScheduleBotNotice } from "./schedule-bot-notice"
import { ScheduleBotDot } from "./schedule-status"
import {
  addLocalDays,
  findOutsideRangeScheduleJump,
  formatMonthHeadingParts,
  getAgendaRangeBounds,
  getWeekDays,
  isSameLocalDay,
  localDayKey,
  startOfLocalDay,
} from "./schedule-date"
import { ScheduleDetailSheet } from "./schedule-detail-sheet"
import { ScheduleAgendaInlineSkeleton, SchedulePageSkeleton } from "./schedule-skeleton"
import { ScheduleEmptyCatalog } from "./schedule-empty-catalog"
import type {
  ScheduleActor,
  ScheduleBoundMessageState,
  ScheduleEventItem,
  ScheduleOccurrenceItem,
  ScheduleViewMode,
} from "./schedule-types"
import { ScheduleWeekView } from "./schedule-week-view"
import styles from "./schedule.module.css"

function ScheduleDesktopNavTray({
  view,
  anchorDate,
  stepDays,
  navigateDate,
  jumpToToday,
}: {
  view: ScheduleViewMode
  anchorDate: Date
  stepDays: number
  navigateDate: (next: Date) => void
  jumpToToday: () => void
}) {
  const hoverCapable = useHoverCapable()
  const prevLabel = view === "week" ? community_schedule_nav_prev_week() : community_schedule_nav_earlier()
  const nextLabel = view === "week" ? community_schedule_nav_next_week() : community_schedule_nav_later()
  const prevButton = (
    <button
      type="button"
      className={styles.navStep}
      aria-label={prevLabel}
      onClick={() => navigateDate(addLocalDays(anchorDate, -stepDays))}
    >
      <ChevronLeft className="size-4" />
    </button>
  )
  const nextButton = (
    <button
      type="button"
      className={styles.navStep}
      aria-label={nextLabel}
      onClick={() => navigateDate(addLocalDays(anchorDate, stepDays))}
    >
      <ChevronRight className="size-4" />
    </button>
  )

  return (
    <div className={cn(styles.navTray, "hidden shrink-0 sm:inline-flex")}>
      {hoverCapable ? (
        <Tooltip>
          <TooltipTrigger render={prevButton} />
          <TooltipContent>{prevLabel}</TooltipContent>
        </Tooltip>
      ) : prevButton}
      <button
        type="button"
        className={styles.todayKey}
        onClick={jumpToToday}
      >
        {home_demo_today()}
      </button>
      {hoverCapable ? (
        <Tooltip>
          <TooltipTrigger render={nextButton} />
          <TooltipContent>{nextLabel}</TooltipContent>
        </Tooltip>
      ) : nextButton}
    </div>
  )
}

const ALL_BOTS_VALUE = "__all__"

export function ScheduleWorkspace({
  view,
  onViewChange,
  anchorDate,
  onAnchorDateChange,
  selectedBotId,
  onSelectedBotIdChange,
  bots,
  botsLoading = false,
  events = [],
  occurrences,
  loading = false,
  refreshing = false,
  error = null,
  errorCause,
  retrying = false,
  onRetry,
  onBack,
  selectedOccurrenceKey: controlledSelectedOccurrenceKey,
  onSelectedOccurrenceKeyChange,
  boundMessage,
  onOpenSource,
  onAskBot,
  askingBot = false,
  onOpenBots,
}: {
  view: ScheduleViewMode
  onViewChange: (view: ScheduleViewMode) => void
  anchorDate: Date
  onAnchorDateChange: (date: Date) => void
  selectedBotId: string | null
  onSelectedBotIdChange: (botId: string | null) => void
  bots: readonly ScheduleActor[]
  botsLoading?: boolean
  events?: readonly ScheduleEventItem[]
  occurrences: readonly ScheduleOccurrenceItem[]
  loading?: boolean
  refreshing?: boolean
  error?: string | null
  errorCause?: unknown
  retrying?: boolean
  onRetry?: () => void
  onBack?: () => void
  selectedOccurrenceKey?: string | null
  onSelectedOccurrenceKeyChange?: (key: string | null) => void
  boundMessage?: ScheduleBoundMessageState
  onOpenSource?: (source: ScheduleOccurrenceItem["event"]["sourceMessage"]) => void
  onAskBot?: (botId: string, prompt?: string) => void
  askingBot?: boolean
  onOpenBots?: () => void
}) {
  const [datePopoverOpen, setDatePopoverOpen] = useState(false)
  const [dateDirection, setDateDirection] = useState<-1 | 0 | 1>(0)
  const [viewDirection, setViewDirection] = useState<-1 | 0 | 1>(0)
  const anchorDay = startOfLocalDay(anchorDate)
  const anchorKey = localDayKey(anchorDay)
  const [selectedDayState, setSelectedDayState] = useState<{
    anchorKey: string
    day: Date
  }>(() => ({ anchorKey, day: anchorDay }))
  const selectedDay = selectedDayState.anchorKey === anchorKey ? selectedDayState.day : anchorDay
  const [uncontrolledSelectedOccurrenceKey, setUncontrolledSelectedOccurrenceKey] = useState<string | null>(null)
  const selectedOccurrenceKey = controlledSelectedOccurrenceKey !== undefined
    ? controlledSelectedOccurrenceKey
    : uncontrolledSelectedOccurrenceKey
  const setSelectedOccurrenceKey = (nextKey: string | null) => {
    if (controlledSelectedOccurrenceKey === undefined) {
      setUncontrolledSelectedOccurrenceKey(nextKey)
    }
    onSelectedOccurrenceKeyChange?.(nextKey)
  }

  const navigateDate = (nextDate: Date) => {
    const normalized = startOfLocalDay(nextDate)
    const currentMs = anchorDay.getTime()
    const nextMs = normalized.getTime()
    setDateDirection(nextMs === currentMs ? 0 : nextMs > currentMs ? 1 : -1)
    setSelectedDayState({ anchorKey: localDayKey(normalized), day: normalized })
    onAnchorDateChange(normalized)
  }

  const navigateView = (nextView: ScheduleViewMode) => {
    if (nextView === view) return
    setViewDirection(nextView === "agenda" ? 1 : -1)
    onViewChange(nextView)
  }

  const weekDays = useMemo(() => getWeekDays(anchorDate), [anchorDate])
  const handleSelectDay = (nextDay: Date) => {
    const normalized = startOfLocalDay(nextDay)
    const currentMs = selectedDay.getTime()
    const nextMs = normalized.getTime()
    setDateDirection(nextMs === currentMs ? 0 : nextMs > currentMs ? 1 : -1)
    if (weekDays.some((day) => isSameLocalDay(day, normalized))) {
      setSelectedDayState({ anchorKey, day: normalized })
      return
    }
    const windowStartMs = weekDays[0] ? startOfLocalDay(weekDays[0]).getTime() : anchorDay.getTime()
    const step = nextMs < windowStartMs ? -7 : 7
    const shiftedAnchor = addLocalDays(anchorDay, step)
    const nextWindowDays = getWeekDays(shiftedAnchor)
    const targetAnchor = nextWindowDays.some((day) => isSameLocalDay(day, normalized))
      ? shiftedAnchor
      : normalized
    setSelectedDayState({ anchorKey: localDayKey(targetAnchor), day: normalized })
    onAnchorDateChange(targetAnchor)
  }

  const weekKey = weekDays[0] ? localDayKey(weekDays[0]) : anchorKey
  const rangeKey = anchorKey
  const headingDays = useMemo(
    () => (view === "agenda" ? getAgendaRangeBounds(anchorDate, 30) : weekDays),
    [anchorDate, view, weekDays],
  )
  const headingParts = useMemo(
    () => formatMonthHeadingParts(headingDays, anchorDate),
    [headingDays, anchorDate],
  )
  const monthHeadingKey = `${headingParts.month}-${headingParts.year}`

  const filteredOccurrences = useMemo(() => {
    if (!selectedBotId) return occurrences
    return occurrences.filter((item) => item.event.creator.id === selectedBotId)
  }, [occurrences, selectedBotId])

  const filteredEvents = useMemo(() => {
    if (!selectedBotId) return events
    return events.filter((event) => event.creator.id === selectedBotId)
  }, [events, selectedBotId])

  const outsideRangeJump = useMemo(
    () => (filteredOccurrences.length === 0 ? findOutsideRangeScheduleJump(filteredEvents) : null),
    [filteredEvents, filteredOccurrences.length],
  )

  const activeOccurrence = useMemo(() => {
    if (!selectedOccurrenceKey) return null
    return filteredOccurrences.find((item) => item.occurrenceKey === selectedOccurrenceKey) ?? null
  }, [filteredOccurrences, selectedOccurrenceKey])

  const selectedBot = useMemo(
    () => (selectedBotId ? bots.find((b) => b.id === selectedBotId) ?? null : null),
    [bots, selectedBotId],
  )

  const botSelectItems = useMemo(
    () => [
      { value: ALL_BOTS_VALUE, label: community_schedule_all_bots() },
      ...bots.map((bot) => ({
        value: bot.id,
        label: bot.name,
      })),
    ],
    [bots],
  )

  const jumpToToday = () => navigateDate(new Date())
  const isMobile = useIsMobile()
  const monthLabel = isMobile ? headingParts.monthShort : headingParts.month
  const stepDays = view === "week" ? 7 : 14
  const taskCountLabel = refreshing
    ? errors_updating()
    : filteredOccurrences.length === 0
      ? community_schedule_tasks_count_zero()
      : filteredOccurrences.length === 1
        ? community_schedule_tasks_count_one()
        : community_schedule_tasks_count_other({ count: filteredOccurrences.length })
  const viewMotionClass = viewDirection > 0
    ? styles.slideFromRightSoft
    : viewDirection < 0
      ? styles.slideFromLeftSoft
      : undefined

  if (loading && occurrences.length === 0) {
    return <SchedulePageSkeleton onBack={onBack} />
  }

  const emptyRangeState = (
    <ScheduleEmptyCatalog
      bots={bots}
      botsLoading={botsLoading}
      selectedBot={selectedBot}
      onAskBot={onAskBot}
      askingBot={askingBot}
      onOpenBots={onOpenBots}
      onClearBotFilter={selectedBot ? () => onSelectedBotIdChange(null) : undefined}
      outsideRangeJump={outsideRangeJump}
      onJumpToSchedule={navigateDate}
      includeEmptyTestId
    />
  )

  return (
    <section
      data-alook="schedule-workspace"
      aria-labelledby="schedule-heading"
      data-testid={tid.schedulePage}
      data-schedule-refreshing={refreshing ? "true" : "false"}
      className="flex min-h-0 flex-1 flex-col bg-background"
    >
      <h1 id="schedule-heading" className="sr-only">
        {community_schedule_heading()}
      </h1>

      <header className="relative shrink-0 border-b border-border/55 bg-background px-4 py-2.5 sm:px-6 sm:py-3">
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <div className="flex items-center justify-between gap-2 sm:flex-col sm:items-start sm:gap-0.5">
            <div className="flex min-w-0 items-center gap-2">
              {onBack ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="shrink-0 text-muted-foreground hover:text-foreground sm:hidden"
                  aria-label={common_action_back()}
                  onClick={onBack}
                >
                  <ChevronLeft className="size-5" />
                </Button>
              ) : null}

              <Popover open={datePopoverOpen} onOpenChange={setDatePopoverOpen}>
                <PopoverTrigger
                  render={
                    <button
                      type="button"
                      data-open={datePopoverOpen || undefined}
                      aria-label={community_schedule_jump_date_aria({
                        month: monthLabel,
                        year: String(headingParts.year),
                      })}
                      className={cn(
                        styles.monthTrigger,
                        "min-w-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                      )}
                    />
                  }
                >
                  <span
                    key={monthHeadingKey}
                    className={cn(
                      dateDirection !== 0 && styles.contentFadeIn,
                      "truncate text-lg leading-snug font-semibold tracking-tight text-foreground sm:text-xl",
                    )}
                  >
                    <span className="sm:hidden">{headingParts.monthShort}</span>
                    <span className="hidden sm:inline">{headingParts.month}</span>
                    {" "}
                    <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">
                      {headingParts.year}
                    </span>
                  </span>
                  <span className={styles.monthChevron} aria-hidden>
                    <ChevronDown className="size-3.5" />
                  </span>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-auto p-1">
                  <Calendar
                    mode="single"
                    weekStartsOn={1}
                    selected={anchorDate}
                    onSelect={(picked) => {
                      if (picked) {
                        navigateDate(picked)
                        setDatePopoverOpen(false)
                      }
                    }}
                  />
                </PopoverContent>
              </Popover>
            </div>

            <div className="hidden items-center gap-1.5 font-mono text-[0.6875rem] leading-none tabular-nums text-muted-foreground sm:flex">
              <span>{headingParts.rangeShort}</span>
              <span aria-hidden className="text-border">·</span>
              <span>{taskCountLabel}</span>
            </div>

            <div className={cn(styles.navTray, "inline-flex shrink-0 sm:hidden")}>
              <button
                type="button"
                className={styles.navStep}
                aria-label={view === "week" ? community_schedule_nav_prev_week() : community_schedule_nav_earlier()}
                onClick={() => navigateDate(addLocalDays(anchorDate, -stepDays))}
              >
                <ChevronLeft className="size-4" />
              </button>
              <button
                type="button"
                className={styles.todayKey}
                onClick={jumpToToday}
              >
                {home_demo_today()}
              </button>
              <button
                type="button"
                className={styles.navStep}
                aria-label={view === "week" ? community_schedule_nav_next_week() : community_schedule_nav_later()}
                onClick={() => navigateDate(addLocalDays(anchorDate, stepDays))}
              >
                <ChevronRight className="size-4" />
              </button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 sm:justify-end">
            <ScheduleDesktopNavTray
              view={view}
              anchorDate={anchorDate}
              stepDays={stepDays}
              navigateDate={navigateDate}
              jumpToToday={jumpToToday}
            />

            {bots.length > 0 ? (
              <Select
                items={botSelectItems}
                value={selectedBotId ?? ALL_BOTS_VALUE}
                onValueChange={(next) => {
                  onSelectedBotIdChange(!next || next === ALL_BOTS_VALUE ? null : next)
                }}
              >
                <SelectTrigger
                  aria-label={community_schedule_filter_by_bot_aria()}
                  className={cn(styles.filterPill, "w-36 sm:w-40")}
                >
                  <SelectValue>
                    {selectedBot ? (
                      <span className="flex min-w-0 items-center gap-1.5">
                        <ScheduleBotDot actorId={selectedBot.id} size="sm" />
                        <ScheduleActorAvatar actor={selectedBot} size={18} />
                        <span className="truncate">{selectedBot.name}</span>
                      </span>
                    ) : (
                      <span className="flex min-w-0 items-center gap-1.5 text-foreground/85">
                        <Bot className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                        <span className="truncate">{community_schedule_all_bots()}</span>
                      </span>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_BOTS_VALUE}>{community_schedule_all_bots()}</SelectItem>
                  {bots.map((bot) => (
                    <SelectItem key={bot.id} value={bot.id}>
                      <span className="flex min-w-0 items-center gap-2">
                        <ScheduleBotDot actorId={bot.id} size="sm" />
                        <ScheduleActorAvatar actor={bot} size={18} />
                        <span className="truncate">{bot.name}</span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}

            <Tabs
              value={view}
              onValueChange={(next) => {
                if (next === "week" || next === "agenda") navigateView(next)
              }}
              className="shrink-0"
            >
              <TabsList aria-label={home_demo_schedule_view_aria()}>
                <TabsTrigger value="week">{home_demo_week()}</TabsTrigger>
                <TabsTrigger value="agenda">{home_demo_agenda()}</TabsTrigger>
              </TabsList>
            </Tabs>
          </div>
        </div>

        {refreshing ? (
          <div
            role="progressbar"
            aria-label={community_schedule_loading_range_aria()}
            className={cn(styles.loadingRail, styles.contentFadeIn)}
          >
            <div className={styles.loadingRailBar} />
          </div>
        ) : null}
      </header>

      {!(bots.length === 0 && !botsLoading && !refreshing && !error && filteredOccurrences.length === 0) ? (
        <ScheduleBotNotice
          bots={bots}
          botsLoading={botsLoading}
          selectedBot={selectedBot}
          onAskBot={onAskBot}
          askingBot={askingBot}
          onOpenBots={onOpenBots}
        />
      ) : null}

      {error && occurrences.length === 0 ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <ConversationResolutionErrorFrame
            as="div"
            title={error}
            source="schedule"
            error={errorCause}
            retrying={retrying}
            onRetry={() => onRetry?.()}
          />
        </div>
      ) : view === "week" ? (
        <div key="week-panel" className={cn("flex min-h-0 flex-1 flex-col overflow-hidden", viewMotionClass)}>
          <ScheduleWeekView
            weekKey={weekKey}
            direction={dateDirection}
            refreshing={refreshing}
            weekDays={weekDays}
            selectedDay={selectedDay}
            onSelectDay={handleSelectDay}
            occurrences={filteredOccurrences}
            selectedOccurrenceKey={selectedOccurrenceKey}
            onSelectOccurrence={(item) => setSelectedOccurrenceKey(item.occurrenceKey)}
            emptyState={emptyRangeState}
          />
        </div>
      ) : (
        <div key="agenda-panel" className={cn("flex min-h-0 flex-1 flex-col overflow-hidden", viewMotionClass)}>
          <ScheduleAgendaView
            rangeKey={rangeKey}
            direction={dateDirection}
            refreshing={refreshing}
            occurrences={filteredOccurrences}
            selectedOccurrenceKey={selectedOccurrenceKey}
            onSelectOccurrence={(item) => setSelectedOccurrenceKey(item.occurrenceKey)}
            motionStyles={styles}
            loadingSkeleton={<ScheduleAgendaInlineSkeleton />}
            emptyState={emptyRangeState}
          />
        </div>
      )}

      <ScheduleDetailSheet
        occurrence={activeOccurrence}
        open={Boolean(activeOccurrence)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setSelectedOccurrenceKey(null)
        }}
        boundMessage={boundMessage}
        onOpenSource={onOpenSource}
        onAskBot={onAskBot}
        askingBot={askingBot}
      />
    </section>
  )
}
