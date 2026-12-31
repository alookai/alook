import * as m from "#paraglide/messages"
import { getLocale } from "#paraglide/runtime"
import {
  formatEstimatedUsd,
  type DailyUsageBreakdownEntry,
  type DailyUsageMetric,
  type ModelPricing,
} from "@alook/shared"
import type { BotSummary, BotTokenUsage, BotUsageDay } from "@/hooks/community/use-bots"

export type UsageWindowDays = 7 | 30
export type UsageMetricMode = "tokens" | "active_time"
export type EstimatedCostCoverage = "full" | "partial" | "none"

export type EstimatedCostSummary = {
  usd: number
  pricedTokens: number
  unpricedTokens: number
  coverage: EstimatedCostCoverage
  hasApproximateCache: boolean
}

export type UsageDayPresentation = {
  knownTotal: number
  unavailable: boolean
  input: number
  output: number
  cache: number
  activeMs: number
  activeMsKnown: boolean
}

export type AggregatedUsageDay = {
  day: string
  period: "closed" | "in_progress"
  total: number
  input: number
  output: number
  cache: number
  unavailable: boolean
  activeMs: number
  activeUnavailable: boolean
  estimatedCostUsd?: number | null
  estimatedCostPartial?: boolean
}

export type RankedUsageMetrics = {
  total: number
  sharePct: number
  activeMs: number
  activeSharePct: number
  estimatedCost: EstimatedCostSummary
}

export type BotUsageRankItem = RankedUsageMetrics & {
  id: string
  name: string
  image: string | null
  cacheSharePct: number | null
}

export type MachineUsageRankItem = RankedUsageMetrics & {
  machineId: string
  name: string
  botCount: number
  cacheSharePct: number | null
}

export type BotBreakdownRankItem = RankedUsageMetrics & {
  key: string
  backendId: string
  backendLabel: string
  model: string | null
  modelLabel: string
}

export type UsageWindowSummary = {
  total: number
  input: number
  output: number
  cache: number
  cacheSharePct: number | null
  todayTotal: number | null
  dailyAvg: number
  tokenDataDays: number
  hasKnownData: boolean
  todayActiveMs: number | null
  dailyAvgActiveMs: number
  activeTimeDataDays: number
  hasActiveTimeData: boolean
  estimatedCost: EstimatedCostSummary
}

export type TimelineBucketSummary = UsageWindowSummary & {
  sharePct: number
  activeMs: number
  activeSharePct: number
  days: AggregatedUsageDay[]
}

export type AgentUsageRankItem = TimelineBucketSummary & {
  backendId: string
  label: string
  botCount: number
  modelCount: number
  byModel: Array<RankedUsageMetrics & {
    key: string
    model: string | null
    label: string
  }>
}

export type ModelUsageRankItem = TimelineBucketSummary & {
  key: string
  backendId: string
  backendLabel: string
  model: string | null
  label: string
  botCount: number
  pricing: ModelPricing | null
  byBot: Array<RankedUsageMetrics & {
    id: string
    name: string
    image: string | null
  }>
}

export type BreakdownUsageRollup = {
  byAgent: AgentUsageRankItem[]
  byModel: ModelUsageRankItem[]
  attributedTotal: number
  unattributedTotal: number
  attributedActiveMs: number
  unattributedActiveMs: number
  hasBreakdowns: boolean
}

export type TokenUsageRollup = UsageWindowSummary & {
  windowDays: UsageWindowDays
  supportedBotCount: number
  busiestDay: AggregatedUsageDay | null
  totalActiveMs: number
  busiestActiveDay: AggregatedUsageDay | null
  days: AggregatedUsageDay[]
  byBot: BotUsageRankItem[]
}

export type RollupBotInput = Pick<BotSummary, "id" | "name" | "image" | "usage">

export function formatEstimatedCostSummary(summary: EstimatedCostSummary): string | null {
  if (summary.coverage === "none") return null
  const formatted = formatEstimatedUsd(summary.usd)
  return summary.coverage === "partial" ? `~${formatted}+` : `~${formatted}`
}

export function formatEstimatedDayCost(
  day: Pick<AggregatedUsageDay, "estimatedCostUsd" | "estimatedCostPartial">,
): string | null {
  if (day.estimatedCostUsd === null || day.estimatedCostUsd === undefined) return null
  return `~${formatEstimatedUsd(day.estimatedCostUsd)}${day.estimatedCostPartial ? "+" : ""}`
}

export function formatModelRateLine(pricing: ModelPricing): string {
  const fmt = (rate: number) => `$${Number(rate.toFixed(4))}`
  const parts = [
    m.community_bots_usage_rate_in({ rate: fmt(pricing.inputPerM) }),
    m.community_bots_usage_rate_out({ rate: fmt(pricing.outputPerM) }),
  ]
  if (pricing.cacheReadPerM > 0 || pricing.cacheWritePerM > 0) {
    parts.push(m.community_bots_usage_rate_reused({ rate: fmt(pricing.cacheReadPerM) }))
    if (pricing.cacheWritePerM > 0) {
      parts.push(m.community_bots_usage_rate_saved({ rate: fmt(pricing.cacheWritePerM) }))
    }
  }
  return m.community_bots_usage_rate_per_m({ parts: parts.join(" · ") })
}

const exactNumberFormatters = new Map<string, Intl.NumberFormat>()
const dayDateFormatters = new Map<string, Intl.DateTimeFormat>()

function getExactFormatter(): Intl.NumberFormat {
  const locale = getLocale()
  let formatter = exactNumberFormatters.get(locale)
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale)
    exactNumberFormatters.set(locale, formatter)
  }
  return formatter
}

