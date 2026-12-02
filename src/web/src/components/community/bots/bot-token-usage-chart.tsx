"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useMemo } from "react"
import { formatEstimatedUsd, isPresenceOnline } from "@alook/shared"
import { BarChart3, Bot as BotIcon, Brain, ChevronLeft, ChevronRight, Monitor, Terminal } from "@/components/icons/lucide"
import { AgentAvatar } from "@/components/avatar"
import { ProviderLogo } from "@/components/provider-logo"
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
import { captureRect, type MotionRect } from "@/lib/motion/continuity"
import { cn } from "@/lib/utils"
import type { BotMachineGroup } from "./bot-list-types"
import {
  computeCacheSharePct,
  formatActiveDuration,
  formatCompactTokens,
  formatEstimatedCostSummary,
  formatExactTokens,
  formatMetricValue,
  formatModelRateLine,
  formatUsageDayLabel,
  rollupBotUsage,
  rollupBreakdownsUsage,
  rollupCollectionUsage,
  rollupMachinesUsage,
  type AgentUsageRankItem,
  type AggregatedUsageDay,
  type EstimatedCostSummary,
  type ModelUsageRankItem,
  type UsageMetricMode,
  type UsageWindowDays,
} from "./bot-token-usage-model"

const LEADERBOARD_PAGE_SIZE = 5
const METER_BLOCKS = 10

function modelLogoProvider(model: string | null, backendId: string): string {
  if (model) {
    const normalized = model.toLowerCase()
    if (/(^|[/:_-])(claude|anthropic|opus|sonnet|haiku)/.test(normalized)) return "claude"
    if (/(^|[/:_-])(gpt|openai|o1|o3|o4|codex)/.test(normalized)) return "openai"
    if (/(^|[/:_-])gemini/.test(normalized)) return "gemini"
    if (/(^|[/:_-])grok/.test(normalized)) return "grok"
    if (/(^|[/:_-])(kimi|moonshot)/.test(normalized)) return "kimi"
  }
  return backendId
}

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
              "h-full min-w-1 transition-all duration-300 ease-continuity motion-reduce:transition-none first:rounded-l-full last:rounded-r-full",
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

