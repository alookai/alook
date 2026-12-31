"use client"

import * as m from "#paraglide/messages"
import {
  community_bots_token_usage_active_day_tooltip,
} from "#paraglide/messages/community_bots_token_usage_active_day_tooltip"
import {
  community_bots_token_usage_active_total_tooltip,
} from "#paraglide/messages/community_bots_token_usage_active_total_tooltip"
import { community_bots_token_usage_agent_time } from "#paraglide/messages/community_bots_token_usage_agent_time"
import { community_bots_token_usage_all_days } from "#paraglide/messages/community_bots_token_usage_all_days"
import { community_bots_token_usage_avg } from "#paraglide/messages/community_bots_token_usage_avg"
import {
  community_bots_token_usage_avg_active_day_tooltip,
} from "#paraglide/messages/community_bots_token_usage_avg_active_day_tooltip"
import {
  community_bots_token_usage_avg_active_days_tooltip,
} from "#paraglide/messages/community_bots_token_usage_avg_active_days_tooltip"
import { community_bots_token_usage_last_days } from "#paraglide/messages/community_bots_token_usage_last_days"
import { home_demo_today } from "#paraglide/messages/home_demo_today"
import { useMemo } from "react"
import { formatEstimatedUsd } from "@alook/shared"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import type { BotUsageDay } from "@/hooks/community/use-bots"
import { cn } from "@/lib/utils"
import {
  countEstimatedCostDataDays,
  findBusiestActiveDay,
  formatActiveDuration,
  formatCompactTokens,
  formatExactTokens,
  formatUsageDayLabel,
  type AggregatedUsageDay,
  type EstimatedCostSummary,
  type UsageMetricMode,
  type UsageWindowDays,
} from "./bot-token-usage-model"
import {
  ActiveTimeFooterBar,
  DayTooltipBody,
  EstimatedCostPill,
  MetricTooltipPill,
  TokenMixShareBar,
} from "./bot-token-usage-series-primitives"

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
        ? (selected.activeUnavailable
            ? m.community_bots_quota_no_data()
            : formatActiveDuration(selected.activeMs))
        : (hasActiveTimeData ? formatActiveDuration(totalActiveMs) : "—"))
    : (selected
        ? (selected.unavailable
            ? m.community_bots_quota_no_data()
            : formatCompactTokens(selected.total))
        : (hasKnownData ? formatCompactTokens(total) : "—"))

  const exactSelected = !isActiveMode && selected && !selected.unavailable ? formatExactTokens(selected.total) : null
  const exactSuffix = exactSelected && exactSelected !== formatCompactTokens(selected!.total) ? `(${exactSelected})` : null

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
        ? (!selected.unavailable && selected.total > 0
            ? m.community_bots_usage_tokens_count({ tokens: formatCompactTokens(selected.total) })
            : null)
        : (hasKnownData && total > 0
            ? m.community_bots_usage_tokens_count({ tokens: formatCompactTokens(total) })
            : null))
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
              label={community_bots_token_usage_agent_time()}
              value={inlineActiveValue}
              tooltip={selected
                ? community_bots_token_usage_active_day_tooltip()
                : activePillDisplay === "daily_avg"
                  ? activeTimeDataDays <= 1
                    ? community_bots_token_usage_avg_active_day_tooltip({
                        total: formatActiveDuration(totalActiveMs),
                      })
                    : community_bots_token_usage_avg_active_days_tooltip({
                        days: activeTimeDataDays,
                        total: formatActiveDuration(totalActiveMs),
                      })
                  : community_bots_token_usage_active_total_tooltip()}
            />
          )}
          <span className="text-xs text-muted-foreground">
            {selected ? (
              <>
                <span>
                  {selected.period === "in_progress"
                    ? `${formatUsageDayLabel(selected.day)} · ${home_demo_today()}`
                    : formatUsageDayLabel(selected.day)}
                </span>
                {inlineTokensLabel && (
                  <>
                    {" · "}
                    <span className="font-mono tabular-nums text-foreground">{inlineTokensLabel}</span>
                  </>
                )}
              </>
            ) : (
              <>
                {showPeriodLabel && (
                  <span>{community_bots_token_usage_last_days({ days: windowDays })}</span>
                )}
                {hasModeData && (
                  <>
                    <span>
                      {showPeriodLabel
                        ? ` · ${community_bots_token_usage_avg()} `
                        : `${community_bots_token_usage_avg()} `}
                    </span>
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
                    {(showPeriodLabel || hasModeData) && <span>{" · "}</span>}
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
            {community_bots_token_usage_all_days({ days: windowDays })}
          </Button>
        ) : todayValue ? (
          <span className="inline-flex items-baseline gap-1.5 text-xs text-muted-foreground">
            <span>{home_demo_today()}</span>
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
              const dayLabel = formatUsageDayLabel(day.day)
              const label = isActiveMode
                ? (day.activeUnavailable
                    ? m.community_bots_usage_bar_no_agent_time_aria({ day: dayLabel })
                    : m.community_bots_usage_bar_agent_time_aria({
                        day: dayLabel,
                        duration: formatActiveDuration(day.activeMs),
                      }))
                : (day.unavailable
                    ? m.community_bots_quota_day_no_data_aria({ day: dayLabel })
                    : m.community_bots_usage_bar_tokens_aria({
                        day: dayLabel,
                        tokens: formatCompactTokens(day.total),
                      }))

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
          <span>
            {lastDay
              ? (lastDay.period === "in_progress"
                  ? home_demo_today()
                  : formatUsageDayLabel(lastDay.day))
              : ""}
          </span>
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
