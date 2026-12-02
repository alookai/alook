import {
  estimateBreakdownCostUsd,
  formatEstimatedUsd,
  resolveModelPricing,
  type DailyUsageBreakdownEntry,
  type DailyUsageMetric,
  type ModelPricing,
} from "@alook/shared"
import type { BotSummary, BotTokenUsage, BotUsageDay } from "@/hooks/community/use-bots"
import { runtimeLabel } from "@/lib/community/runtime-label"

export type UsageWindowDays = 7 | 30
export type UsageMetricMode = "tokens" | "active_time"

type EstimatedCostCoverage = "full" | "partial" | "none"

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

type BotUsageRankItem = {
  id: string
  name: string
  image: string | null
  total: number
  cacheSharePct: number | null
  sharePct: number
  activeMs: number
  activeSharePct: number
  estimatedCost: EstimatedCostSummary
}

export type MachineUsageRankItem = {
  machineId: string
  name: string
  botCount: number
  total: number
  cacheSharePct: number | null
  sharePct: number
  activeMs: number
  activeSharePct: number
  estimatedCost: EstimatedCostSummary
}

export type BotBreakdownRankItem = {
  key: string
  backendId: string
  backendLabel: string
  model: string | null
  modelLabel: string
  total: number
  sharePct: number
  activeMs: number
  activeSharePct: number
  estimatedCost: EstimatedCostSummary
}

export type AgentUsageRankItem = {
  backendId: string
  label: string
  botCount: number
  modelCount: number
  total: number
  input: number
  output: number
  cache: number
  cacheSharePct: number | null
  todayTotal: number | null
  dailyAvg: number
  tokenDataDays: number
  hasKnownData: boolean
  sharePct: number
  activeMs: number
  todayActiveMs: number | null
  dailyAvgActiveMs: number
  activeTimeDataDays: number
  hasActiveTimeData: boolean
  activeSharePct: number
  estimatedCost: EstimatedCostSummary
  days: AggregatedUsageDay[]
  byModel: Array<{
    key: string
    model: string | null
    label: string
    total: number
    sharePct: number
    activeMs: number
    activeSharePct: number
    estimatedCost: EstimatedCostSummary
  }>
}

export type ModelUsageRankItem = {
  key: string
  backendId: string
  backendLabel: string
  model: string | null
  label: string
  botCount: number
  total: number
  input: number
  output: number
  cache: number
  cacheSharePct: number | null
  todayTotal: number | null
  dailyAvg: number
  tokenDataDays: number
  hasKnownData: boolean
  sharePct: number
  activeMs: number
  todayActiveMs: number | null
  dailyAvgActiveMs: number
  activeTimeDataDays: number
  hasActiveTimeData: boolean
  activeSharePct: number
  pricing: ModelPricing | null
  estimatedCost: EstimatedCostSummary
  days: AggregatedUsageDay[]
  byBot: Array<{
    id: string
    name: string
    image: string | null
    total: number
    sharePct: number
    activeMs: number
    activeSharePct: number
    estimatedCost: EstimatedCostSummary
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

export type TokenUsageRollup = {
  windowDays: UsageWindowDays
  supportedBotCount: number
  total: number
  input: number
  output: number
  cache: number
  cacheSharePct: number | null
  todayTotal: number | null
  dailyAvg: number
  tokenDataDays: number
  busiestDay: AggregatedUsageDay | null
  hasKnownData: boolean
  totalActiveMs: number
  todayActiveMs: number | null
  dailyAvgActiveMs: number
  activeTimeDataDays: number
  busiestActiveDay: AggregatedUsageDay | null
  hasActiveTimeData: boolean
  estimatedCost: EstimatedCostSummary
  days: AggregatedUsageDay[]
  byBot: BotUsageRankItem[]
}

type CostAccumulator = {
  usd: number
  pricedTokens: number
  unpricedTokens: number
  hasApproximateCache: boolean
}

function createCostAccumulator(): CostAccumulator {
  return { usd: 0, pricedTokens: 0, unpricedTokens: 0, hasApproximateCache: false }
}

function addCostSample(
  acc: CostAccumulator,
  tokens: number,
  estimate: ReturnType<typeof estimateBreakdownCostUsd>,
): void {
  if (tokens <= 0) return
  if (estimate) {
    acc.usd += estimate.usd
    acc.pricedTokens += tokens
    if (!estimate.cacheSplitKnown) acc.hasApproximateCache = true
  } else {
    acc.unpricedTokens += tokens
  }
}

function addUnpricedTokens(acc: CostAccumulator, tokens: number): void {
  if (tokens > 0) acc.unpricedTokens += tokens
}

function mergeCostSummary(acc: CostAccumulator, summary: EstimatedCostSummary): void {
  acc.usd += summary.usd
  acc.pricedTokens += summary.pricedTokens
  acc.unpricedTokens += summary.unpricedTokens
  if (summary.hasApproximateCache) acc.hasApproximateCache = true
}

function finalizeCostSummary(acc: CostAccumulator): EstimatedCostSummary {
  const coverage: EstimatedCostCoverage = acc.pricedTokens <= 0
    ? "none"
    : acc.unpricedTokens > 0
      ? "partial"
      : "full"
  return {
    usd: acc.usd,
    pricedTokens: acc.pricedTokens,
    unpricedTokens: acc.unpricedTokens,
    coverage,
    hasApproximateCache: acc.hasApproximateCache,
  }
}

const EMPTY_COST_SUMMARY: EstimatedCostSummary = {
  usd: 0,
  pricedTokens: 0,
  unpricedTokens: 0,
  coverage: "none",
  hasApproximateCache: false,
}

export function formatEstimatedCostSummary(summary: EstimatedCostSummary): string | null {
  if (summary.coverage === "none") return null
  const formatted = formatEstimatedUsd(summary.usd)
  return summary.coverage === "partial" ? `~${formatted}+` : `~${formatted}`
}

export function formatModelRateLine(pricing: ModelPricing): string {
  const fmt = (rate: number) => `$${Number(rate.toFixed(4))}`
  const parts = [`${fmt(pricing.inputPerM)} in`, `${fmt(pricing.outputPerM)} out`]
  if (pricing.cacheReadPerM > 0 || pricing.cacheWritePerM > 0) {
    parts.push(`${fmt(pricing.cacheReadPerM)} read`)
    if (pricing.cacheWritePerM > 0) parts.push(`${fmt(pricing.cacheWritePerM)} write`)
  }
  return `${parts.join(" · ")} / 1M`
}

const EXACT_FMT = new Intl.NumberFormat(undefined)
const DAY_FMT = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
})