function getDayFormatter(): Intl.DateTimeFormat {
  const locale = getLocale()
  let formatter = dayDateFormatters.get(locale)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    })
    dayDateFormatters.set(locale, formatter)
  }
  return formatter
}

export function formatExactTokens(value: number): string {
  return getExactFormatter().format(value)
}

export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0"
  const units = [
    { threshold: 1_000_000_000, suffix: "B" },
    { threshold: 1_000_000, suffix: "M" },
    { threshold: 1_000, suffix: "K" },
  ] as const
  for (const unit of units) {
    if (value >= unit.threshold) {
      const scaled = value / unit.threshold
      const formatted = scaled >= 100
        ? Math.round(scaled).toString()
        : (Math.round(scaled * 10) / 10).toFixed(1).replace(/\.0$/, "")
      return `${formatted}${unit.suffix}`
    }
  }
  return getExactFormatter().format(Math.round(value))
}

export function formatActiveDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0m"
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return `${Math.max(1, totalSeconds)}s`
  const totalMinutes = Math.round(totalSeconds / 60)
  if (totalMinutes < 60) return `${totalMinutes}m`
  const hours = Math.floor(totalMinutes / 60)
  const mins = totalMinutes % 60
  if (hours >= 100) return `${getExactFormatter().format(hours)}h`
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`
}

export function formatMetricValue(metric: DailyUsageMetric, mode: "compact" | "exact" = "exact"): string {
  if (metric === null) return m.community_bots_quota_no_data()
  return mode === "compact" ? formatCompactTokens(metric) : formatExactTokens(metric)
}

export function formatUsageDayLabel(day: string): string {
  const parsed = new Date(`${day}T00:00:00.000Z`)
  return Number.isNaN(parsed.getTime()) ? day : getDayFormatter().format(parsed)
}

export function formatBreakdownModelLabel(model: string | null): string {
  return model ?? m.community_bots_usage_default_model()
}

export function hasAnyActiveTime(usage: BotTokenUsage | undefined): boolean {
  if (!usage) return false
  return usage.days.some((day) => typeof day.metrics.activeMs === "number" && day.metrics.activeMs > 0)
}

export function botParticipatesInUsage(bot: RollupBotInput): boolean {
  return bot.usage?.capability === "supported" || hasAnyActiveTime(bot.usage)
}

export function metricsPresentation(
  metrics: Pick<DailyUsageBreakdownEntry["metrics"], "input" | "output" | "cache" | "activeMs">,
): UsageDayPresentation {
  const unavailable = metrics.input === null && metrics.output === null && metrics.cache === null
  const input = metrics.input ?? 0
  const output = metrics.output ?? 0
  const cache = metrics.cache ?? 0
  const activeMsKnown = typeof metrics.activeMs === "number" && Number.isFinite(metrics.activeMs) && metrics.activeMs >= 0
  return {
    knownTotal: unavailable ? 0 : input + output + cache,
    unavailable,
    input,
    output,
    cache,
    activeMs: activeMsKnown ? metrics.activeMs! : 0,
    activeMsKnown,
  }
}

export function usageDayPresentation(day: BotUsageDay): UsageDayPresentation {
  return metricsPresentation(day.metrics)
}

export function computeCacheSharePct(total: number, cache: number): number | null {
  if (total <= 0 || cache <= 0) return null
  return Math.min(100, Math.round((cache / total) * 100))
}

export function computeSharePct(value: number, total: number): number {
  return total > 0 ? Math.round((value / total) * 100) : 0
}

export function sliceWindow<T>(items: T[], windowDays: UsageWindowDays): T[] {
  return items.length <= windowDays ? items : items.slice(items.length - windowDays)
}

export function countActiveTimeDataDays(days: readonly AggregatedUsageDay[]): number {
  return days.filter((day) => !day.activeUnavailable && day.activeMs > 0).length
}

export function countEstimatedCostDataDays(days: readonly AggregatedUsageDay[]): number {
  return days.filter((day) => day.estimatedCostUsd !== null && day.estimatedCostUsd !== undefined && day.estimatedCostUsd > 0).length
}

export function findBusiestByMetric(
  days: readonly AggregatedUsageDay[],
  pick: (day: AggregatedUsageDay) => number,
): AggregatedUsageDay | null {
  let best: AggregatedUsageDay | null = null
  let bestVal = 0
  for (const day of days) {
    const val = pick(day)
    if (val > bestVal) {
      bestVal = val
      best = day
    }
  }
  return best
}

export function findBusiestActiveDay(days: readonly AggregatedUsageDay[]): AggregatedUsageDay | null {
  return findBusiestByMetric(days, (day) => day.activeMs)
}

export function sortBotUsageByActiveTime(bots: readonly BotUsageRankItem[]): BotUsageRankItem[] {
  return [...bots].sort(
    (a, b) => b.activeMs - a.activeMs || b.total - a.total || a.name.localeCompare(b.name),
  )
}

export function breakdownModelKey(backendId: string, model: string | null): string {
  return `${backendId}:${model ?? "__default__"}`
}

export function compareUsageDesc(
  a: { total: number; activeMs: number },
  b: { total: number; activeMs: number },
): number {
  return b.total - a.total || b.activeMs - a.activeMs
}

export function rankedMetrics(
  total: number,
  totalDenom: number,
  activeMs: number,
  activeDenom: number,
  estimatedCost: EstimatedCostSummary,
): RankedUsageMetrics {
  return {
    total,
    sharePct: computeSharePct(total, totalDenom),
    activeMs,
    activeSharePct: computeSharePct(activeMs, activeDenom),
    estimatedCost,
  }
}

export function getOrCreate<V>(map: Map<string, V>, key: string, create: () => V): V {
  let entry = map.get(key)
  if (!entry) {
    entry = create()
    map.set(key, entry)
  }
  return entry
}
