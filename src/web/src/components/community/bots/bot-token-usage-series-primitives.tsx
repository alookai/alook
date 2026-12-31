"use client"

import * as m from "#paraglide/messages"
import { community_bots_quota_no_data } from "#paraglide/messages/community_bots_quota_no_data"
import { community_bots_quota_no_usage_day } from "#paraglide/messages/community_bots_quota_no_usage_day"
import { community_bots_token_usage_agent_time } from "#paraglide/messages/community_bots_token_usage_agent_time"
import {
  community_bots_token_usage_agent_time_only,
} from "#paraglide/messages/community_bots_token_usage_agent_time_only"
import { community_bots_token_usage_est_value } from "#paraglide/messages/community_bots_token_usage_est_value"
import { community_bots_token_usage_new_input } from "#paraglide/messages/community_bots_token_usage_new_input"
import {
  community_bots_token_usage_no_agent_time,
} from "#paraglide/messages/community_bots_token_usage_no_agent_time"
import { community_bots_token_usage_no_usage } from "#paraglide/messages/community_bots_token_usage_no_usage"
import { community_bots_token_usage_peak_day } from "#paraglide/messages/community_bots_token_usage_peak_day"
import { community_bots_token_usage_reused } from "#paraglide/messages/community_bots_token_usage_reused"
import { home_demo_today } from "#paraglide/messages/home_demo_today"
import { tools_cost_usage_col_tokens } from "#paraglide/messages/tools_cost_usage_col_tokens"
import { tools_session_turn_output_label } from "#paraglide/messages/tools_session_turn_output_label"
import { Badge } from "@/components/ui/badge"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import type { BotUsageDay } from "@/hooks/community/use-bots"
import { cn } from "@/lib/utils"
import {
  computeCacheSharePct,
  countActiveTimeDataDays,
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
} from "./bot-token-usage-model"

function formatSummaryTotal(total: number): string {
  const compact = formatCompactTokens(total)
  const exact = formatExactTokens(total)
  return compact === exact ? compact : `${compact} (${exact})`
}

function buildTokenMixSegments(input: number, output: number, cache: number, rawDay?: BotUsageDay) {
  return [
    {
      key: "output",
      label: tools_session_turn_output_label(),
      value: output,
      display: rawDay ? formatMetricValue(rawDay.metrics.output, "compact") : formatCompactTokens(output),
      isNull: rawDay ? rawDay.metrics.output === null : false,
      barClass: "bg-primary",
    },
    {
      key: "input",
      label: community_bots_token_usage_new_input(),
      value: input,
      display: rawDay ? formatMetricValue(rawDay.metrics.input, "compact") : formatCompactTokens(input),
      isNull: rawDay ? rawDay.metrics.input === null : false,
      barClass: "bg-primary/55",
    },
    {
      key: "cache",
      label: community_bots_token_usage_reused(),
      value: cache,
      display: rawDay ? formatMetricValue(rawDay.metrics.cache, "compact") : formatCompactTokens(cache),
      isNull: rawDay ? rawDay.metrics.cache === null : false,
      barClass: "bg-foreground/20",
    },
  ] as const
}

function TooltipMetricItem({ label, value }: { label: string; value: string }) {
  return (
    <span>
      {label}{" "}
      <span className="font-mono tabular-nums">{value}</span>
    </span>
  )
}