export function formatExactTokens(value: number): string {
  return EXACT_FMT.format(value)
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
  return EXACT_FMT.format(Math.round(value))
}

export function formatActiveDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0m"
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return `${Math.max(1, totalSeconds)}s`
  const totalMinutes = Math.round(totalSeconds / 60)
  if (totalMinutes < 60) return `${totalMinutes}m`
  const hours = Math.floor(totalMinutes / 60)
  const mins = totalMinutes % 60
  if (hours >= 100) return `${EXACT_FMT.format(hours)}h`
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`
}

export function formatMetricValue(metric: DailyUsageMetric, mode: "compact" | "exact" = "exact"): string {
  if (metric === null) return "No data"
  return mode === "compact" ? formatCompactTokens(metric) : formatExactTokens(metric)
}

export function formatUsageDayLabel(day: string): string {
  const parsed = new Date(`${day}T00:00:00.000Z`)
  return Number.isNaN(parsed.getTime()) ? day : DAY_FMT.format(parsed)
}

function readActiveMs(metric: DailyUsageMetric | undefined): { activeMs: number; activeMsKnown: boolean } {
  if (typeof metric === "number" && Number.isFinite(metric) && metric >= 0) {
    return { activeMs: metric, activeMsKnown: true }
  }
  return { activeMs: 0, activeMsKnown: false }
}

function hasAnyActiveTime(usage: BotTokenUsage | undefined): boolean {
  if (!usage) return false
  return usage.days.some((day) => typeof day.metrics.activeMs === "number" && day.metrics.activeMs > 0)
}

export function usageDayPresentation(day: BotUsageDay): UsageDayPresentation {
  const inputKnown = day.metrics.input !== null
  const outputKnown = day.metrics.output !== null
  const cacheKnown = day.metrics.cache !== null
  const input = day.metrics.input ?? 0
  const output = day.metrics.output ?? 0
  const cache = day.metrics.cache ?? 0
  const unavailable = !inputKnown && !outputKnown && !cacheKnown
  const { activeMs, activeMsKnown } = readActiveMs(day.metrics.activeMs)
  return {
    knownTotal: unavailable ? 0 : input + output + cache,
    unavailable,
    input,
    output,
    cache,
    activeMs,
    activeMsKnown,
  }
}

export function computeCacheSharePct(total: number, cache: number): number | null {
  if (total <= 0 || cache <= 0) return null
  return Math.min(100, Math.round((cache / total) * 100))
}

function sliceUsageDays(days: BotUsageDay[], windowDays: UsageWindowDays): BotUsageDay[] {
  if (days.length <= windowDays) return days
  return days.slice(days.length - windowDays)
}

function countTokenDataDays(days: readonly AggregatedUsageDay[]): number {
  let count = 0
  for (const day of days) {
    if (!day.unavailable && day.total > 0) count += 1
  }
  return count
}

function countActiveTimeDataDays(days: readonly AggregatedUsageDay[]): number {
  let count = 0
  for (const day of days) {
    if (!day.activeUnavailable && day.activeMs > 0) count += 1
  }
  return count
}

export function countEstimatedCostDataDays(days: readonly AggregatedUsageDay[]): number {
  let count = 0
  for (const day of days) {
    if (day.estimatedCostUsd !== null && day.estimatedCostUsd !== undefined && day.estimatedCostUsd > 0) {
      count += 1
    }
  }
  return count
}

export function breakdownModelKey(backendId: string, model: string | null): string {
  return `${backendId}:${model ?? "__default__"}`
}

function formatBreakdownModelLabel(model: string | null): string {
  return model ?? "Default model"
}

function breakdownMetricsPresentation(metrics: DailyUsageBreakdownEntry["metrics"]): UsageDayPresentation {
  const inputKnown = metrics.input !== null
  const outputKnown = metrics.output !== null
  const cacheKnown = metrics.cache !== null
  const input = metrics.input ?? 0
  const output = metrics.output ?? 0
  const cache = metrics.cache ?? 0
  const unavailable = !inputKnown && !outputKnown && !cacheKnown
  const { activeMs, activeMsKnown } = readActiveMs(metrics.activeMs)
  return {
    knownTotal: unavailable ? 0 : input + output + cache,
    unavailable,
    input,
    output,
    cache,
    activeMs,
    activeMsKnown,
  }
}

export function rollupBotUsage(
  usage: BotTokenUsage | undefined,
  windowDays: UsageWindowDays = 30,
): {
  windowDays: UsageWindowDays
  days: BotUsageDay[]
  aggregatedDays: AggregatedUsageDay[]
  total: number
  input: number
  output: number
  cache: number
  cacheSharePct: number | null
  todayTotal: number | null
  dailyAvg: number
  tokenDataDays: number
  busiestDay: AggregatedUsageDay | null
  hasKnownData: boolean
  peakDayTotal: number
  totalActiveMs: number
  todayActiveMs: number | null
  dailyAvgActiveMs: number
  activeTimeDataDays: number
  busiestActiveDay: AggregatedUsageDay | null
  hasActiveTimeData: boolean
  peakDayActiveMs: number
  estimatedCost: EstimatedCostSummary
  breakdowns: BotBreakdownRankItem[]
} {
  if (!usage || (usage.capability !== "supported" && !hasAnyActiveTime(usage))) {
    return {
      windowDays,
      days: [],
      aggregatedDays: [],
      total: 0,
      input: 0,
      output: 0,
      cache: 0,
      cacheSharePct: null,
      todayTotal: null,
      dailyAvg: 0,
      tokenDataDays: 0,
      busiestDay: null,
      hasKnownData: false,
      peakDayTotal: 0,
      totalActiveMs: 0,
      todayActiveMs: null,
      dailyAvgActiveMs: 0,
      activeTimeDataDays: 0,
      busiestActiveDay: null,
      hasActiveTimeData: false,
      peakDayActiveMs: 0,
      estimatedCost: EMPTY_COST_SUMMARY,
      breakdowns: [],
    }
  }

  const days = sliceUsageDays(usage.days, windowDays)
  let total = 0
  let input = 0
  let output = 0
  let cache = 0
  let hasKnownData = false
  let peakDayTotal = 0
  let busiestDay: AggregatedUsageDay | null = null
  let totalActiveMs = 0
  let hasActiveTimeData = false
  let peakDayActiveMs = 0
  let busiestActiveDay: AggregatedUsageDay | null = null
  const botCost = createCostAccumulator()
  const breakdownTotals = new Map<string, {
    backendId: string
    model: string | null
    total: number
    activeMs: number
    cost: CostAccumulator
  }>()

  const aggregatedDays: AggregatedUsageDay[] = days.map((day) => {
    const p = usageDayPresentation(day)
    if (!p.unavailable) {
      hasKnownData = true
      total += p.knownTotal
      input += p.input
      output += p.output
      cache += p.cache
    }
    if (p.activeMsKnown) {
      hasActiveTimeData = true
      totalActiveMs += p.activeMs
    }

    const dayCost = createCostAccumulator()
    let dayAttributed = 0
    for (const entry of day.breakdowns ?? []) {
      const bp = breakdownMetricsPresentation(entry.metrics)
      if (bp.unavailable && !bp.activeMsKnown) continue
      const estimate = bp.unavailable ? null : estimateBreakdownCostUsd(entry)
      if (!bp.unavailable) {
        dayAttributed += bp.knownTotal
        addCostSample(dayCost, bp.knownTotal, estimate)
      }

      const key = breakdownModelKey(entry.backendId, entry.model)
      const prev = breakdownTotals.get(key)
      if (prev) {
        if (!bp.unavailable) {
          prev.total += bp.knownTotal
          addCostSample(prev.cost, bp.knownTotal, estimate)
        }
        if (bp.activeMsKnown) prev.activeMs += bp.activeMs
      } else {
        const entryCost = createCostAccumulator()
        if (!bp.unavailable) addCostSample(entryCost, bp.knownTotal, estimate)
        breakdownTotals.set(key, {
          backendId: entry.backendId,
          model: entry.model,
          total: bp.unavailable ? 0 : bp.knownTotal,
          activeMs: bp.activeMsKnown ? bp.activeMs : 0,
          cost: entryCost,
        })
      }
    }
    if (!p.unavailable && p.knownTotal > dayAttributed) {
      addUnpricedTokens(dayCost, p.knownTotal - dayAttributed)
    }

    const dayCostSummary = finalizeCostSummary(dayCost)
    mergeCostSummary(botCost, dayCostSummary)

    const row: AggregatedUsageDay = {
      day: day.day,
      period: day.period,
      total: p.knownTotal,
      input: p.input,
      output: p.output,
      cache: p.cache,
      unavailable: p.unavailable,
      activeMs: p.activeMs,
      activeUnavailable: !p.activeMsKnown,
      estimatedCostUsd: dayCostSummary.coverage === "none" ? null : dayCostSummary.usd,
      estimatedCostPartial: dayCostSummary.coverage === "partial",
    }
    if (row.total > peakDayTotal) {
      peakDayTotal = row.total
      busiestDay = row
    }
    if (row.activeMs > peakDayActiveMs) {
      peakDayActiveMs = row.activeMs
      busiestActiveDay = row
    }
    return row
  })

  const newest = aggregatedDays.at(-1)
  const todayTotal = newest && !newest.unavailable ? newest.total : null
  const todayActiveMs = newest && !newest.activeUnavailable ? newest.activeMs : null
  const tokenDataDays = countTokenDataDays(aggregatedDays)
  const activeTimeDataDays = countActiveTimeDataDays(aggregatedDays)
  const attributedSum = [...breakdownTotals.values()].reduce((sum, item) => sum + item.total, 0)
  const attributedActiveSum = [...breakdownTotals.values()].reduce((sum, item) => sum + item.activeMs, 0)
  const breakdowns: BotBreakdownRankItem[] = [...breakdownTotals.entries()]
    .sort(([, a], [, b]) => b.total - a.total || b.activeMs - a.activeMs || a.backendId.localeCompare(b.backendId) || (a.model ?? "").localeCompare(b.model ?? ""))
    .map(([key, entry]) => ({
      key,
      backendId: entry.backendId,
      backendLabel: runtimeLabel(entry.backendId),
      model: entry.model,
      modelLabel: formatBreakdownModelLabel(entry.model),
      total: entry.total,
      sharePct: attributedSum > 0 ? Math.round((entry.total / attributedSum) * 100) : 0,
      activeMs: entry.activeMs,
      activeSharePct: attributedActiveSum > 0 ? Math.round((entry.activeMs / attributedActiveSum) * 100) : 0,
      estimatedCost: finalizeCostSummary(entry.cost),
    }))

  return {
    windowDays,
    days,
    aggregatedDays,
    total,
    input,
    output,
    cache,
    cacheSharePct: computeCacheSharePct(total, cache),
    todayTotal,
    dailyAvg: tokenDataDays > 0 ? total / tokenDataDays : 0,
    tokenDataDays,
    busiestDay,
    hasKnownData,
    peakDayTotal,
    totalActiveMs,
    todayActiveMs,
    dailyAvgActiveMs: activeTimeDataDays > 0 ? totalActiveMs / activeTimeDataDays : 0,
    activeTimeDataDays,
    busiestActiveDay,
    hasActiveTimeData,
    peakDayActiveMs,
    estimatedCost: finalizeCostSummary(botCost),
    breakdowns,
  }
}

type RollupBotInput = Pick<BotSummary, "id" | "name" | "image" | "usage">

function botParticipatesInUsage(bot: RollupBotInput): boolean {
  return bot.usage?.capability === "supported" || hasAnyActiveTime(bot.usage)
}

export function rollupCollectionUsage(
  bots: RollupBotInput[],
  windowDays: UsageWindowDays = 30,
): TokenUsageRollup {
  const supported = bots.filter(botParticipatesInUsage)
  const byDay = new Map<string, AggregatedUsageDay & { _priced: boolean; _unpriced: boolean }>()
  const botTotals: Array<{
    id: string
    name: string
    image: string | null
    total: number
    cache: number
    activeMs: number
    estimatedCost: EstimatedCostSummary
  }> = []

  let total = 0
  let input = 0
  let output = 0
  let cache = 0
  let hasKnownData = false
  let totalActiveMs = 0
  let hasActiveTimeData = false
  const collectionCost = createCostAccumulator()

  for (const bot of supported) {
    const botRollup = rollupBotUsage(bot.usage, windowDays)
    if (botRollup.hasKnownData) hasKnownData = true
    if (botRollup.hasActiveTimeData) hasActiveTimeData = true
    total += botRollup.total
    input += botRollup.input
    output += botRollup.output
    cache += botRollup.cache
    totalActiveMs += botRollup.totalActiveMs
    mergeCostSummary(collectionCost, botRollup.estimatedCost)
    botTotals.push({
      id: bot.id,
      name: bot.name,
      image: bot.image,
      total: botRollup.total,
      cache: botRollup.cache,
      activeMs: botRollup.totalActiveMs,
      estimatedCost: botRollup.estimatedCost,
    })

    for (const day of botRollup.aggregatedDays) {
      const dayHasPriced = day.estimatedCostUsd !== null && day.estimatedCostUsd !== undefined
      const dayHasUnpriced = !day.unavailable && (!dayHasPriced || day.estimatedCostPartial === true)
      const existing = byDay.get(day.day)
      if (!existing) {
        byDay.set(day.day, {
          ...day,
          estimatedCostUsd: dayHasPriced ? day.estimatedCostUsd! : null,
          estimatedCostPartial: dayHasPriced && dayHasUnpriced,
          _priced: dayHasPriced,
          _unpriced: dayHasUnpriced,
        })
      } else {
        existing.period = existing.period === "in_progress" || day.period === "in_progress"
          ? "in_progress"
          : "closed"
        if (!day.unavailable) {
          existing.unavailable = false
          existing.total += day.total
          existing.input += day.input
          existing.output += day.output
          existing.cache += day.cache
        }
        if (!day.activeUnavailable) {
          existing.activeUnavailable = false
          existing.activeMs += day.activeMs
        }
        if (dayHasPriced) {
          existing._priced = true
          existing.estimatedCostUsd = (existing.estimatedCostUsd ?? 0) + day.estimatedCostUsd!
        }
        if (dayHasUnpriced) {
          existing._unpriced = true
        }
        existing.estimatedCostPartial = existing._priced && existing._unpriced
      }
    }
  }

  const sortedDays: AggregatedUsageDay[] = [...byDay.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .map(({ _priced, _unpriced, ...day }) => {
      void _priced
      void _unpriced
      return day
    })
  const days = sortedDays.length > windowDays
    ? sortedDays.slice(sortedDays.length - windowDays)
    : sortedDays

  let busiestDay: AggregatedUsageDay | null = null
  let busiestActiveDay: AggregatedUsageDay | null = null
  for (const day of days) {
    if (day.total > 0 && (!busiestDay || day.total > busiestDay.total)) {
      busiestDay = day
    }
    if (day.activeMs > 0 && (!busiestActiveDay || day.activeMs > busiestActiveDay.activeMs)) {
      busiestActiveDay = day
    }
  }

  const newest = days.at(-1)
  const todayTotal = newest && !newest.unavailable ? newest.total : null
  const todayActiveMs = newest && !newest.activeUnavailable ? newest.activeMs : null
  const tokenDataDays = countTokenDataDays(days)
  const activeTimeDataDays = countActiveTimeDataDays(days)

  const byBot: BotUsageRankItem[] = botTotals
    .sort((a, b) => b.total - a.total || b.activeMs - a.activeMs || a.name.localeCompare(b.name))
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      image: entry.image,
      total: entry.total,
      cacheSharePct: computeCacheSharePct(entry.total, entry.cache),
      sharePct: total > 0 ? Math.round((entry.total / total) * 100) : 0,
      activeMs: entry.activeMs,
      activeSharePct: totalActiveMs > 0 ? Math.round((entry.activeMs / totalActiveMs) * 100) : 0,
      estimatedCost: entry.estimatedCost,
    }))

  return {
    windowDays,
    supportedBotCount: supported.length,
    total,
    input,
    output,
    cache,
    cacheSharePct: computeCacheSharePct(total, cache),
    todayTotal,
    dailyAvg: tokenDataDays > 0 ? total / tokenDataDays : 0,
    tokenDataDays,
    busiestDay,
    hasKnownData,
    totalActiveMs,
    todayActiveMs,
    dailyAvgActiveMs: activeTimeDataDays > 0 ? totalActiveMs / activeTimeDataDays : 0,
    activeTimeDataDays,
    busiestActiveDay,
    hasActiveTimeData,
    estimatedCost: finalizeCostSummary(collectionCost),
    days,
    byBot,
  }
}

export function rollupMachinesUsage(
  groups: Array<{ machineId: string; bots: RollupBotInput[] }>,
  machineName: (machineId: string) => string,
  windowDays: UsageWindowDays = 30,
): MachineUsageRankItem[] {
  const rows = groups
    .map((group) => {
      const rollup = rollupCollectionUsage(group.bots, windowDays)
      return {
        machineId: group.machineId,
        name: machineName(group.machineId),
        botCount: rollup.supportedBotCount,
        total: rollup.total,
        cache: rollup.cache,
        activeMs: rollup.totalActiveMs,
        estimatedCost: rollup.estimatedCost,
      }
    })
    .filter((row) => row.botCount > 0)

  const grandTotal = rows.reduce((sum, row) => sum + row.total, 0)
  const grandActiveMs = rows.reduce((sum, row) => sum + row.activeMs, 0)
  return rows
    .sort((a, b) => b.total - a.total || b.activeMs - a.activeMs || a.name.localeCompare(b.name))
    .map((row) => ({
      machineId: row.machineId,
      name: row.name,
      botCount: row.botCount,
      total: row.total,
      cacheSharePct: computeCacheSharePct(row.total, row.cache),
      sharePct: grandTotal > 0 ? Math.round((row.total / grandTotal) * 100) : 0,
      activeMs: row.activeMs,
      activeSharePct: grandActiveMs > 0 ? Math.round((row.activeMs / grandActiveMs) * 100) : 0,
      estimatedCost: row.estimatedCost,
    }))
}

type DayTotals = {
  total: number
  input: number
  output: number
  cache: number
  hasTokens: boolean
  activeMs: number
  hasActiveMs: boolean
  cost: CostAccumulator
}

function buildWindowTimelineDays(
  dayOrder: Array<{ day: string; period: "closed" | "in_progress" }>,
  byDay: Map<string, DayTotals>,
): AggregatedUsageDay[] {
  return dayOrder.map(({ day, period }) => {
    const entry = byDay.get(day)
    if (!entry) {
      return {
        day,
        period,
        total: 0,
        input: 0,
        output: 0,
        cache: 0,
        unavailable: true,
        activeMs: 0,
        activeUnavailable: true,
        estimatedCostUsd: null,
        estimatedCostPartial: false,
      }
    }
    const costSummary = finalizeCostSummary(entry.cost)
    return {
      day,
      period,
      total: entry.total,
      input: entry.input,
      output: entry.output,
      cache: entry.cache,
      unavailable: !entry.hasTokens,
      activeMs: entry.activeMs,
      activeUnavailable: !entry.hasActiveMs,
      estimatedCostUsd: costSummary.coverage === "none" ? null : costSummary.usd,
      estimatedCostPartial: costSummary.coverage === "partial",
    }
  })
}

export function rollupBreakdownsUsage(
  bots: RollupBotInput[],
  windowDays: UsageWindowDays = 30,
): BreakdownUsageRollup {
  const supported = bots.filter(botParticipatesInUsage)
  const timelineByDay = new Map<string, "closed" | "in_progress">()

  const agents = new Map<string, {
    backendId: string
    botIds: Set<string>
    modelKeys: Map<string, { model: string | null; total: number; activeMs: number; cost: CostAccumulator }>
    total: number
    input: number
    output: number
    cache: number
    hasTokens: boolean
    activeMs: number
    hasActiveMs: boolean
    cost: CostAccumulator
    byDay: Map<string, DayTotals>
  }>()
  const models = new Map<string, {
    key: string
    backendId: string
    model: string | null
    botTotals: Map<string, { id: string; name: string; image: string | null; total: number; activeMs: number; cost: CostAccumulator }>
    total: number
    input: number
    output: number
    cache: number
    hasTokens: boolean
    activeMs: number
    hasActiveMs: boolean
    cost: CostAccumulator
    byDay: Map<string, DayTotals>
  }>()

  let attributedTotal = 0
  let unattributedTotal = 0
  let attributedActiveMs = 0
  let unattributedActiveMs = 0

  for (const bot of supported) {
    const sliced = sliceUsageDays(bot.usage?.days ?? [], windowDays)
    for (const day of sliced) {
      const priorPeriod = timelineByDay.get(day.day)
      timelineByDay.set(
        day.day,
        priorPeriod === "in_progress" || day.period === "in_progress" ? "in_progress" : "closed",
      )
      const dayPres = usageDayPresentation(day)
      const entries = day.breakdowns
      if (!entries || entries.length === 0) {
        if (!dayPres.unavailable) unattributedTotal += dayPres.knownTotal
        if (dayPres.activeMsKnown) unattributedActiveMs += dayPres.activeMs
        continue
      }
      let dayAttributed = 0
      let dayAttributedActiveMs = 0
      for (const entry of entries) {
        const bp = breakdownMetricsPresentation(entry.metrics)
        if (bp.unavailable && !bp.activeMsKnown) continue
        if (!bp.unavailable) dayAttributed += bp.knownTotal
        if (bp.activeMsKnown) dayAttributedActiveMs += bp.activeMs
        const estimate = bp.unavailable ? null : estimateBreakdownCostUsd(entry)

        let agent = agents.get(entry.backendId)
        if (!agent) {
          agent = {
            backendId: entry.backendId,
            botIds: new Set(),
            modelKeys: new Map(),
            total: 0,
            input: 0,
            output: 0,
            cache: 0,
            hasTokens: false,
            activeMs: 0,
            hasActiveMs: false,
            cost: createCostAccumulator(),
            byDay: new Map(),
          }
          agents.set(entry.backendId, agent)
        }
        agent.botIds.add(bot.id)
        if (!bp.unavailable) {
          agent.hasTokens = true
          agent.total += bp.knownTotal
          agent.input += bp.input
          agent.output += bp.output
          agent.cache += bp.cache
          addCostSample(agent.cost, bp.knownTotal, estimate)
        }
        if (bp.activeMsKnown) {
          agent.hasActiveMs = true
          agent.activeMs += bp.activeMs
        }
        const agentDay = agent.byDay.get(day.day) ?? {
          total: 0,
          input: 0,
          output: 0,
          cache: 0,
          hasTokens: false,
          activeMs: 0,
          hasActiveMs: false,
          cost: createCostAccumulator(),
        }
        if (!bp.unavailable) {
          agentDay.hasTokens = true
          agentDay.total += bp.knownTotal
          agentDay.input += bp.input
          agentDay.output += bp.output
          agentDay.cache += bp.cache
          addCostSample(agentDay.cost, bp.knownTotal, estimate)
        }
        if (bp.activeMsKnown) {
          agentDay.hasActiveMs = true
          agentDay.activeMs += bp.activeMs
        }
        agent.byDay.set(day.day, agentDay)

        const modelKey = breakdownModelKey(entry.backendId, entry.model)
        const agentModel = agent.modelKeys.get(modelKey)
        if (agentModel) {
          if (!bp.unavailable) {
            agentModel.total += bp.knownTotal
            addCostSample(agentModel.cost, bp.knownTotal, estimate)
          }
          if (bp.activeMsKnown) agentModel.activeMs += bp.activeMs
        } else {
          const cost = createCostAccumulator()
          if (!bp.unavailable) addCostSample(cost, bp.knownTotal, estimate)
          agent.modelKeys.set(modelKey, {
            model: entry.model,
            total: bp.unavailable ? 0 : bp.knownTotal,
            activeMs: bp.activeMsKnown ? bp.activeMs : 0,
            cost,
          })
        }

        let modelEntry = models.get(modelKey)
        if (!modelEntry) {
          modelEntry = {
            key: modelKey,
            backendId: entry.backendId,
            model: entry.model,
            botTotals: new Map(),
            total: 0,
            input: 0,
            output: 0,
            cache: 0,
            hasTokens: false,
            activeMs: 0,
            hasActiveMs: false,
            cost: createCostAccumulator(),
            byDay: new Map(),
          }
          models.set(modelKey, modelEntry)
        }
        if (!bp.unavailable) {
          modelEntry.hasTokens = true
          modelEntry.total += bp.knownTotal
          modelEntry.input += bp.input
          modelEntry.output += bp.output
          modelEntry.cache += bp.cache
          addCostSample(modelEntry.cost, bp.knownTotal, estimate)
        }
        if (bp.activeMsKnown) {
          modelEntry.hasActiveMs = true
          modelEntry.activeMs += bp.activeMs
        }
        const modelDay = modelEntry.byDay.get(day.day) ?? {
          total: 0,
          input: 0,
          output: 0,
          cache: 0,
          hasTokens: false,
          activeMs: 0,
          hasActiveMs: false,
          cost: createCostAccumulator(),
        }
        if (!bp.unavailable) {
          modelDay.hasTokens = true
          modelDay.total += bp.knownTotal
          modelDay.input += bp.input
          modelDay.output += bp.output
          modelDay.cache += bp.cache
          addCostSample(modelDay.cost, bp.knownTotal, estimate)
        }
        if (bp.activeMsKnown) {
          modelDay.hasActiveMs = true
          modelDay.activeMs += bp.activeMs
        }
        modelEntry.byDay.set(day.day, modelDay)

        const modelBot = modelEntry.botTotals.get(bot.id)
        if (modelBot) {
          if (!bp.unavailable) {
            modelBot.total += bp.knownTotal
            addCostSample(modelBot.cost, bp.knownTotal, estimate)
          }
          if (bp.activeMsKnown) modelBot.activeMs += bp.activeMs
        } else {
          const cost = createCostAccumulator()
          if (!bp.unavailable) addCostSample(cost, bp.knownTotal, estimate)
          modelEntry.botTotals.set(bot.id, {
            id: bot.id,
            name: bot.name,
            image: bot.image,
            total: bp.unavailable ? 0 : bp.knownTotal,
            activeMs: bp.activeMsKnown ? bp.activeMs : 0,
            cost,
          })
        }
      }
      attributedTotal += dayAttributed
      if (!dayPres.unavailable && dayPres.knownTotal > dayAttributed) {
        unattributedTotal += dayPres.knownTotal - dayAttributed
      }
      attributedActiveMs += dayAttributedActiveMs
      if (dayPres.activeMsKnown && dayPres.activeMs > dayAttributedActiveMs) {
        unattributedActiveMs += dayPres.activeMs - dayAttributedActiveMs
      }
    }
  }

  const sortedTimeline = [...timelineByDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, period]) => ({ day, period }))
  const windowTimeline = sortedTimeline.length > windowDays
    ? sortedTimeline.slice(sortedTimeline.length - windowDays)
    : sortedTimeline

  const byAgent: AgentUsageRankItem[] = [...agents.values()]
    .sort((a, b) => b.total - a.total || b.activeMs - a.activeMs || runtimeLabel(a.backendId).localeCompare(runtimeLabel(b.backendId)))
    .map((entry) => {
      const days = buildWindowTimelineDays(windowTimeline, entry.byDay)
      const newest = days.at(-1)
      const tokenDataDays = countTokenDataDays(days)
      const activeTimeDataDays = countActiveTimeDataDays(days)
      return {
        backendId: entry.backendId,
        label: runtimeLabel(entry.backendId),
        botCount: entry.botIds.size,
        modelCount: entry.modelKeys.size,
        total: entry.total,
        input: entry.input,
        output: entry.output,
        cache: entry.cache,
        cacheSharePct: computeCacheSharePct(entry.total, entry.cache),
        todayTotal: newest && !newest.unavailable ? newest.total : null,
        dailyAvg: tokenDataDays > 0 ? entry.total / tokenDataDays : 0,
        tokenDataDays,
        hasKnownData: entry.hasTokens,
        sharePct: attributedTotal > 0 ? Math.round((entry.total / attributedTotal) * 100) : 0,
        activeMs: entry.activeMs,
        todayActiveMs: newest && !newest.activeUnavailable ? newest.activeMs : null,
        dailyAvgActiveMs: activeTimeDataDays > 0 ? entry.activeMs / activeTimeDataDays : 0,
        activeTimeDataDays,
        hasActiveTimeData: entry.hasActiveMs,
        activeSharePct: attributedActiveMs > 0 ? Math.round((entry.activeMs / attributedActiveMs) * 100) : 0,
        estimatedCost: finalizeCostSummary(entry.cost),
        days,
        byModel: [...entry.modelKeys.entries()]
          .sort(([, a], [, b]) => b.total - a.total || b.activeMs - a.activeMs || formatBreakdownModelLabel(a.model).localeCompare(formatBreakdownModelLabel(b.model)))
          .map(([key, modelRow]) => ({
            key,
            model: modelRow.model,
            label: formatBreakdownModelLabel(modelRow.model),
            total: modelRow.total,
            sharePct: entry.total > 0 ? Math.round((modelRow.total / entry.total) * 100) : 0,
            activeMs: modelRow.activeMs,
            activeSharePct: entry.activeMs > 0 ? Math.round((modelRow.activeMs / entry.activeMs) * 100) : 0,
            estimatedCost: finalizeCostSummary(modelRow.cost),
          })),
      }
    })

  const byModel: ModelUsageRankItem[] = [...models.values()]
    .sort((a, b) => b.total - a.total || b.activeMs - a.activeMs || formatBreakdownModelLabel(a.model).localeCompare(formatBreakdownModelLabel(b.model)) || a.backendId.localeCompare(b.backendId))
    .map((entry) => {
      const days = buildWindowTimelineDays(windowTimeline, entry.byDay)
      const newest = days.at(-1)
      const tokenDataDays = countTokenDataDays(days)
      const activeTimeDataDays = countActiveTimeDataDays(days)
      return {
        key: entry.key,
        backendId: entry.backendId,
        backendLabel: runtimeLabel(entry.backendId),
        model: entry.model,
        label: formatBreakdownModelLabel(entry.model),
        botCount: entry.botTotals.size,
        total: entry.total,
        input: entry.input,
        output: entry.output,
        cache: entry.cache,
        cacheSharePct: computeCacheSharePct(entry.total, entry.cache),
        todayTotal: newest && !newest.unavailable ? newest.total : null,
        dailyAvg: tokenDataDays > 0 ? entry.total / tokenDataDays : 0,
        tokenDataDays,
        hasKnownData: entry.hasTokens,
        sharePct: attributedTotal > 0 ? Math.round((entry.total / attributedTotal) * 100) : 0,
        activeMs: entry.activeMs,
        todayActiveMs: newest && !newest.activeUnavailable ? newest.activeMs : null,
        dailyAvgActiveMs: activeTimeDataDays > 0 ? entry.activeMs / activeTimeDataDays : 0,
        activeTimeDataDays,
        hasActiveTimeData: entry.hasActiveMs,
        activeSharePct: attributedActiveMs > 0 ? Math.round((entry.activeMs / attributedActiveMs) * 100) : 0,
        pricing: resolveModelPricing(entry.model, entry.backendId),
        estimatedCost: finalizeCostSummary(entry.cost),
        days,
        byBot: [...entry.botTotals.values()]
          .sort((a, b) => b.total - a.total || b.activeMs - a.activeMs || a.name.localeCompare(b.name))
          .map((botRow) => ({
            id: botRow.id,
            name: botRow.name,
            image: botRow.image,
            total: botRow.total,
            sharePct: entry.total > 0 ? Math.round((botRow.total / entry.total) * 100) : 0,
            activeMs: botRow.activeMs,
            activeSharePct: entry.activeMs > 0 ? Math.round((botRow.activeMs / entry.activeMs) * 100) : 0,
            estimatedCost: finalizeCostSummary(botRow.cost),
          })),
      }
    })

  return {
    byAgent,
    byModel,
    attributedTotal,
    unattributedTotal,
    attributedActiveMs,
    unattributedActiveMs,
    hasBreakdowns: byAgent.length > 0 || byModel.length > 0,
  }
}
