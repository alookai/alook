"use client"

import { useMemo } from "react"
import { formatEstimatedUsd } from "@alook/shared"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import type { BotUsageDay } from "@/hooks/community/use-bots"
import { cn } from "@/lib/utils"
import {
  computeCacheSharePct,
  countActiveTimeDataDays,
  countEstimatedCostDataDays,
  findBusiestActiveDay,
  formatActiveDuration,
  formatCompactTokens,
  formatEstimatedCostSummary,
  formatEstimatedDayCost,
  formatExactTokens,
  formatMetricValue,
  formatUsageDayLabel,
  type AggregatedUsageDay,
  type EstimatedCostSummary,
  type UsageMetricMode,
  type UsageWindowDays,
} from "./bot-token-usage-model"

export type UsageChartSeriesSummary = {
  days: AggregatedUsageDay[]
  total: number
  dailyAvg: number
  todayTotal?: number | null
  hasKnownData: boolean
  input: number
  output: number
  cache: number
  totalActiveMs?: number
  dailyAvgActiveMs?: number
  activeTimeDataDays?: number
  todayActiveMs?: number | null
  hasActiveTimeData?: boolean
  busiestActiveDay?: AggregatedUsageDay | null
  estimatedCost?: EstimatedCostSummary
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

function buildTokenMixSegments(input: number, output: number, cache: number, rawDay?: BotUsageDay) {
  return [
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
  ] as const
}

function MetricTooltipPill({
  label,
  value,
  tooltip,
}: {
  label: string
  value: string
  tooltip: string
}) {
  return (
    <TooltipProvider delay={120}>
      <Tooltip>
        <TooltipTrigger
          delay={80}
          render={
            <Badge variant="secondary" className="cursor-help gap-1 font-mono tabular-nums" />
          }
        >
          <span className="font-sans font-normal text-muted-foreground">{label}</span>
          <span>{value}</span>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={6} className="max-w-72 text-xs">
          {tooltip}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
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
  if (total <= 0 && !rawDay) return null

  const segments = buildTokenMixSegments(input, output, cache, rawDay)
  const activeSegments = segments.filter((segment) => segment.value > 0)
  const visibleLegend = rawDay ? segments : activeSegments
  const cacheShare = computeCacheSharePct(total, cache)

  return (
    <div className="flex min-h-8 flex-col justify-center gap-2">
      <div aria-hidden className="flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full bg-muted/60">
        {activeSegments.map((segment) => (
          <div
            key={segment.key}
            className={cn(
              "h-full min-w-1 transition-colors duration-200 ease-out motion-reduce:transition-none first:rounded-l-full last:rounded-r-full",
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
    ? formatEstimatedDayCost(selectedDay)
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

  return <MetricTooltipPill label="Est. API" value={label} tooltip={tooltipNote} />
}

function DayTooltipBody({
  day,
  rawDay,
  metricMode = "tokens",
  showActiveTime = false,
}: {
  day: AggregatedUsageDay
  rawDay?: BotUsageDay
  metricMode?: UsageMetricMode
  showActiveTime?: boolean
}) {
  const dayCachePct = computeCacheSharePct(day.total, day.cache)
  const dayCostLabel = formatEstimatedDayCost(day)
  const hasActive = showActiveTime && !day.activeUnavailable && day.activeMs > 0
  const header = (
    <div className="flex items-baseline justify-between gap-4">
      <span className="font-medium">
        {formatUsageDayLabel(day.day)}
        {day.period === "in_progress" && <span className="ml-1 opacity-75">Today</span>}
      </span>
      <span className="font-mono font-medium tabular-nums">
        {metricMode === "active_time"
          ? (day.activeUnavailable ? "No data" : formatActiveDuration(day.activeMs))
          : (day.unavailable ? "No data" : formatSummaryTotal(day.total))}
      </span>
    </div>
  )

  if (metricMode === "active_time") {
    return (
      <div className="flex flex-col gap-1">
        {header}
        {day.activeUnavailable ? (
          <span className="opacity-75">No agent time recorded</span>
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
          <span className="opacity-75">Agent time only</span>
        )}
      </div>
    )
  }

  const segments = buildTokenMixSegments(day.input, day.output, day.cache, rawDay)

  return (
    <div className="flex flex-col gap-1">
      {header}
      {day.unavailable && !rawDay && !hasActive ? (
        <span className="opacity-75">No usage recorded</span>
      ) : (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 opacity-85">
          {(!day.unavailable || rawDay) && segments.map((segment) => (
            <span key={segment.key}>
              {segment.label}{" "}
              <span className="font-mono tabular-nums">{segment.display}</span>
              {segment.key === "cache" && dayCachePct !== null && ` (${dayCachePct}%)`}
            </span>
          ))}
          {hasActive && (
            <span>
              Agent time{" "}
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
  const activeDayCount = countActiveTimeDataDays(days)

  if (selected) {
    if (selected.activeUnavailable) {
      return (
        <div className="flex min-h-8 items-center text-xs text-muted-foreground">
          No agent time recorded on this day.
        </div>
      )
    }
    return (
      <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="size-2 shrink-0 rounded-xs bg-primary" />
          <span>Agent time</span>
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
        Agent time starts counting as your bots and clones work.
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

export function InteractiveUsageChart({
  series,
  windowDays,
  metricMode = "tokens",
  showActiveTime = false,
  activePillDisplay = "total",
  selectedDayKey,
  onSelectDay,
  showPeriodLabel = true,
  heightClass = "h-24",
  barTestId,
  summaryTestId,
  rawDaysByKey,
  ariaLabel,
}: {
  series: UsageChartSeriesSummary
  windowDays: UsageWindowDays
  metricMode?: UsageMetricMode
  showActiveTime?: boolean
  activePillDisplay?: "total" | "daily_avg"
  selectedDayKey: string | null
  onSelectDay: (day: string | null) => void
  showPeriodLabel?: boolean
  heightClass?: string
  barTestId?: (day: string) => string
  summaryTestId?: string
  rawDaysByKey?: Map<string, BotUsageDay>
  ariaLabel: string
}) {
  const {
    days,
    total,
    dailyAvg,
    todayTotal,
    hasKnownData,
    input,
    output,
    cache,
    totalActiveMs = 0,
    dailyAvgActiveMs = 0,
    activeTimeDataDays = 0,
    todayActiveMs,
    hasActiveTimeData = false,
    busiestActiveDay,
    estimatedCost,
  } = series
  const isActiveMode = metricMode === "active_time"
  const peak = useMemo(
    () => days.reduce((max, day) => Math.max(max, isActiveMode ? day.activeMs : day.total), 0),
    [days, isActiveMode],
  )
  const resolvedBusiestActiveDay = useMemo(
    () => (busiestActiveDay !== undefined ? busiestActiveDay : findBusiestActiveDay(days)),
    [busiestActiveDay, days],
  )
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

  const costDataDays = countEstimatedCostDataDays(days)
  const dailyAvgCostLabel = !isActiveMode && !selected && estimatedCost && estimatedCost.coverage !== "none" && costDataDays > 0
    ? `~${formatEstimatedUsd(estimatedCost.usd / costDataDays)}${estimatedCost.coverage === "partial" ? "+" : ""}/d`
    : null

  const hasModeData = isActiveMode ? hasActiveTimeData : hasKnownData
  const dailyAvgLabel = isActiveMode
    ? `${formatActiveDuration(dailyAvgActiveMs)}/d`
    : `${formatCompactTokens(dailyAvg)}/d`
  const inlineActiveValue = showActiveTime && !isActiveMode
    ? (selected
        ? (!selected.activeUnavailable && selected.activeMs > 0 ? formatActiveDuration(selected.activeMs) : null)
        : (hasActiveTimeData && totalActiveMs > 0
            ? (activePillDisplay === "daily_avg"
                ? `${formatActiveDuration(dailyAvgActiveMs)}/d`
                : formatActiveDuration(totalActiveMs))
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
          {!isActiveMode && inlineActiveValue && (
            <MetricTooltipPill
              label="Agent time"
              value={inlineActiveValue}
              tooltip={selected
                ? "Cumulative agent time for this bot and its clones on this day (excludes idle standby)."
                : activePillDisplay === "daily_avg"
                  ? `Average daily agent time across ${Math.max(1, activeTimeDataDays)} ${activeTimeDataDays === 1 ? "day" : "days"} with data (${formatActiveDuration(totalActiveMs)} total, including clones). Excludes idle standby.`
                  : "Cumulative agent time spent actively working (excludes idle standby)."}
            />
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
            {days.map((day) => {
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
                    ? `${formatUsageDayLabel(day.day)}: No agent time`
                    : `${formatUsageDayLabel(day.day)}: ${formatActiveDuration(day.activeMs)} agent time`)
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
                          "stagger-token-bar group relative flex h-full min-w-0 flex-1 flex-col justify-end rounded-t-xs px-px outline-none transition-opacity motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring",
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
                            "animate-token-bar-rise w-full rounded-t-xs transition-colors duration-200 ease-out motion-reduce:transition-none",
                            isSelected ? "bg-primary" : "bg-primary/80 group-hover:bg-primary",
                          )}
                          style={{ height: `${hPct}%` }}
                        />
                      ) : (
                        <span
                          className="animate-token-bar-rise flex w-full flex-col justify-end overflow-hidden rounded-t-xs transition-colors duration-200 ease-out motion-reduce:transition-none"
                          style={{ height: `${hPct}%` }}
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
                    <DayTooltipBody day={day} rawDay={rawDay} metricMode={metricMode} showActiveTime={showActiveTime || isActiveMode} />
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
