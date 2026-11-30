"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useEffect, useMemo } from "react"
import { isPresenceOnline } from "@alook/shared"
import { BarChart3, Bot as BotIcon, ChevronLeft, ChevronRight, Monitor } from "@/components/icons/lucide"
import { AgentAvatar } from "@/components/avatar"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import type { BotSummary, BotUsageDay } from "@/hooks/community/use-bots"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import type { BotMachineGroup } from "./bot-list-types"
import {
  computeCacheSharePct,
  formatCompactTokens,
  formatExactTokens,
  formatMetricValue,
  formatUsageDayLabel,
  rollupBotUsage,
  rollupCollectionUsage,
  rollupMachinesUsage,
  type AggregatedUsageDay,
  type UsageWindowDays,
} from "./bot-token-usage-model"

const LEADERBOARD_PAGE_SIZE = 5
const METER_BLOCKS = 10

function barHeightPercent(value: number, peak: number): number {
  if (value <= 0 || peak <= 0) return 0
  return Math.max(8, Math.round((value / peak) * 100))
}

function formatSummaryTotal(total: number): string {
  const compact = formatCompactTokens(total)
  const exact = formatExactTokens(total)
  return compact === exact ? compact : `${compact} (${exact})`
}

function formatOrdinalRank(rank: number): string {
  const mod100 = rank % 100
  if (mod100 >= 11 && mod100 <= 13) return `${rank}th`
  const mod10 = rank % 10
  if (mod10 === 1) return `${rank}st`
  if (mod10 === 2) return `${rank}nd`
  if (mod10 === 3) return `${rank}rd`
  return `${rank}th`
}

function RankBadge({ rank }: { rank: number }) {
  const label = formatOrdinalRank(rank)
  if (rank === 1) {
    return (
      <Badge variant="default" className="w-10 justify-center px-1.5 font-mono tabular-nums">
        {label}
      </Badge>
    )
  }
  if (rank === 2) {
    return (
      <Badge variant="secondary" className="w-10 justify-center px-1.5 font-mono tabular-nums">
        {label}
      </Badge>
    )
  }
  if (rank === 3) {
    return (
      <Badge variant="outline" className="w-10 justify-center px-1.5 font-mono tabular-nums text-muted-foreground">
        {label}
      </Badge>
    )
  }
  return (
    <span className="inline-flex w-10 shrink-0 items-center justify-center font-mono text-xs tabular-nums text-muted-foreground">
      {label}
    </span>
  )
}

function RetroStepMeter({
  value,
  peak,
  rank,
}: {
  value: number
  peak: number
  rank: number
}) {
  const filled = peak > 0 && value > 0
    ? Math.max(1, Math.round((value / peak) * METER_BLOCKS))
    : 0
  const fillClass = rank === 1
    ? "bg-primary"
    : rank <= 3
      ? "bg-primary/65"
      : "bg-foreground/30"
  return (
    <span aria-hidden className="hidden items-center gap-0.5 sm:inline-flex">
      {Array.from({ length: METER_BLOCKS }, (_, index) => (
        <span
          key={index}
          className={cn(
            "h-2.5 w-2 rounded-xs transition-colors motion-reduce:transition-none",
            index < filled ? fillClass : "bg-muted",
          )}
        />
      ))}
    </span>
  )
}