function EstimatedCostPill({
  cost,
  selectedDay,
}: {
  cost?: EstimatedCostSummary
  selectedDay: AggregatedUsageDay | null
}) {
  const label = selectedDay
    ? (selectedDay.estimatedCostUsd !== null && selectedDay.estimatedCostUsd !== undefined
        ? `~${formatEstimatedUsd(selectedDay.estimatedCostUsd)}${selectedDay.estimatedCostPartial ? "+" : ""}`
        : null)
    : (cost ? formatEstimatedCostSummary(cost) : null)

  if (!label) return null

  const isPartial = selectedDay
    ? selectedDay.estimatedCostPartial === true
    : cost?.coverage === "partial"
  const hasApproxCache = !selectedDay && cost?.hasApproximateCache === true

  const tooltipNote = [
    "Estimated API-equivalent value from public list prices (not your subscription bill).",
    isPartial ? "Excludes unpriced models or earlier unattributed usage." : null,
    hasApproxCache ? "Entries without a cache read/write split use the cache-read rate." : null,
  ].filter(Boolean).join(" ")

  return (
    <TooltipProvider delay={120}>
      <Tooltip>
        <TooltipTrigger
          delay={80}
          render={
            <Badge variant="secondary" className="cursor-help gap-1 font-mono tabular-nums" />
          }
        >
          <span className="font-sans font-normal text-muted-foreground">Est. API</span>
          <span>{label}</span>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={6} className="max-w-72 text-xs">
          {tooltipNote}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

function DetailMetricTabs({
  value,
  onChange,
}: {
  value: UsageMetricMode
  onChange: (next: UsageMetricMode) => void
}) {
  return (
    <Tabs
      value={value}
      onValueChange={(next) => {
        if (next === "tokens" || next === "active_time") onChange(next)
      }}
    >
      <TabsList className="h-auto w-fit shrink-0 p-0.5">
        <TabsTrigger
          value="tokens"
          data-testid={tid.botUsageDetailMetric("tokens")}
          className="min-h-10 px-3 text-xs sm:min-h-7 sm:px-2.5"
        >
          Tokens
        </TabsTrigger>
        <TabsTrigger
          value="active_time"
          data-testid={tid.botUsageDetailMetric("active_time")}
          className="min-h-10 px-3 text-xs sm:min-h-7 sm:px-2.5"
        >
          Active time
        </TabsTrigger>
      </TabsList>
    </Tabs>
  )
}

function LeaderboardMetricCell({
  total,
  activeMs = 0,
  cost,
  unpricedLabel,
}: {
  total: number
  activeMs?: number
  cost: EstimatedCostSummary
  unpricedLabel?: string
}) {
  const costLabel = formatEstimatedCostSummary(cost)
    ?? unpricedLabel
    ?? (total === 0 && activeMs > 0 ? formatActiveDuration(activeMs) : null)
  return (
    <span className="flex shrink-0 items-center justify-end gap-1.5">
      <span className="flex flex-col items-end leading-tight">
        <span className="whitespace-nowrap font-mono text-sm font-semibold tabular-nums text-foreground">
          {formatCompactTokens(total)}
        </span>
        {costLabel && (
          <span className="whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground">
            {costLabel}
          </span>
        )}
      </span>
      <ChevronRight className="size-3.5 text-muted-foreground transition-transform motion-reduce:transition-none group-hover:translate-x-0.5" />
    </span>
  )
}

function DialogRowMetric({
  metricMode = "tokens",
  total,
  activeMs = 0,
  activeSharePct,
  cost,
  unpricedLabel,
}: {
  metricMode?: UsageMetricMode
  total: number
  activeMs?: number
  activeSharePct?: number
  cost: EstimatedCostSummary
  unpricedLabel?: string
}) {
  const primaryLabel = metricMode === "active_time"
    ? formatActiveDuration(activeMs)
    : formatCompactTokens(total)
  const secondaryLabel = metricMode === "active_time"
    ? (total > 0 ? `${formatCompactTokens(total)} tok` : (activeSharePct && activeSharePct > 0 ? `${activeSharePct}%` : null))
    : (formatEstimatedCostSummary(cost) ?? unpricedLabel ?? null)
  return (
    <span className="flex w-20 shrink-0 flex-col items-end leading-tight">
      <span className="whitespace-nowrap font-mono text-xs font-semibold tabular-nums text-foreground">
        {primaryLabel}
      </span>
      {secondaryLabel && (
        <span className="whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground">
          {secondaryLabel}
        </span>
      )}
    </span>
  )
}

function DayTooltipBody({
  day,
  rawDay,
  metricMode = "tokens",
}: {
  day: AggregatedUsageDay
  rawDay?: BotUsageDay
  metricMode?: UsageMetricMode
}) {
  const dayCachePct = computeCacheSharePct(day.total, day.cache)
  const dayCostLabel = day.estimatedCostUsd !== null && day.estimatedCostUsd !== undefined
    ? `~${formatEstimatedUsd(day.estimatedCostUsd)}${day.estimatedCostPartial ? "+" : ""}`
    : null
  const hasActive = !day.activeUnavailable && day.activeMs > 0

  if (metricMode === "active_time") {
    return (
      <div className="flex flex-col gap-1">
        <div className="flex items-baseline justify-between gap-4">
          <span className="font-medium">
            {formatUsageDayLabel(day.day)}
            {day.period === "in_progress" && <span className="ml-1 opacity-75">Today</span>}
          </span>
          <span className="font-mono font-medium tabular-nums">
            {day.activeUnavailable ? "No data" : formatActiveDuration(day.activeMs)}
          </span>
        </div>
        {day.activeUnavailable ? (
          <span className="opacity-75">No active time recorded</span>
        ) : !day.unavailable ? (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 opacity-85">
            <span>
              Tokens{" "}
              <span className="font-mono tabular-nums">{formatCompactTokens(day.total)}</span>
            </span>
            {dayCostLabel && (
              <span>
                Est. API{" "}
                <span className="font-mono tabular-nums">{dayCostLabel}</span>
              </span>
            )}
          </div>
        ) : (
          <span className="opacity-75">Active runtime only</span>
        )}
      </div>
    )
  }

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
      {day.unavailable && !rawDay && !hasActive ? (
        <span className="opacity-75">No usage recorded</span>
      ) : (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 opacity-85">
          {(!day.unavailable || rawDay) && (
            <>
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
            </>
          )}
          {hasActive && (
            <span>
              Active{" "}
              <span className="font-mono tabular-nums">{formatActiveDuration(day.activeMs)}</span>
            </span>
          )}
          {dayCostLabel && (
            <span>
              Est. API{" "}
              <span className="font-mono tabular-nums">{dayCostLabel}</span>
            </span>
          )}
        </div>
      )}
    </div>
  )
}

function ActiveTimeFooterBar({
  selected,
  busiestActiveDay,
  hasActiveTimeData,
  days,
}: {
  selected: AggregatedUsageDay | null
  busiestActiveDay?: AggregatedUsageDay | null
  hasActiveTimeData?: boolean
  days: AggregatedUsageDay[]
}) {
  const activeDayCount = days.filter((day) => !day.activeUnavailable && day.activeMs > 0).length

  if (selected) {
    if (selected.activeUnavailable) {
      return (
        <div className="flex min-h-8 items-center text-xs text-muted-foreground">
          No active runtime recorded on this day.
        </div>
      )
    }
    return (
      <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="size-2 shrink-0 rounded-xs bg-primary" />
          <span>Active work</span>
          <span className="font-mono font-medium tabular-nums text-foreground">
            {formatActiveDuration(selected.activeMs)}
          </span>
        </span>
        {!selected.unavailable && (
          <span>
            Tokens{" "}
            <span className="font-mono font-medium tabular-nums text-foreground">
              {formatCompactTokens(selected.total)}
            </span>
          </span>
        )}
      </div>
    )
  }

  if (!hasActiveTimeData) {
    return (
      <div className="flex min-h-8 items-center text-xs text-muted-foreground">
        Active runtime starts counting as your bots work on an updated daemon.
      </div>
    )
  }

  return (
    <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
      <span className="inline-flex items-center gap-1.5">
        <span aria-hidden className="size-2 shrink-0 rounded-xs bg-primary" />
        <span>Active days</span>
        <span className="font-mono font-medium tabular-nums text-foreground">
          {activeDayCount} / {days.length}
        </span>
      </span>
      {busiestActiveDay && busiestActiveDay.activeMs > 0 && (
        <span>
          Peak day{" "}
          <span className="font-mono font-medium tabular-nums text-foreground">
            {formatUsageDayLabel(busiestActiveDay.day)} ({formatActiveDuration(busiestActiveDay.activeMs)})
          </span>
        </span>
      )}
    </div>
  )
}

function InteractiveUsageChart({
  days,
  windowDays,
  metricMode = "tokens",
  activePillDisplay = "total",
  total,
  dailyAvg,
  todayTotal,
  hasKnownData,
  input,
  output,
  cache,
  totalActiveMs = 0,
  dailyAvgActiveMs = 0,
  todayActiveMs,
  hasActiveTimeData = false,
  busiestActiveDay,
  estimatedCost,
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
  metricMode?: UsageMetricMode
  activePillDisplay?: "total" | "daily_avg"
  total: number
  dailyAvg: number
  todayTotal?: number | null
  hasKnownData: boolean
  input: number
  output: number
  cache: number
  totalActiveMs?: number
  dailyAvgActiveMs?: number
  todayActiveMs?: number | null
  hasActiveTimeData?: boolean
  busiestActiveDay?: AggregatedUsageDay | null
  estimatedCost?: EstimatedCostSummary
  selectedDayKey: string | null
  onSelectDay: (day: string | null) => void
  showPeriodLabel?: boolean
  heightClass?: string
  barTestId?: (day: string) => string
  summaryTestId?: string
  rawDaysByKey?: Map<string, BotUsageDay>
  ariaLabel: string
}) {
  const isActiveMode = metricMode === "active_time"
  const peak = useMemo(
    () => days.reduce((max, day) => Math.max(max, isActiveMode ? day.activeMs : day.total), 0),
    [days, isActiveMode],
  )
  const resolvedBusiestActiveDay = useMemo(() => {
    if (busiestActiveDay !== undefined) return busiestActiveDay
    let best: AggregatedUsageDay | null = null
    for (const day of days) {
      if (day.activeMs > 0 && (!best || day.activeMs > best.activeMs)) best = day
    }
    return best
  }, [busiestActiveDay, days])
  const selected = selectedDayKey ? days.find((day) => day.day === selectedDayKey) ?? null : null
  const rawSelected = selected ? rawDaysByKey?.get(selected.day) : undefined
  const firstDay = days[0]
  const lastDay = days.at(-1)

  if (days.length === 0) return null

  const headlineValue = isActiveMode
    ? (selected
        ? (selected.activeUnavailable ? "No data" : formatActiveDuration(selected.activeMs))
        : (hasActiveTimeData ? formatActiveDuration(totalActiveMs) : "—"))
    : (selected
        ? (selected.unavailable ? "No data" : formatCompactTokens(selected.total))
        : (hasKnownData ? formatCompactTokens(total) : "—"))

  const exactSuffix = !isActiveMode && selected && !selected.unavailable
    ? (() => {
        const compact = formatCompactTokens(selected.total)
        const exact = formatExactTokens(selected.total)
        return compact === exact ? null : `(${exact})`
      })()
    : null

  const todayValue = !selected
    ? (isActiveMode
        ? (todayActiveMs !== undefined && todayActiveMs !== null ? formatActiveDuration(todayActiveMs) : null)
        : (todayTotal !== undefined && todayTotal !== null ? formatCompactTokens(todayTotal) : null))
    : null

  const dailyAvgCostLabel = !isActiveMode && !selected && estimatedCost && estimatedCost.coverage !== "none"
    ? `~${formatEstimatedUsd(estimatedCost.usd / Math.max(1, days.length))}${estimatedCost.coverage === "partial" ? "+" : ""}/d`
    : null

  const hasModeData = isActiveMode ? hasActiveTimeData : hasKnownData
  const dailyAvgLabel = isActiveMode
    ? `${formatActiveDuration(dailyAvgActiveMs)}/d`
    : `${formatCompactTokens(dailyAvg)}/d`
  const inlineActiveLabel = !isActiveMode
    ? (selected
        ? (!selected.activeUnavailable && selected.activeMs > 0 ? `${formatActiveDuration(selected.activeMs)} active` : null)
        : (hasActiveTimeData && totalActiveMs > 0
            ? (activePillDisplay === "daily_avg"
                ? `${formatActiveDuration(dailyAvgActiveMs)}/d active`
                : `${formatActiveDuration(totalActiveMs)} active`)
            : null))
    : null
  const inlineTokensLabel = isActiveMode
    ? (selected
        ? (!selected.unavailable && selected.total > 0 ? `${formatCompactTokens(selected.total)} tokens` : null)
        : (hasKnownData && total > 0 ? `${formatCompactTokens(total)} tokens` : null))
    : null

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div
        aria-live="polite"
        data-testid={summaryTestId}
        className="flex min-h-8 flex-wrap items-baseline justify-between gap-2"
      >
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <span className="text-2xl font-semibold leading-none tracking-tight tabular-nums text-foreground">
            {headlineValue}
          </span>
          {exactSuffix && (
            <span className="font-mono text-xs tabular-nums text-muted-foreground">
              {exactSuffix}
            </span>
          )}
          {!isActiveMode && <EstimatedCostPill cost={estimatedCost} selectedDay={selected} />}
          {!isActiveMode && inlineActiveLabel && (
            <TooltipProvider delay={120}>
              <Tooltip>
                <TooltipTrigger
                  delay={80}
                  render={
                    <Badge variant="secondary" className="cursor-help gap-1 font-mono tabular-nums" />
                  }
                >
                  <span className="font-sans font-normal text-muted-foreground">
                    {selected ? "Active" : activePillDisplay === "daily_avg" ? "Avg active" : "Active"}
                  </span>
                  <span>
                    {selected
                      ? formatActiveDuration(selected.activeMs)
                      : activePillDisplay === "daily_avg"
                        ? `${formatActiveDuration(dailyAvgActiveMs)}/d`
                        : formatActiveDuration(totalActiveMs)}
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top" sideOffset={6} className="max-w-72 text-xs">
                  {selected
                    ? "Cumulative time bots spent actively working on this day (excludes idle standby)."
                    : activePillDisplay === "daily_avg"
                      ? `Average daily active runtime over the last ${windowDays} days (${formatActiveDuration(totalActiveMs)} total). Excludes idle standby.`
                      : "Cumulative time spent actively working (excludes idle standby)."}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
          <span className="text-xs text-muted-foreground">
            {selected ? (
              <>
                {formatUsageDayLabel(selected.day)}
                {selected.period === "in_progress" ? " · Today" : ""}
                {inlineTokensLabel && (
                  <>
                    {" · "}
                    <span className="font-mono tabular-nums text-foreground">{inlineTokensLabel}</span>
                  </>
                )}
              </>
            ) : (
              <>
                {showPeriodLabel && `Last ${windowDays} days`}
                {hasModeData && (
                  <>
                    {showPeriodLabel ? " · Avg " : "Avg "}
                    <span className="font-mono tabular-nums text-foreground">
                      {dailyAvgLabel}
                    </span>
                    {dailyAvgCostLabel && (
                      <span className="font-mono tabular-nums text-muted-foreground">
                        {" "}({dailyAvgCostLabel})
                      </span>
                    )}
                  </>
                )}
                {inlineTokensLabel && (
                  <>
                    {showPeriodLabel || hasModeData ? " · " : ""}
                    <span className="font-mono tabular-nums text-foreground">{inlineTokensLabel}</span>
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
        ) : todayValue ? (
          <span className="inline-flex items-baseline gap-1.5 text-xs text-muted-foreground">
            <span>Today</span>
            <span className="font-mono font-medium tabular-nums text-foreground">
              {todayValue}
            </span>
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
              const metricValue = isActiveMode ? day.activeMs : day.total
              const hPct = barHeightPercent(metricValue, peak)
              const outputPct = !isActiveMode && day.total > 0 ? (day.output / day.total) * 100 : 0
              const inputPct = !isActiveMode && day.total > 0 ? (day.input / day.total) * 100 : 0
              const cachePct = !isActiveMode && day.total > 0 ? (day.cache / day.total) * 100 : 0
              const rawDay = rawDaysByKey?.get(day.day)
              const label = isActiveMode
                ? (day.activeUnavailable
                    ? `${formatUsageDayLabel(day.day)}: No active runtime`
                    : `${formatUsageDayLabel(day.day)}: ${formatActiveDuration(day.activeMs)} active`)
                : (day.unavailable
                    ? `${formatUsageDayLabel(day.day)}: No data`
                    : `${formatUsageDayLabel(day.day)}: ${formatCompactTokens(day.total)} tokens`)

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
                      isActiveMode ? (
                        <span
                          className={cn(
                            "animate-token-bar-rise w-full rounded-t-xs transition-all duration-300 ease-continuity motion-reduce:transition-none",
                            isSelected ? "bg-primary" : "bg-primary/80 group-hover:bg-primary",
                          )}
                          style={{ height: `${hPct}%`, animationDelay: `${Math.min(index * 4, 80)}ms` }}
                        />
                      ) : (
                        <span
                          className="animate-token-bar-rise flex w-full flex-col justify-end overflow-hidden rounded-t-xs transition-all duration-300 ease-continuity motion-reduce:transition-none"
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
                      )
                    ) : (
                      <span className="h-0.5 w-full rounded-full bg-muted-foreground/25" />
                    )}
                    {isSelected && (
                      <span aria-hidden className="pointer-events-none absolute inset-x-0.5 -bottom-1.5 h-0.5 rounded-full bg-foreground" />
                    )}
                  </TooltipTrigger>
                  <TooltipContent side="top" sideOffset={6} className="max-w-72">
                    <DayTooltipBody day={day} rawDay={rawDay} metricMode={metricMode} />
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

      {isActiveMode ? (
        <ActiveTimeFooterBar
          selected={selected}
          busiestActiveDay={resolvedBusiestActiveDay}
          hasActiveTimeData={hasActiveTimeData}
          days={days}
        />
      ) : (
        <TokenMixShareBar
          input={selected ? selected.input : input}
          output={selected ? selected.output : output}
          cache={selected ? selected.cache : cache}
          rawDay={rawSelected}
          unavailable={selected?.unavailable}
        />
      )}
    </div>
  )
}

function useScopedSelectedDay(scope: string) {
  const [selection, setSelection] = useAtom(
    useCreateAtom<{ scope: string; day: string } | null>(null),
  )
  const selectedDayKey = selection?.scope === scope ? selection.day : null
  const setSelectedDayKey = (day: string | null) => {
    setSelection(day === null ? null : { scope, day })
  }
  return [selectedDayKey, setSelectedDayKey] as const
}

function useScopedMetricMode(scope: string, defaultMode: UsageMetricMode) {
  const [selection, setSelection] = useAtom(
    useCreateAtom<{ scope: string; mode: UsageMetricMode } | null>(null),
  )
  const metricMode = selection?.scope === scope ? selection.mode : defaultMode
  const setMetricMode = (mode: UsageMetricMode) => {
    setSelection({ scope, mode })
  }
  return [metricMode, setMetricMode] as const
}

function BotUsageDetailDialog({
  bot,
  machineLabel,
  windowDays,
  originRect,
  onClose,
}: {
  bot: BotSummary | null
  machineLabel: string | null
  windowDays: UsageWindowDays
  originRect?: MotionRect | null
  onClose: () => void
}) {
  const rollup = useMemo(() => rollupBotUsage(bot?.usage, windowDays), [bot?.usage, windowDays])
  const defaultMode: UsageMetricMode = !rollup.hasKnownData && rollup.hasActiveTimeData ? "active_time" : "tokens"
  const [metricMode, setMetricMode] = useScopedMetricMode(`${bot?.id ?? ""}:${windowDays}`, defaultMode)
  const [selectedDayKey, setSelectedDayKey] = useScopedSelectedDay(`${bot?.id ?? ""}:${windowDays}:${metricMode}`)

  const rawDaysByKey = useMemo(
    () => new Map(rollup.days.map((day) => [day.day, day])),
    [rollup.days],
  )
  const sortedBreakdowns = useMemo(() => {
    if (metricMode !== "active_time") return rollup.breakdowns
    return [...rollup.breakdowns].sort(
      (a, b) => b.activeMs - a.activeMs || b.total - a.total || a.backendId.localeCompare(b.backendId) || (a.model ?? "").localeCompare(b.model ?? ""),
    )
  }, [metricMode, rollup.breakdowns])

  if (!bot) return null

  const dialogDescription = [
    machineLabel,
    `Last ${windowDays} days`,
  ].filter(Boolean).join(" · ")
  const isActiveMode = metricMode === "active_time"

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent originRect={originRect} data-testid={tid.botUsageDialog(bot.id)} className="flex min-w-0 flex-col gap-4 overflow-hidden">
        <DialogHeader className="min-w-0 shrink-0">
          <DialogTitle className="pr-6 text-balance">
            {bot.name} · {isActiveMode ? "Active time" : "Token usage"}
          </DialogTitle>
          <DialogDescription className="text-pretty">{dialogDescription}</DialogDescription>
        </DialogHeader>

        <DetailMetricTabs value={metricMode} onChange={setMetricMode} />

        <div className="scrollbar-none flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain">
          <InteractiveUsageChart
            days={rollup.aggregatedDays}
            windowDays={windowDays}
            metricMode={metricMode}
            total={rollup.total}
            dailyAvg={rollup.dailyAvg}
            todayTotal={rollup.todayTotal}
            hasKnownData={rollup.hasKnownData}
            input={rollup.input}
            output={rollup.output}
            cache={rollup.cache}
            totalActiveMs={rollup.totalActiveMs}
            dailyAvgActiveMs={rollup.dailyAvgActiveMs}
            todayActiveMs={rollup.todayActiveMs}
            hasActiveTimeData={rollup.hasActiveTimeData}
            busiestActiveDay={rollup.busiestActiveDay}
            estimatedCost={rollup.estimatedCost}
            selectedDayKey={selectedDayKey}
            onSelectDay={setSelectedDayKey}
            showPeriodLabel={false}
            heightClass="h-24"
            barTestId={(day) => tid.botUsageDialogDay(bot.id, day)}
            summaryTestId={tid.botUsageDialogSummary(bot.id)}
            rawDaysByKey={rawDaysByKey}
            ariaLabel={isActiveMode
              ? `Daily active time for ${bot.name} over the last ${windowDays} days`
              : `Daily token usage for ${bot.name} over the last ${windowDays} days`}
          />

          {sortedBreakdowns.length > 0 && (
            <div className="flex min-w-0 flex-col gap-2 border-t border-border/70 pt-3">
              <span className="text-xs font-medium text-muted-foreground">
                By agent and model
              </span>
              <div className="flex min-w-0 flex-col divide-y divide-dashed divide-border/70">
                {sortedBreakdowns.map((entry) => (
                  <div key={entry.key} className="flex min-w-0 items-center justify-between gap-2 py-1.5 text-xs">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="grid size-6 shrink-0 place-items-center rounded-md bg-secondary text-foreground">
                        <ProviderLogo provider={modelLogoProvider(entry.model, entry.backendId)} className="size-3.5" />
                      </span>
                      <span className="truncate font-medium text-foreground" title={entry.modelLabel}>
                        {entry.modelLabel}
                      </span>
                      <Badge variant="secondary" className="hidden shrink-0 font-normal sm:inline-flex">
                        {entry.backendLabel}
                      </Badge>
                    </div>
                    <DialogRowMetric
                      metricMode={metricMode}
                      total={entry.total}
                      activeMs={entry.activeMs}
                      activeSharePct={entry.activeSharePct}
                      cost={entry.estimatedCost}
                    />
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function AgentUsageDetailDialog({
  agent,
  windowDays,
  originRect,
  onSelectModel,
  onClose,
}: {
  agent: AgentUsageRankItem | null
  windowDays: UsageWindowDays
  originRect?: MotionRect | null
  onSelectModel: (modelKey: string, originRect?: MotionRect | null) => void
  onClose: () => void
}) {
  const defaultMode: UsageMetricMode = agent && !agent.hasKnownData && agent.hasActiveTimeData ? "active_time" : "tokens"
  const [metricMode, setMetricMode] = useScopedMetricMode(`${agent?.backendId ?? ""}:${windowDays}`, defaultMode)
  const [selectedDayKey, setSelectedDayKey] = useScopedSelectedDay(`${agent?.backendId ?? ""}:${windowDays}:${metricMode}`)
  const isActiveMode = metricMode === "active_time"
  const sortedModels = useMemo(() => {
    if (!agent) return []
    if (!isActiveMode) return agent.byModel
    return [...agent.byModel].sort((a, b) => b.activeMs - a.activeMs || b.total - a.total || a.label.localeCompare(b.label))
  }, [agent, isActiveMode])

  if (!agent) return null

  const peakModel = sortedModels.reduce((max, row) => Math.max(max, isActiveMode ? row.activeMs : row.total), 0)

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent originRect={originRect} data-testid={tid.botUsageAgentDetail(agent.backendId)} className="flex min-w-0 flex-col gap-4 overflow-hidden">
        <DialogHeader className="min-w-0 shrink-0">
          <DialogTitle className="flex items-center gap-2 pr-6 text-balance">
            <span className="grid size-6 shrink-0 place-items-center rounded-md bg-secondary text-foreground">
              <ProviderLogo provider={agent.backendId} className="size-3.5" />
            </span>
            <span className="truncate">{agent.label} · {isActiveMode ? "Active time" : "Token usage"}</span>
          </DialogTitle>
          <DialogDescription className="text-pretty">
            Last {windowDays} days · {agent.modelCount} {agent.modelCount === 1 ? "model" : "models"} · {agent.botCount} {agent.botCount === 1 ? "bot" : "bots"}
          </DialogDescription>
        </DialogHeader>

        <DetailMetricTabs value={metricMode} onChange={setMetricMode} />

        <div className="scrollbar-none flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain">
          <InteractiveUsageChart
            days={agent.days}
            windowDays={windowDays}
            metricMode={metricMode}
            total={agent.total}
            dailyAvg={agent.dailyAvg}
            todayTotal={agent.todayTotal}
            hasKnownData={agent.hasKnownData}
            input={agent.input}
            output={agent.output}
            cache={agent.cache}
            totalActiveMs={agent.activeMs}
            dailyAvgActiveMs={agent.dailyAvgActiveMs}
            todayActiveMs={agent.todayActiveMs}
            hasActiveTimeData={agent.hasActiveTimeData}
            estimatedCost={agent.estimatedCost}
            selectedDayKey={selectedDayKey}
            onSelectDay={setSelectedDayKey}
            showPeriodLabel={false}
            heightClass="h-20"
            ariaLabel={isActiveMode
              ? `Daily active time for ${agent.label} over the last ${windowDays} days`
              : `Daily token usage for ${agent.label} over the last ${windowDays} days`}
          />

          {sortedModels.length > 0 && (
            <div className="flex min-w-0 flex-col gap-2 border-t border-border/70 pt-3">
              <span className="text-xs font-medium text-muted-foreground">
                Models used
              </span>
              <div className="flex min-w-0 flex-col">
                {sortedModels.map((item, idx) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={(event) => onSelectModel(item.key, captureRect(event.currentTarget))}
                    className="group flex min-h-11 w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-2 text-left transition-colors motion-reduce:transition-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-10"
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="w-7 shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                        {formatOrdinalRank(idx + 1)}
                      </span>
                      <span className="grid size-6 shrink-0 place-items-center rounded-md bg-secondary text-foreground">
                        <ProviderLogo provider={modelLogoProvider(item.model, agent.backendId)} className="size-3.5" />
                      </span>
                      <span title={item.label} className="truncate text-sm font-medium text-foreground">
                        {item.label}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <RetroStepMeter value={isActiveMode ? item.activeMs : item.total} peak={peakModel} rank={idx + 1} />
                      <DialogRowMetric
                        metricMode={metricMode}
                        total={item.total}
                        activeMs={item.activeMs}
                        activeSharePct={item.activeSharePct}
                        cost={item.estimatedCost}
                      />
                      <ChevronRight className="size-3.5 text-muted-foreground" />
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function ModelUsageDetailDialog({
  modelItem,
  windowDays,
  originRect,
  onSelectBot,
  onClose,
}: {
  modelItem: ModelUsageRankItem | null
  windowDays: UsageWindowDays
  originRect?: MotionRect | null
  onSelectBot: (botId: string, originRect?: MotionRect | null) => void
  onClose: () => void
}) {
  const defaultMode: UsageMetricMode = modelItem && !modelItem.hasKnownData && modelItem.hasActiveTimeData ? "active_time" : "tokens"
  const [metricMode, setMetricMode] = useScopedMetricMode(`${modelItem?.key ?? ""}:${windowDays}`, defaultMode)
  const [selectedDayKey, setSelectedDayKey] = useScopedSelectedDay(`${modelItem?.key ?? ""}:${windowDays}:${metricMode}`)
  const isActiveMode = metricMode === "active_time"
  const sortedBots = useMemo(() => {
    if (!modelItem) return []
    if (!isActiveMode) return modelItem.byBot
    return [...modelItem.byBot].sort((a, b) => b.activeMs - a.activeMs || b.total - a.total || a.name.localeCompare(b.name))
  }, [isActiveMode, modelItem])

  if (!modelItem) return null

  const peakBot = sortedBots.reduce((max, row) => Math.max(max, isActiveMode ? row.activeMs : row.total), 0)

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent originRect={originRect} data-testid={tid.botUsageModelDetail(modelItem.key)} className="flex min-w-0 flex-col gap-4 overflow-hidden">
        <DialogHeader className="min-w-0 shrink-0">
          <DialogTitle className="flex items-center gap-2 pr-6 text-balance">
            <span className="grid size-6 shrink-0 place-items-center rounded-md bg-secondary text-foreground">
              <ProviderLogo provider={modelLogoProvider(modelItem.model, modelItem.backendId)} className="size-3.5" />
            </span>
            <span className="truncate">{modelItem.label}</span>
          </DialogTitle>
          <DialogDescription className="text-pretty">
            {isActiveMode ? "Active time" : "Token usage"} · {modelItem.backendLabel} · Last {windowDays} days · {modelItem.botCount} {modelItem.botCount === 1 ? "bot" : "bots"}
          </DialogDescription>
          {!isActiveMode && (
            <p className="font-mono text-xs text-muted-foreground">
              {modelItem.pricing
                ? `API list rate: ${formatModelRateLine(modelItem.pricing)}`
                : "No public API list rate mapped"}
            </p>
          )}
        </DialogHeader>

        <DetailMetricTabs value={metricMode} onChange={setMetricMode} />

        <div className="scrollbar-none flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain">
          <InteractiveUsageChart
            days={modelItem.days}
            windowDays={windowDays}
            metricMode={metricMode}
            total={modelItem.total}
            dailyAvg={modelItem.dailyAvg}
            todayTotal={modelItem.todayTotal}
            hasKnownData={modelItem.hasKnownData}
            input={modelItem.input}
            output={modelItem.output}
            cache={modelItem.cache}
            totalActiveMs={modelItem.activeMs}
            dailyAvgActiveMs={modelItem.dailyAvgActiveMs}
            todayActiveMs={modelItem.todayActiveMs}
            hasActiveTimeData={modelItem.hasActiveTimeData}
            estimatedCost={modelItem.estimatedCost}
            selectedDayKey={selectedDayKey}
            onSelectDay={setSelectedDayKey}
            showPeriodLabel={false}
            heightClass="h-20"
            ariaLabel={isActiveMode
              ? `Daily active time for ${modelItem.label} over the last ${windowDays} days`
              : `Daily token usage for ${modelItem.label} over the last ${windowDays} days`}
          />

          {sortedBots.length > 0 && (
            <div className="flex min-w-0 flex-col gap-2 border-t border-border/70 pt-3">
              <span className="text-xs font-medium text-muted-foreground">
                Bots using this model
              </span>
              <div className="flex min-w-0 flex-col">
                {sortedBots.map((item, idx) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={(event) => onSelectBot(item.id, captureRect(event.currentTarget))}
                    className="group flex min-h-11 w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-2 text-left transition-colors motion-reduce:transition-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-10"
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="w-7 shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                        {formatOrdinalRank(idx + 1)}
                      </span>
                      <AgentAvatar name={item.name} avatarUrl={item.image} seed={item.id} size={24} />
                      <span title={item.name} className="truncate text-sm font-medium text-foreground">
                        {item.name}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <RetroStepMeter value={isActiveMode ? item.activeMs : item.total} peak={peakBot} rank={idx + 1} />
                      <DialogRowMetric
                        metricMode={metricMode}
                        total={item.total}
                        activeMs={item.activeMs}
                        activeSharePct={item.activeSharePct}
                        cost={item.estimatedCost}
                      />
                      <ChevronRight className="size-3.5 text-muted-foreground" />
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function MachineUsageDetailDialog({
  group,
  machineLabel,
  windowDays,
  originRect,
  onSelectBot,
  onClose,
}: {
  group: BotMachineGroup | null
  machineLabel: string
  windowDays: UsageWindowDays
  originRect?: MotionRect | null
  onSelectBot: (botId: string, originRect?: MotionRect | null) => void
  onClose: () => void
}) {
  const rollup = useMemo(
    () => rollupCollectionUsage(group?.bots ?? [], windowDays),
    [group?.bots, windowDays],
  )
  const defaultMode: UsageMetricMode = !rollup.hasKnownData && rollup.hasActiveTimeData ? "active_time" : "tokens"
  const [metricMode, setMetricMode] = useScopedMetricMode(`${group?.machineId ?? ""}:${windowDays}`, defaultMode)
  const [selectedDayKey, setSelectedDayKey] = useScopedSelectedDay(`${group?.machineId ?? ""}:${windowDays}:${metricMode}`)
  const isActiveMode = metricMode === "active_time"
  const sortedBots = useMemo(() => {
    if (!isActiveMode) return rollup.byBot
    return [...rollup.byBot].sort((a, b) => b.activeMs - a.activeMs || b.total - a.total || a.name.localeCompare(b.name))
  }, [isActiveMode, rollup.byBot])

  if (!group) return null

  const peakBot = sortedBots.reduce((max, row) => Math.max(max, isActiveMode ? row.activeMs : row.total), 0)

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent originRect={originRect} data-testid={tid.machineTokenUsageDetail(group.machineId)} className="flex min-w-0 flex-col gap-4 overflow-hidden">
        <DialogHeader className="min-w-0 shrink-0">
          <DialogTitle className="pr-6 text-balance">
            {machineLabel} · {isActiveMode ? "Active time" : "Token usage"}
          </DialogTitle>
          <DialogDescription className="text-pretty">
            Last {windowDays} days · {rollup.supportedBotCount} {rollup.supportedBotCount === 1 ? "bot" : "bots"}
          </DialogDescription>
        </DialogHeader>

        <DetailMetricTabs value={metricMode} onChange={setMetricMode} />

        <div className="scrollbar-none flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain">
          <InteractiveUsageChart
            days={rollup.days}
            windowDays={windowDays}
            metricMode={metricMode}
            total={rollup.total}
            dailyAvg={rollup.dailyAvg}
            todayTotal={rollup.todayTotal}
            hasKnownData={rollup.hasKnownData}
            input={rollup.input}
            output={rollup.output}
            cache={rollup.cache}
            totalActiveMs={rollup.totalActiveMs}
            dailyAvgActiveMs={rollup.dailyAvgActiveMs}
            todayActiveMs={rollup.todayActiveMs}
            hasActiveTimeData={rollup.hasActiveTimeData}
            busiestActiveDay={rollup.busiestActiveDay}
            estimatedCost={rollup.estimatedCost}
            selectedDayKey={selectedDayKey}
            onSelectDay={setSelectedDayKey}
            showPeriodLabel={false}
            heightClass="h-20"
            ariaLabel={isActiveMode
              ? `Daily active time for ${machineLabel} over the last ${windowDays} days`
              : `Daily token usage for ${machineLabel} over the last ${windowDays} days`}
          />

          {sortedBots.length > 0 && (
            <div className="flex min-w-0 flex-col gap-2 border-t border-border/70 pt-3">
              <span className="text-xs font-medium text-muted-foreground">
                Bots on this machine
              </span>
              <div className="flex min-w-0 flex-col">
                {sortedBots.map((item, idx) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={(event) => onSelectBot(item.id, captureRect(event.currentTarget))}
                    className="group flex min-h-11 w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-2 text-left transition-colors motion-reduce:transition-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-10"
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="w-7 shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                        {formatOrdinalRank(idx + 1)}
                      </span>
                      <AgentAvatar name={item.name} avatarUrl={item.image} seed={item.id} size={24} />
                      <span title={item.name} className="truncate text-sm font-medium text-foreground">{item.name}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <RetroStepMeter value={isActiveMode ? item.activeMs : item.total} peak={peakBot} rank={idx + 1} />
                      <DialogRowMetric
                        metricMode={metricMode}
                        total={item.total}
                        activeMs={item.activeMs}
                        activeSharePct={item.activeSharePct}
                        cost={item.estimatedCost}
                      />
                      <ChevronRight className="size-3.5 text-muted-foreground" />
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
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
  const breakdowns = useMemo(
    () => rollupBreakdownsUsage(allBots, windowDays),
    [allBots, windowDays],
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
  const [boardTab, setBoardTab] = useAtom(useCreateAtom<"bot" | "machine" | "agent" | "model">("bot"))
  const [page, setPage] = useAtom(useCreateAtom(1))
  const [selectedBotId, setSelectedBotId] = useAtom(useCreateAtom<string | null>(null))
  const [selectedMachineId, setSelectedMachineId] = useAtom(useCreateAtom<string | null>(null))
  const [selectedAgentId, setSelectedAgentId] = useAtom(useCreateAtom<string | null>(null))
  const [selectedModelKey, setSelectedModelKey] = useAtom(useCreateAtom<string | null>(null))
  const [detailOriginRect, setDetailOriginRect] = useAtom(useCreateAtom<MotionRect | null>(null))

  const effectiveSelectedDayKey =
    selectedDayKey && rollup.days.some((day) => day.day === selectedDayKey)
      ? selectedDayKey
      : null

  const selectedBot = allBots.find((bot) => bot.id === selectedBotId) ?? null
  const selectedGroup = selectedMachineId ? groupById.get(selectedMachineId) ?? null : null
  const selectedAgent = selectedAgentId
    ? breakdowns.byAgent.find((entry) => entry.backendId === selectedAgentId) ?? null
    : null
  const selectedModel = selectedModelKey
    ? breakdowns.byModel.find((entry) => entry.key === selectedModelKey) ?? null
    : null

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

  const activeRowsCount = boardTab === "bot"
    ? rollup.byBot.length
    : boardTab === "machine"
      ? machines.length
      : boardTab === "agent"
        ? breakdowns.byAgent.length
        : breakdowns.byModel.length
  const totalPages = Math.max(1, Math.ceil(activeRowsCount / LEADERBOARD_PAGE_SIZE))
  const safePage = Math.min(page, totalPages)
  const startIndex = (safePage - 1) * LEADERBOARD_PAGE_SIZE
  const visibleBots = rollup.byBot.slice(startIndex, startIndex + LEADERBOARD_PAGE_SIZE)
  const visibleMachines = machines.slice(startIndex, startIndex + LEADERBOARD_PAGE_SIZE)
  const visibleAgents = breakdowns.byAgent.slice(startIndex, startIndex + LEADERBOARD_PAGE_SIZE)
  const visibleModels = breakdowns.byModel.slice(startIndex, startIndex + LEADERBOARD_PAGE_SIZE)
  const peakBotTotal = rollup.byBot[0]?.total ?? 0
  const peakMachineTotal = machines[0]?.total ?? 0
  const peakAgentTotal = breakdowns.byAgent[0]?.total ?? 0
  const peakModelTotal = breakdowns.byModel[0]?.total ?? 0
  const boardColumnLabel = boardTab === "bot"
    ? "Bot"
    : boardTab === "machine"
      ? "Machine"
      : boardTab === "agent"
        ? "Agent"
        : "Model"
  const boardCountUnit = boardTab === "bot"
    ? "bots"
    : boardTab === "machine"
      ? "machines"
      : boardTab === "agent"
        ? "agents"
        : "models"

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
          activePillDisplay="daily_avg"
          total={rollup.total}
          dailyAvg={rollup.dailyAvg}
          todayTotal={rollup.todayTotal}
          hasKnownData={rollup.hasKnownData}
          input={rollup.input}
          output={rollup.output}
          cache={rollup.cache}
          totalActiveMs={rollup.totalActiveMs}
          dailyAvgActiveMs={rollup.dailyAvgActiveMs}
          todayActiveMs={rollup.todayActiveMs}
          hasActiveTimeData={rollup.hasActiveTimeData}
          busiestActiveDay={rollup.busiestActiveDay}
          estimatedCost={rollup.estimatedCost}
          selectedDayKey={effectiveSelectedDayKey}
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
              if (value === "bot" || value === "machine" || value === "agent" || value === "model") {
                setBoardTab(value)
                setPage(1)
              }
            }}
            className="w-full sm:w-auto"
          >
            <TabsList className="grid h-auto w-full shrink-0 grid-cols-4 p-0.5 sm:inline-flex sm:w-auto">
              <TabsTrigger value="bot" className="min-h-10 gap-1.5 px-1.5 text-xs sm:min-h-8 sm:px-2.5">
                <BotIcon aria-hidden="true" className="hidden size-3.5 sm:inline-block" />
                By bot
              </TabsTrigger>
              <TabsTrigger value="machine" className="min-h-10 gap-1.5 px-1.5 text-xs sm:min-h-8 sm:px-2.5">
                <Monitor aria-hidden="true" className="hidden size-3.5 sm:inline-block" />
                By machine
              </TabsTrigger>
              <TabsTrigger value="agent" className="min-h-10 gap-1.5 px-1.5 text-xs sm:min-h-8 sm:px-2.5">
                <Terminal aria-hidden="true" className="hidden size-3.5 sm:inline-block" />
                By agent
              </TabsTrigger>
              <TabsTrigger value="model" className="min-h-10 gap-1.5 px-1.5 text-xs sm:min-h-8 sm:px-2.5">
                <Brain aria-hidden="true" className="hidden size-3.5 sm:inline-block" />
                By model
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        {(boardTab === "agent" || boardTab === "model") && activeRowsCount === 0 ? (
          <div className="flex flex-col items-center justify-center gap-1.5 py-6 text-center">
            <span className="grid size-8 place-items-center rounded-md bg-secondary text-muted-foreground">
              {boardTab === "agent" ? <Terminal className="size-4" /> : <Brain className="size-4" />}
            </span>
            <p className="text-sm font-medium text-foreground">
              {boardTab === "agent" ? "No agent breakdown recorded yet" : "No model breakdown recorded yet"}
            </p>
            <p className="max-w-sm text-pretty text-xs text-muted-foreground">
              New usage will be grouped by agent and model as your bots run on an updated daemon.
            </p>
          </div>
        ) : (
        <div className="flex flex-col">
          <div className="grid grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-4 border-b border-dashed border-border pb-2 text-xs font-medium text-muted-foreground sm:grid-cols-[2.5rem_minmax(0,1fr)_auto_6.5rem]">
            <span>Rank</span>
            <span>{boardColumnLabel}</span>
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
                    onClick={(event) => {
                      setDetailOriginRect(captureRect(event.currentTarget))
                      setSelectedBotId(item.id)
                    }}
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

                    <LeaderboardMetricCell
                      total={item.total}
                      activeMs={item.activeMs}
                      cost={item.estimatedCost}
                    />
                  </button>
                )
              })
            ) : boardTab === "machine" ? (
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
                    onClick={(event) => {
                      setDetailOriginRect(captureRect(event.currentTarget))
                      setSelectedMachineId(item.machineId)
                    }}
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

                    <LeaderboardMetricCell
                      total={item.total}
                      activeMs={item.activeMs}
                      cost={item.estimatedCost}
                    />
                  </button>
                )
              })
            ) : boardTab === "agent" ? (
              visibleAgents.map((item, idx) => {
                const rank = startIndex + idx + 1
                return (
                  <button
                    key={item.backendId}
                    type="button"
                    data-testid={tid.botUsageAgent(item.backendId)}
                    onClick={(event) => {
                      setDetailOriginRect(captureRect(event.currentTarget))
                      setSelectedAgentId(item.backendId)
                    }}
                    className="group grid min-h-12 grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-4 rounded-md px-2 py-2 text-left transition-colors motion-reduce:transition-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:grid-cols-[2.5rem_minmax(0,1fr)_auto_6.5rem]"
                  >
                    <RankBadge rank={rank} />

                    <span className="flex min-w-0 items-center gap-2">
                      <span className="grid size-7 shrink-0 place-items-center rounded-md bg-secondary text-foreground">
                        <ProviderLogo provider={item.backendId} className="size-4" />
                      </span>
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span title={item.label} className="truncate text-sm font-medium leading-tight text-foreground">
                          {item.label}
                        </span>
                        <span className="truncate text-xs leading-tight text-muted-foreground">
                          {item.modelCount} {item.modelCount === 1 ? "model" : "models"} · {item.botCount} {item.botCount === 1 ? "bot" : "bots"}
                        </span>
                      </span>
                    </span>

                    <RetroStepMeter value={item.total} peak={peakAgentTotal} rank={rank} />

                    <LeaderboardMetricCell
                      total={item.total}
                      activeMs={item.activeMs}
                      cost={item.estimatedCost}
                    />
                  </button>
                )
              })
            ) : (
              visibleModels.map((item, idx) => {
                const rank = startIndex + idx + 1
                return (
                  <button
                    key={item.key}
                    type="button"
                    data-testid={tid.botUsageModel(item.key)}
                    onClick={(event) => {
                      setDetailOriginRect(captureRect(event.currentTarget))
                      setSelectedModelKey(item.key)
                    }}
                    className="group grid min-h-12 grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-4 rounded-md px-2 py-2 text-left transition-colors motion-reduce:transition-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:grid-cols-[2.5rem_minmax(0,1fr)_auto_6.5rem]"
                  >
                    <RankBadge rank={rank} />

                    <span className="flex min-w-0 items-center gap-2">
                      <span className="grid size-7 shrink-0 place-items-center rounded-md bg-secondary text-foreground">
                        <ProviderLogo provider={modelLogoProvider(item.model, item.backendId)} className="size-4" />
                      </span>
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span title={item.label} className="truncate text-sm font-medium leading-tight text-foreground">
                          {item.label}
                        </span>
                        <span className="truncate text-xs leading-tight text-muted-foreground">
                          {item.backendLabel} · {item.botCount} {item.botCount === 1 ? "bot" : "bots"}
                        </span>
                      </span>
                    </span>

                    <RetroStepMeter value={item.total} peak={peakModelTotal} rank={rank} />

                    <LeaderboardMetricCell
                      total={item.total}
                      activeMs={item.activeMs}
                      cost={item.estimatedCost}
                      unpricedLabel={item.pricing ? undefined : "Unpriced"}
                    />
                  </button>
                )
              })
            )}
          </div>
          {(boardTab === "agent" || boardTab === "model") && breakdowns.unattributedTotal > 0 && (
            <p className="mt-2 border-t border-dashed border-border/70 pt-2 text-xs text-muted-foreground">
              {formatCompactTokens(breakdowns.unattributedTotal)} tokens from earlier days have no agent/model breakdown.
            </p>
          )}
        </div>
        )}

        {totalPages > 1 && (
          <div className="flex items-center justify-between gap-2 border-t border-dashed border-border pt-4">
            <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
              Page {safePage} / {totalPages}
              <span className="hidden sm:inline">
                {" "}· {activeRowsCount} {boardCountUnit}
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
        originRect={detailOriginRect}
        onClose={() => {
          setSelectedBotId(null)
          setDetailOriginRect(null)
        }}
      />

      <MachineUsageDetailDialog
        group={selectedGroup}
        machineLabel={selectedGroup ? machineName(selectedGroup.machineId) : ""}
        windowDays={windowDays}
        originRect={detailOriginRect}
        onSelectBot={(botId, rect) => {
          if (rect) setDetailOriginRect(rect)
          setSelectedMachineId(null)
          setSelectedBotId(botId)
        }}
        onClose={() => {
          setSelectedMachineId(null)
          setDetailOriginRect(null)
        }}
      />

      <AgentUsageDetailDialog
        agent={selectedAgent}
        windowDays={windowDays}
        originRect={detailOriginRect}
        onSelectModel={(modelKey, rect) => {
          if (rect) setDetailOriginRect(rect)
          setSelectedAgentId(null)
          setSelectedModelKey(modelKey)
        }}
        onClose={() => {
          setSelectedAgentId(null)
          setDetailOriginRect(null)
        }}
      />

      <ModelUsageDetailDialog
        modelItem={selectedModel}
        windowDays={windowDays}
        originRect={detailOriginRect}
        onSelectBot={(botId, rect) => {
          if (rect) setDetailOriginRect(rect)
          setSelectedModelKey(null)
          setSelectedBotId(botId)
        }}
        onClose={() => {
          setSelectedModelKey(null)
          setDetailOriginRect(null)
        }}
      />
    </div>
  )
}