export function MetricTooltipPill({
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

export function TokenMixShareBar({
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
        <span className="text-xs text-muted-foreground">
          {community_bots_quota_no_usage_day()}
        </span>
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

export function EstimatedCostPill({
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
    m.community_bots_usage_est_cost_base(),
    isPartial ? m.community_bots_usage_est_cost_partial() : null,
    hasApproxCache ? m.community_bots_usage_est_cost_cache() : null,
  ].filter(Boolean).join(" ")

  return (
    <MetricTooltipPill
      label={community_bots_token_usage_est_value()}
      value={label}
      tooltip={tooltipNote}
    />
  )
}

export function DayTooltipBody({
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
        {day.period === "in_progress" && <span className="ml-1 opacity-75">{home_demo_today()}</span>}
      </span>
      <span className="font-mono font-medium tabular-nums">
        {metricMode === "active_time"
          ? (day.activeUnavailable ? community_bots_quota_no_data() : formatActiveDuration(day.activeMs))
          : (day.unavailable ? community_bots_quota_no_data() : formatSummaryTotal(day.total))}
      </span>
    </div>
  )

  if (metricMode === "active_time") {
    return (
      <div className="flex flex-col gap-1">
        {header}
        {day.activeUnavailable ? (
          <span className="opacity-75">{community_bots_token_usage_no_agent_time()}</span>
        ) : !day.unavailable ? (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 opacity-85">
            <TooltipMetricItem
              label={tools_cost_usage_col_tokens()}
              value={formatCompactTokens(day.total)}
            />
            {dayCostLabel && (
              <TooltipMetricItem
                label={community_bots_token_usage_est_value()}
                value={dayCostLabel}
              />
            )}
          </div>
        ) : (
          <span className="opacity-75">{community_bots_token_usage_agent_time_only()}</span>
        )}
      </div>
    )
  }

  const segments = buildTokenMixSegments(day.input, day.output, day.cache, rawDay)

  return (
    <div className="flex flex-col gap-1">
      {header}
      {day.unavailable && !rawDay && !hasActive ? (
        <span className="opacity-75">{community_bots_token_usage_no_usage()}</span>
      ) : (
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 opacity-85">
          {(!day.unavailable || rawDay) && segments.map((segment) => (
            <span key={segment.key}>
              {segment.label}{" "}
              <span className="font-mono tabular-nums">{segment.display}</span>
              {segment.key === "cache" && dayCachePct !== null && <span>{` (${dayCachePct}%)`}</span>}
            </span>
          ))}
          {hasActive && (
            <TooltipMetricItem
              label={community_bots_token_usage_agent_time()}
              value={formatActiveDuration(day.activeMs)}
            />
          )}
          {dayCostLabel && (
            <TooltipMetricItem
              label={community_bots_token_usage_est_value()}
              value={dayCostLabel}
            />
          )}
        </div>
      )}
    </div>
  )
}

export function ActiveTimeFooterBar({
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
  const emptyMessage = selected
    ? (selected.activeUnavailable ? m.community_bots_usage_no_agent_time_day() : null)
    : (!hasActiveTimeData ? m.community_bots_usage_active_time_empty_hint() : null)

  if (emptyMessage) {
    return (
      <div className="flex min-h-8 items-center text-xs text-muted-foreground">
        {emptyMessage}
      </div>
    )
  }

  const primaryLabel = selected
    ? community_bots_token_usage_agent_time()
    : m.community_bots_usage_active_days()
  const primaryValue = selected
    ? formatActiveDuration(selected.activeMs)
    : `${countActiveTimeDataDays(days)} / ${days.length}`
  const secondary = selected
    ? !selected.unavailable
      ? { label: tools_cost_usage_col_tokens(), value: formatCompactTokens(selected.total) }
      : null
    : (busiestActiveDay && busiestActiveDay.activeMs > 0
        ? {
            label: community_bots_token_usage_peak_day(),
            value: `${formatUsageDayLabel(busiestActiveDay.day)} (${formatActiveDuration(busiestActiveDay.activeMs)})`,
          }
        : null)

  return (
    <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
      <span className="inline-flex items-center gap-1.5">
        <span aria-hidden className="size-2 shrink-0 rounded-xs bg-primary" />
        <span>{primaryLabel}</span>
        <span className="font-mono font-medium tabular-nums text-foreground">
          {primaryValue}
        </span>
      </span>
      {secondary && (
        <span>
          {secondary.label}{" "}
          <span className="font-mono font-medium tabular-nums text-foreground">
            {secondary.value}
          </span>
        </span>
      )}
    </div>
  )
}