function TokenMixShareBar({
  input,
  output,
  cache,
  rawDay,
  unavailable,
}: {
  input: number
  output: number
  cache: number
  rawDay?: BotUsageDay
  unavailable?: boolean
}) {
  if (unavailable && !rawDay) {
    return (
      <div className="flex min-h-8 flex-col justify-center gap-2">
        <div aria-hidden className="h-1.5 w-full rounded-full bg-muted/60" />
        <span className="text-xs text-muted-foreground">No usage recorded on this day.</span>
      </div>
    )
  }

  const total = input + output + cache
  const segments = [
    {
      key: "output",
      label: "Output",
      value: output,
      display: rawDay ? formatMetricValue(rawDay.metrics.output, "compact") : formatCompactTokens(output),
      isNull: rawDay ? rawDay.metrics.output === null : false,
      barClass: "bg-primary",
    },
    {
      key: "input",
      label: "New input",
      value: input,
      display: rawDay ? formatMetricValue(rawDay.metrics.input, "compact") : formatCompactTokens(input),
      isNull: rawDay ? rawDay.metrics.input === null : false,
      barClass: "bg-primary/55",
    },
    {
      key: "cache",
      label: "Cached",
      value: cache,
      display: rawDay ? formatMetricValue(rawDay.metrics.cache, "compact") : formatCompactTokens(cache),
      isNull: rawDay ? rawDay.metrics.cache === null : false,
      barClass: "bg-foreground/20",
    },
  ]

  const activeSegments = segments.filter((segment) => segment.value > 0)
  const visibleLegend = rawDay ? segments : activeSegments
  const cacheShare = computeCacheSharePct(total, cache)

  if (total <= 0 && !rawDay) return null

  return (
    <div className="flex min-h-8 flex-col justify-center gap-2">
      <div aria-hidden className="flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full bg-muted/60">
        {activeSegments.map((segment) => (
          <div
            key={segment.key}
            className={cn(
              "h-full min-w-1 transition-all duration-200 ease-out motion-reduce:transition-none first:rounded-l-full last:rounded-r-full",
              segment.barClass,
            )}
            style={{ flex: `${segment.value} 1 0` }}
          />
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {visibleLegend.map((segment) => (
          <span key={segment.key} className="inline-flex items-center gap-1.5">
            <span aria-hidden className={cn("size-2 shrink-0 rounded-xs", segment.barClass)} />
            <span>{segment.label}</span>
            <span className={cn("font-mono tabular-nums", segment.isNull ? "text-muted-foreground" : "font-medium text-foreground")}>
              {segment.display}
            </span>
            {segment.key === "cache" && cacheShare !== null && (
              <span className="text-muted-foreground">({cacheShare}%)</span>
            )}
          </span>
        ))}
      </div>
    </div>
  )
}

function DayTooltipBody({
  day,
  rawDay,
}: {
  day: AggregatedUsageDay
  rawDay?: BotUsageDay
}) {
  const dayCachePct = computeCacheSharePct(day.total, day.cache)
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-4">
        <span className="font-medium">
          {formatUsageDayLabel(day.day)}
          {day.period === "in_progress" && <span className="ml-1 opacity-75">Today</span>}
        </span>
        <span className="font-mono font-medium tabular-nums">
          {day.unavailable ? "No data" : formatSummaryTotal(day.total)}
        </span>
      </div>
      {day.unavailable && !rawDay ? (
        <span className="opacity-75">No usage recorded</span>
      ) : (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 opacity-85">
          <span>
            Output{" "}
            <span className="font-mono tabular-nums">
              {rawDay ? formatMetricValue(rawDay.metrics.output, "compact") : formatCompactTokens(day.output)}
            </span>
          </span>
          <span>
            New input{" "}
            <span className="font-mono tabular-nums">
              {rawDay ? formatMetricValue(rawDay.metrics.input, "compact") : formatCompactTokens(day.input)}
            </span>
          </span>
          <span>
            Cached{" "}
            <span className="font-mono tabular-nums">
              {rawDay ? formatMetricValue(rawDay.metrics.cache, "compact") : formatCompactTokens(day.cache)}
            </span>
            {dayCachePct !== null && ` (${dayCachePct}%)`}
          </span>
        </div>
      )}
    </div>
  )
}

function formatTodayVsAvg(todayTotal: number | null, dailyAvg: number): { value: string; delta: string | null } | null {
  if (todayTotal === null) return null
  const value = formatCompactTokens(todayTotal)
  if (dailyAvg <= 0) return { value, delta: null }
  const pct = Math.round(((todayTotal - dailyAvg) / dailyAvg) * 100)
  const sign = pct > 0 ? "+" : ""
  return { value, delta: `${sign}${pct}% vs avg` }
}

function InteractiveUsageChart({
  days,
  windowDays,
  total,
  dailyAvg,
  todayTotal,
  hasKnownData,
  input,
  output,
  cache,
  selectedDayKey,
  onSelectDay,
  showPeriodLabel = true,
  heightClass = "h-24",
  barTestId,
  summaryTestId,
  rawDaysByKey,
  ariaLabel,
}: {
  days: AggregatedUsageDay[]
  windowDays: UsageWindowDays
  total: number
  dailyAvg: number
  todayTotal?: number | null
  hasKnownData: boolean
  input: number
  output: number
  cache: number
  selectedDayKey: string | null
  onSelectDay: (day: string | null) => void
  showPeriodLabel?: boolean
  heightClass?: string
  barTestId?: (day: string) => string
  summaryTestId?: string
  rawDaysByKey?: Map<string, BotUsageDay>
  ariaLabel: string
}) {
  const peak = useMemo(
    () => days.reduce((max, day) => Math.max(max, day.total), 0),
    [days],
  )
  const selected = selectedDayKey ? days.find((day) => day.day === selectedDayKey) ?? null : null
  const rawSelected = selected ? rawDaysByKey?.get(selected.day) : undefined
  const firstDay = days[0]
  const lastDay = days.at(-1)

  if (days.length === 0) return null

  const headlineValue = selected
    ? (selected.unavailable ? "No data" : formatCompactTokens(selected.total))
    : (hasKnownData ? formatCompactTokens(total) : "—")

  const exactSuffix = selected && !selected.unavailable
    ? (() => {
        const compact = formatCompactTokens(selected.total)
        const exact = formatExactTokens(selected.total)
        return compact === exact ? null : `(${exact})`
      })()
    : null

  const todayComparison = !selected && todayTotal !== undefined
    ? formatTodayVsAvg(todayTotal, dailyAvg)
    : null

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div
        aria-live="polite"
        data-testid={summaryTestId}
        className="flex min-h-8 flex-wrap items-baseline justify-between gap-2"
      >
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
          <span className="text-2xl font-semibold leading-none tracking-tight tabular-nums text-foreground">
            {headlineValue}
          </span>
          {exactSuffix && (
            <span className="font-mono text-xs tabular-nums text-muted-foreground">
              {exactSuffix}
            </span>
          )}
          <span className="text-xs text-muted-foreground">
            {selected ? (
              <>
                {formatUsageDayLabel(selected.day)}
                {selected.period === "in_progress" ? " · Today" : ""}
              </>
            ) : (
              <>
                {showPeriodLabel && `Last ${windowDays} days`}
                {hasKnownData && (
                  <>
                    {showPeriodLabel ? " · Avg " : "Avg "}
                    <span className="font-mono tabular-nums text-foreground">
                      {formatCompactTokens(dailyAvg)}/d
                    </span>
                  </>
                )}
              </>
            )}
          </span>
        </div>

        {selected ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onSelectDay(null)}
            className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
          >
            All {windowDays}d
          </Button>
        ) : todayComparison ? (
          <span className="inline-flex items-baseline gap-1.5 text-xs text-muted-foreground">
            <span>Today</span>
            <span className="font-mono font-medium tabular-nums text-foreground">
              {todayComparison.value}
            </span>
            {todayComparison.delta && (
              <span className="font-mono tabular-nums text-muted-foreground">
                ({todayComparison.delta})
              </span>
            )}
          </span>
        ) : null}
      </div>

      <div className="flex min-w-0 flex-col gap-1.5">
        <TooltipProvider delay={120}>
          <div
            role="group"
            aria-label={ariaLabel}
            className={cn("flex w-full items-end gap-0.5 border-b border-border/70 pb-1.5", heightClass)}
          >
            {days.map((day, index) => {
              const isSelected = selected?.day === day.day
              const hasSelection = selected !== null
              const hPct = barHeightPercent(day.total, peak)
              const outputPct = day.total > 0 ? (day.output / day.total) * 100 : 0
              const inputPct = day.total > 0 ? (day.input / day.total) * 100 : 0
              const cachePct = day.total > 0 ? (day.cache / day.total) * 100 : 0
              const rawDay = rawDaysByKey?.get(day.day)
              const label = day.unavailable
                ? `${formatUsageDayLabel(day.day)}: No data`
                : `${formatUsageDayLabel(day.day)}: ${formatCompactTokens(day.total)} tokens`

              return (
                <Tooltip key={day.day}>
                  <TooltipTrigger
                    delay={80}
                    closeOnClick={false}
                    render={
                      <button
                        type="button"
                        aria-label={label}
                        aria-pressed={isSelected}
                        data-testid={barTestId?.(day.day)}
                        onClick={() => onSelectDay(isSelected ? null : day.day)}
                        className={cn(
                          "group relative flex h-full min-w-0 flex-1 flex-col justify-end rounded-t-xs px-px outline-none transition-opacity motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring",
                          hasSelection
                            ? isSelected
                              ? "opacity-100"
                              : "opacity-45 hover:opacity-85"
                            : "opacity-85 hover:opacity-100",
                        )}
                      />
                    }
                  >
                    {hPct > 0 ? (
                      <span
                        className="animate-token-bar-rise flex w-full flex-col justify-end overflow-hidden rounded-t-xs transition-all duration-200 ease-out motion-reduce:transition-none"
                        style={{ height: `${hPct}%`, animationDelay: `${Math.min(index * 4, 80)}ms` }}
                      >
                        {cachePct > 0 && (
                          <span
                            className={cn(
                              "w-full transition-colors motion-reduce:transition-none",
                              isSelected ? "bg-foreground/30" : "bg-foreground/20 group-hover:bg-foreground/28",
                            )}
                            style={{ height: `${cachePct}%` }}
                          />
                        )}
                        {inputPct > 0 && (
                          <span className="w-full bg-primary/55" style={{ height: `${inputPct}%` }} />
                        )}
                        {outputPct > 0 && (
                          <span className="w-full bg-primary" style={{ height: `${outputPct}%` }} />
                        )}
                      </span>
                    ) : (
                      <span className="h-0.5 w-full rounded-full bg-muted-foreground/25" />
                    )}
                    {isSelected && (
                      <span aria-hidden className="pointer-events-none absolute inset-x-0.5 -bottom-1.5 h-0.5 rounded-full bg-foreground" />
                    )}
                  </TooltipTrigger>
                  <TooltipContent side="top" sideOffset={6} className="max-w-72">
                    <DayTooltipBody day={day} rawDay={rawDay} />
                  </TooltipContent>
                </Tooltip>
              )
            })}
          </div>
        </TooltipProvider>

        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>{firstDay ? formatUsageDayLabel(firstDay.day) : ""}</span>
          <span>{lastDay ? (lastDay.period === "in_progress" ? "Today" : formatUsageDayLabel(lastDay.day)) : ""}</span>
        </div>
      </div>

      <TokenMixShareBar
        input={selected ? selected.input : input}
        output={selected ? selected.output : output}
        cache={selected ? selected.cache : cache}
        rawDay={rawSelected}
        unavailable={selected?.unavailable}
      />
    </div>
  )
}

function BotUsageDetailDialog({
  bot,
  machineLabel,
  windowDays,
  onClose,
}: {
  bot: BotSummary | null
  machineLabel: string | null
  windowDays: UsageWindowDays
  onClose: () => void
}) {
  const rollup = useMemo(() => rollupBotUsage(bot?.usage, windowDays), [bot?.usage, windowDays])
  const [selectedDayKey, setSelectedDayKey] = useAtom(useCreateAtom<string | null>(null))

  useEffect(() => {
    setSelectedDayKey(null)
  }, [bot?.id, windowDays, setSelectedDayKey])

  const rawDaysByKey = useMemo(
    () => new Map(rollup.days.map((day) => [day.day, day])),
    [rollup.days],
  )

  if (!bot) return null

  const dialogDescription = [
    machineLabel,
    `Last ${windowDays} days`,
  ].filter(Boolean).join(" · ")

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent data-testid={tid.botUsageDialog(bot.id)} className="gap-4">
        <DialogHeader>
          <DialogTitle className="text-balance">{bot.name} · Token usage</DialogTitle>
          <DialogDescription className="text-pretty">{dialogDescription}</DialogDescription>
        </DialogHeader>

        <InteractiveUsageChart
          days={rollup.aggregatedDays}
          windowDays={windowDays}
          total={rollup.total}
          dailyAvg={rollup.dailyAvg}
          todayTotal={rollup.todayTotal}
          hasKnownData={rollup.hasKnownData}
          input={rollup.input}
          output={rollup.output}
          cache={rollup.cache}
          selectedDayKey={selectedDayKey}
          onSelectDay={setSelectedDayKey}
          showPeriodLabel={false}
          heightClass="h-24"
          barTestId={(day) => tid.botUsageDialogDay(bot.id, day)}
          summaryTestId={tid.botUsageDialogSummary(bot.id)}
          rawDaysByKey={rawDaysByKey}
          ariaLabel={`Daily token usage for ${bot.name} over the last ${windowDays} days`}
        />
      </DialogContent>
    </Dialog>
  )
}

function MachineUsageDetailDialog({
  group,
  machineLabel,
  windowDays,
  onSelectBot,
  onClose,
}: {
  group: BotMachineGroup | null
  machineLabel: string
  windowDays: UsageWindowDays
  onSelectBot: (botId: string) => void
  onClose: () => void
}) {
  const rollup = useMemo(
    () => rollupCollectionUsage(group?.bots ?? [], windowDays),
    [group?.bots, windowDays],
  )
  const [selectedDayKey, setSelectedDayKey] = useAtom(useCreateAtom<string | null>(null))

  useEffect(() => {
    setSelectedDayKey(null)
  }, [group?.machineId, windowDays, setSelectedDayKey])

  if (!group) return null

  const peakBot = rollup.byBot.reduce((max, row) => Math.max(max, row.total), 0)

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent data-testid={tid.machineTokenUsageDetail(group.machineId)} className="gap-4">
        <DialogHeader>
          <DialogTitle className="text-balance">{machineLabel} · Token usage</DialogTitle>
          <DialogDescription className="text-pretty">
            Last {windowDays} days · {rollup.supportedBotCount} {rollup.supportedBotCount === 1 ? "bot" : "bots"}
          </DialogDescription>
        </DialogHeader>

        <InteractiveUsageChart
          days={rollup.days}
          windowDays={windowDays}
          total={rollup.total}
          dailyAvg={rollup.dailyAvg}
          todayTotal={rollup.todayTotal}
          hasKnownData={rollup.hasKnownData}
          input={rollup.input}
          output={rollup.output}
          cache={rollup.cache}
          selectedDayKey={selectedDayKey}
          onSelectDay={setSelectedDayKey}
          showPeriodLabel={false}
          heightClass="h-20"
          ariaLabel={`Daily token usage for ${machineLabel} over the last ${windowDays} days`}
        />

        {rollup.byBot.length > 0 && (
          <div className="flex flex-col gap-2 border-t border-border/70 pt-3">
            <span className="text-xs font-medium text-muted-foreground">
              Bots on this machine
            </span>
            <div className="-mx-2 flex flex-col">
              {rollup.byBot.map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectBot(item.id)}
                  className="group flex min-h-11 items-center justify-between gap-2 rounded-md px-2 py-2 text-left transition-colors motion-reduce:transition-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-10"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="w-8 shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                      {formatOrdinalRank(idx + 1)}
                    </span>
                    <AgentAvatar name={item.name} avatarUrl={item.image} seed={item.id} size={24} />
                    <span title={item.name} className="truncate text-sm font-medium text-foreground">{item.name}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    <RetroStepMeter value={item.total} peak={peakBot} rank={idx + 1} />
                    <span className="font-mono text-xs font-semibold tabular-nums text-foreground">
                      {formatCompactTokens(item.total)}
                    </span>
                    <ChevronRight className="size-3.5 text-muted-foreground" />
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

const SKELETON_BAR_HEIGHTS = [
  "h-12", "h-18", "h-10", "h-20", "h-14", "h-8",
  "h-18", "h-14", "h-10", "h-20", "h-16", "h-12",
  "h-8", "h-14", "h-18", "h-10", "h-12", "h-8",
]

export function BotTokenUsageSkeleton() {
  return (
    <div className="flex flex-col gap-4" aria-hidden>
      <Card data-shell="cassette" className="flex flex-col gap-3 p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="flex flex-col gap-1">
            <Skeleton className="h-5 w-24 rounded" />
            <Skeleton className="h-3.5 w-32 rounded" />
          </div>
          <Skeleton className="h-11 w-24 rounded-lg sm:h-8" />
        </div>

        <div className="flex items-baseline gap-2">
          <Skeleton className="h-7 w-20 rounded" />
          <Skeleton className="h-3.5 w-32 rounded" />
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex h-24 items-end gap-1 border-b border-border/70 pb-1.5">
            {SKELETON_BAR_HEIGHTS.map((heightClass, index) => (
              <Skeleton key={index} className={cn("min-w-0 flex-1 rounded-t-xs", heightClass)} />
            ))}
          </div>
          <div className="flex items-center justify-between">
            <Skeleton className="h-3 w-10 rounded" />
            <Skeleton className="h-3 w-10 rounded" />
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <Skeleton className="h-1.5 w-full rounded-full" />
          <div className="flex items-center gap-4">
            <Skeleton className="h-3.5 w-20 rounded" />
            <Skeleton className="h-3.5 w-24 rounded" />
            <Skeleton className="h-3.5 w-24 rounded" />
          </div>
        </div>
      </Card>

      <Card data-shell="cassette" className="flex flex-col gap-4 p-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-col gap-1">
            <Skeleton className="h-5 w-24 rounded" />
            <Skeleton className="h-3.5 w-48 rounded" />
          </div>
          <Skeleton className="h-11 w-44 rounded-lg sm:h-9" />
        </div>

        <div className="flex flex-col divide-y divide-dashed divide-border/70">
          {Array.from({ length: LEADERBOARD_PAGE_SIZE }, (_, index) => (
            <div key={index} className="grid min-h-12 grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-4 py-2 sm:grid-cols-[2.5rem_minmax(0,1fr)_auto_6.5rem]">
              <Skeleton className="h-5 w-10 rounded-full" />
              <div className="flex items-center gap-2">
                <Skeleton className="size-7 shrink-0 rounded-full" />
                <div className="flex flex-col gap-1">
                  <Skeleton className="h-4 w-24 rounded" />
                  <Skeleton className="h-3 w-20 rounded" />
                </div>
              </div>
              <Skeleton className="hidden h-2.5 w-24 rounded sm:block" />
              <Skeleton className="ml-auto h-4 w-14 rounded" />
            </div>
          ))}
        </div>
      </Card>
    </div>
  )
}

export function BotTokenUsagePanel({
  groups,
  machineName,
  windowDays,
  onWindowDaysChange,
}: {
  groups: BotMachineGroup[]
  machineName: (machineId: string) => string
  windowDays: UsageWindowDays
  onWindowDaysChange: (days: UsageWindowDays) => void
}) {
  const allBots = useMemo(() => groups.flatMap((group) => group.bots), [groups])
  const rollup = useMemo(() => rollupCollectionUsage(allBots, windowDays), [allBots, windowDays])
  const machines = useMemo(
    () => rollupMachinesUsage(groups, machineName, windowDays),
    [groups, machineName, windowDays],
  )
  const machineLabelByBotId = useMemo(() => {
    const map = new Map<string, string>()
    for (const group of groups) {
      const label = machineName(group.machineId)
      for (const bot of group.bots) map.set(bot.id, label)
    }
    return map
  }, [groups, machineName])
  const groupById = useMemo(
    () => new Map(groups.map((group) => [group.machineId, group])),
    [groups],
  )

  const [selectedDayKey, setSelectedDayKey] = useAtom(useCreateAtom<string | null>(null))
  const [boardTab, setBoardTab] = useAtom(useCreateAtom<"bot" | "machine">("bot"))
  const [page, setPage] = useAtom(useCreateAtom(1))
  const [selectedBotId, setSelectedBotId] = useAtom(useCreateAtom<string | null>(null))
  const [selectedMachineId, setSelectedMachineId] = useAtom(useCreateAtom<string | null>(null))

  useEffect(() => {
    if (selectedDayKey && !rollup.days.some((day) => day.day === selectedDayKey)) {
      setSelectedDayKey(null)
    }
  }, [rollup.days, selectedDayKey, setSelectedDayKey])

  const selectedBot = allBots.find((bot) => bot.id === selectedBotId) ?? null
  const selectedGroup = selectedMachineId ? groupById.get(selectedMachineId) ?? null : null

  if (rollup.supportedBotCount === 0) {
    return (
      <Card
        data-shell="cassette"
        data-testid={tid.botUsagePanel}
        className="flex flex-col items-center justify-center gap-2 p-8 text-center"
      >
        <BarChart3 className="size-5 text-muted-foreground" />
        <h2 className="text-balance text-base font-semibold text-foreground">No usage yet</h2>
        <p className="max-w-sm text-pretty text-xs text-muted-foreground">
          Usage shows up here once your bots start chatting.
        </p>
      </Card>
    )
  }

  const activeRowsCount = boardTab === "bot" ? rollup.byBot.length : machines.length
  const totalPages = Math.max(1, Math.ceil(activeRowsCount / LEADERBOARD_PAGE_SIZE))
  const safePage = Math.min(page, totalPages)
  const startIndex = (safePage - 1) * LEADERBOARD_PAGE_SIZE
  const visibleBots = rollup.byBot.slice(startIndex, startIndex + LEADERBOARD_PAGE_SIZE)
  const visibleMachines = machines.slice(startIndex, startIndex + LEADERBOARD_PAGE_SIZE)
  const peakBotTotal = rollup.byBot[0]?.total ?? 0
  const peakMachineTotal = machines[0]?.total ?? 0

  return (
    <div data-testid={tid.botUsagePanel} className="flex flex-col gap-4">
      <Card data-shell="cassette" data-testid={tid.botUsageOverview} className="flex flex-col gap-3 p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-0.5">
            <h2 className="text-balance text-base font-semibold leading-snug tracking-tight text-foreground">
              Total usage
            </h2>
            <span className="text-xs text-muted-foreground">
              {machines.length} {machines.length === 1 ? "machine" : "machines"} · {rollup.supportedBotCount} {rollup.supportedBotCount === 1 ? "bot" : "bots"}
            </span>
          </div>
          <Tabs
            value={String(windowDays)}
            onValueChange={(value) => {
              if (value === "7" || value === "30") onWindowDaysChange(Number(value) as UsageWindowDays)
            }}
          >
            <TabsList className="h-auto shrink-0 p-0.5">
              <TabsTrigger
                value="7"
                data-testid={tid.botUsageOverviewPeriod(7)}
                className="min-h-11 px-3 text-xs sm:min-h-7 sm:px-2.5"
              >
                7d
              </TabsTrigger>
              <TabsTrigger
                value="30"
                data-testid={tid.botUsageOverviewPeriod(30)}
                className="min-h-11 px-3 text-xs sm:min-h-7 sm:px-2.5"
              >
                30d
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        <InteractiveUsageChart
          days={rollup.days}
          windowDays={windowDays}
          total={rollup.total}
          dailyAvg={rollup.dailyAvg}
          hasKnownData={rollup.hasKnownData}
          input={rollup.input}
          output={rollup.output}
          cache={rollup.cache}
          selectedDayKey={selectedDayKey}
          onSelectDay={setSelectedDayKey}
          heightClass="h-24"
          barTestId={tid.botUsageOverviewDay}
          summaryTestId={tid.botUsageOverviewSummary}
          ariaLabel={`Total token usage over the last ${windowDays} days`}
        />
      </Card>

      <Card data-shell="cassette" className="flex flex-col gap-4 p-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-0.5">
            <h2 className="text-balance text-base font-semibold leading-snug tracking-tight text-foreground">
              Top usage
            </h2>
            <span className="text-xs text-muted-foreground">
              Last {windowDays} days · Select a row for daily details
            </span>
          </div>

          <Tabs
            value={boardTab}
            onValueChange={(value) => {
              if (value === "bot" || value === "machine") {
                setBoardTab(value)
                setPage(1)
              }
            }}
          >
            <TabsList className="h-auto shrink-0 p-0.5">
              <TabsTrigger value="bot" className="min-h-11 gap-2 px-3 text-xs sm:min-h-8">
                <BotIcon aria-hidden="true" className="size-3.5" />
                By bot
              </TabsTrigger>
              <TabsTrigger value="machine" className="min-h-11 gap-2 px-3 text-xs sm:min-h-8">
                <Monitor aria-hidden="true" className="size-3.5" />
                By machine
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        <div className="flex flex-col">
          <div className="grid grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-4 border-b border-dashed border-border pb-2 text-xs font-medium text-muted-foreground sm:grid-cols-[2.5rem_minmax(0,1fr)_auto_6.5rem]">
            <span>Rank</span>
            <span>{boardTab === "bot" ? "Bot" : "Machine"}</span>
            <span className="hidden text-right sm:block">Share</span>
            <span className="text-right">Tokens</span>
          </div>

          <div className="-mx-2 flex flex-col divide-y divide-dashed divide-border/70">
            {boardTab === "bot" ? (
              visibleBots.map((item, idx) => {
                const rank = startIndex + idx + 1
                const machineLabel = machineLabelByBotId.get(item.id)
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={tid.botUsageTrigger(item.id)}
                    onClick={() => setSelectedBotId(item.id)}
                    className="group grid min-h-12 grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-4 rounded-md px-2 py-2 text-left transition-colors motion-reduce:transition-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:grid-cols-[2.5rem_minmax(0,1fr)_auto_6.5rem]"
                  >
                    <RankBadge rank={rank} />

                    <span className="flex min-w-0 items-center gap-2">
                      <AgentAvatar name={item.name} avatarUrl={item.image} seed={item.id} size={28} />
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span title={item.name} className="truncate text-sm font-medium leading-tight text-foreground">
                          {item.name}
                        </span>
                        {machineLabel && (
                          <span className="truncate text-xs leading-tight text-muted-foreground">
                            {machineLabel}
                          </span>
                        )}
                      </span>
                    </span>

                    <RetroStepMeter value={item.total} peak={peakBotTotal} rank={rank} />

                    <span className="flex shrink-0 items-center justify-end gap-1 font-mono text-sm font-semibold tabular-nums text-foreground">
                      <span>{formatCompactTokens(item.total)}</span>
                      <ChevronRight className="size-3.5 text-muted-foreground transition-transform motion-reduce:transition-none group-hover:translate-x-0.5" />
                    </span>
                  </button>
                )
              })
            ) : (
              visibleMachines.map((item, idx) => {
                const rank = startIndex + idx + 1
                const group = groupById.get(item.machineId)
                const hasStatus = group?.machine?.status !== undefined
                const online = isPresenceOnline(group?.machine?.status)
                const statusLabel = hasStatus ? (online ? "Online" : "Offline") : null
                return (
                  <button
                    key={item.machineId}
                    type="button"
                    data-testid={tid.machineTokenUsage(item.machineId)}
                    onClick={() => setSelectedMachineId(item.machineId)}
                    className="group grid min-h-12 grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-4 rounded-md px-2 py-2 text-left transition-colors motion-reduce:transition-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:grid-cols-[2.5rem_minmax(0,1fr)_auto_6.5rem]"
                  >
                    <RankBadge rank={rank} />

                    <span className="flex min-w-0 items-center gap-2">
                      <span className="grid size-7 shrink-0 place-items-center rounded-md bg-secondary text-muted-foreground">
                        <Monitor className="size-3.5" />
                      </span>
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="flex min-w-0 items-center gap-2">
                          <span title={item.name} className="truncate text-sm font-medium leading-tight text-foreground">
                            {item.name}
                          </span>
                          <span
                            aria-hidden
                            className={cn(
                              "inline-block size-1.5 shrink-0 rounded-full",
                              !hasStatus
                                ? "bg-muted-foreground"
                                : online
                                  ? "bg-status-online"
                                  : "bg-status-offline",
                            )}
                          />
                        </span>
                        <span className="truncate text-xs leading-tight text-muted-foreground">
                          {[
                            statusLabel,
                            `${item.botCount} ${item.botCount === 1 ? "bot" : "bots"}`,
                          ].filter(Boolean).join(" · ")}
                        </span>
                      </span>
                    </span>

                    <RetroStepMeter value={item.total} peak={peakMachineTotal} rank={rank} />

                    <span className="flex shrink-0 items-center justify-end gap-1 font-mono text-sm font-semibold tabular-nums text-foreground">
                      <span>{formatCompactTokens(item.total)}</span>
                      <ChevronRight className="size-3.5 text-muted-foreground transition-transform motion-reduce:transition-none group-hover:translate-x-0.5" />
                    </span>
                  </button>
                )
              })
            )}
          </div>
        </div>

        {totalPages > 1 && (
          <div className="flex items-center justify-between gap-2 border-t border-dashed border-border pt-4">
            <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
              Page {safePage} / {totalPages}
              <span className="hidden sm:inline">
                {" "}· {activeRowsCount} {boardTab === "bot" ? "bots" : "machines"}
              </span>
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={safePage <= 1}
                onClick={() => setPage((current) => Math.max(1, current - 1))}
                className="min-h-11 gap-1 px-3 text-xs sm:min-h-8 sm:px-2.5"
              >
                <ChevronLeft className="size-3.5" />
                Prev
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={safePage >= totalPages}
                onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
                className="min-h-11 gap-1 px-3 text-xs sm:min-h-8 sm:px-2.5"
              >
                Next
                <ChevronRight className="size-3.5" />
              </Button>
            </div>
          </div>
        )}
      </Card>

      <BotUsageDetailDialog
        bot={selectedBot}
        machineLabel={selectedBot ? machineLabelByBotId.get(selectedBot.id) ?? null : null}
        windowDays={windowDays}
        onClose={() => setSelectedBotId(null)}
      />

      <MachineUsageDetailDialog
        group={selectedGroup}
        machineLabel={selectedGroup ? machineName(selectedGroup.machineId) : ""}
        windowDays={windowDays}
        onSelectBot={(botId) => {
          setSelectedMachineId(null)
          setSelectedBotId(botId)
        }}
        onClose={() => setSelectedMachineId(null)}
      />
    </div>
  )
}
