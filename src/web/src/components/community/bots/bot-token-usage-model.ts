import {
  estimateBreakdownCostUsd,
  formatEstimatedUsd,
  resolveModelPricing,
  type DailyUsageBreakdownEntry,
  type DailyUsageMetric,
  type ModelPricing,
} from "@alook/shared"
import type { BotSummary, BotTokenUsage, BotUsageDay } from "@/hooks/community/use-bots"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"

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

type RankedUsageMetrics = {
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

type UsageWindowSummary = {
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

type TimelineBucketSummary = UsageWindowSummary & {
  sharePct: number
  activeMs: number
  activeSharePct: number
  days: AggregatedUsageDay[]
}

type AgentUsageRankItem = TimelineBucketSummary & {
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

type ModelUsageRankItem = TimelineBucketSummary & {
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

export function formatEstimatedDayCost(
  day: Pick<AggregatedUsageDay, "estimatedCostUsd" | "estimatedCostPartial">,
): string | null {
  if (day.estimatedCostUsd === null || day.estimatedCostUsd === undefined) return null
  return `~${formatEstimatedUsd(day.estimatedCostUsd)}${day.estimatedCostPartial ? "+" : ""}`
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

function metricsPresentation(metrics: Pick<DailyUsageBreakdownEntry["metrics"], "input" | "output" | "cache" | "activeMs">): UsageDayPresentation {
  const unavailable = metrics.input === null && metrics.output === null && metrics.cache === null
  const input = metrics.input ?? 0
  const output = metrics.output ?? 0
  const cache = metrics.cache ?? 0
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

export function usageDayPresentation(day: BotUsageDay): UsageDayPresentation {
  return metricsPresentation(day.metrics)
}

export function computeCacheSharePct(total: number, cache: number): number | null {
  if (total <= 0 || cache <= 0) return null
  return Math.min(100, Math.round((cache / total) * 100))
}

function computeSharePct(value: number, total: number): number {
  return total > 0 ? Math.round((value / total) * 100) : 0
}

function sliceWindow<T>(items: T[], windowDays: UsageWindowDays): T[] {
  return items.length <= windowDays ? items : items.slice(items.length - windowDays)
}

function countTokenDataDays(days: readonly AggregatedUsageDay[]): number {
  return days.filter((day) => !day.unavailable && day.total > 0).length
}

export function countActiveTimeDataDays(days: readonly AggregatedUsageDay[]): number {
  return days.filter((day) => !day.activeUnavailable && day.activeMs > 0).length
}

export function countEstimatedCostDataDays(days: readonly AggregatedUsageDay[]): number {
  return days.filter((day) => day.estimatedCostUsd !== null && day.estimatedCostUsd !== undefined && day.estimatedCostUsd > 0).length
}

function findBusiestByMetric(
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

function formatBreakdownModelLabel(model: string | null): string {
  return model ?? "Default model"
}

function compareUsageDesc(
  a: { total: number; activeMs: number },
  b: { total: number; activeMs: number },
): number {
  return b.total - a.total || b.activeMs - a.activeMs
}

function rankedMetrics(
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

function getOrCreate<V>(map: Map<string, V>, key: string, create: () => V): V {
  let entry = map.get(key)
  if (!entry) {
    entry = create()
    map.set(key, entry)
  }
  return entry
}

function buildAggregatedDay(
  day: string,
  period: "closed" | "in_progress",
  totals: {
    total: number
    input: number
    output: number
    cache: number
    hasTokens: boolean
    activeMs: number
    hasActiveMs: boolean
  },
  costSummary: EstimatedCostSummary,
): AggregatedUsageDay {
  return {
    day,
    period,
    total: totals.total,
    input: totals.input,
    output: totals.output,
    cache: totals.cache,
    unavailable: !totals.hasTokens,
    activeMs: totals.activeMs,
    activeUnavailable: !totals.hasActiveMs,
    estimatedCostUsd: costSummary.coverage === "none" ? null : costSummary.usd,
    estimatedCostPartial: costSummary.coverage === "partial",
  }
}

function summarizeWindowStats(
  days: readonly AggregatedUsageDay[],
  total: number,
  cache: number,
  activeMs: number,
) {
  const newest = days.at(-1)
  const tokenDataDays = countTokenDataDays(days)
  const activeTimeDataDays = countActiveTimeDataDays(days)
  return {
    cacheSharePct: computeCacheSharePct(total, cache),
    todayTotal: newest && !newest.unavailable ? newest.total : null,
    dailyAvg: tokenDataDays > 0 ? total / tokenDataDays : 0,
    tokenDataDays,
    todayActiveMs: newest && !newest.activeUnavailable ? newest.activeMs : null,
    dailyAvgActiveMs: activeTimeDataDays > 0 ? activeMs / activeTimeDataDays : 0,
    activeTimeDataDays,
  }
}

function finalizeTotalsWindow(
  days: readonly AggregatedUsageDay[],
  totals: DayTotals,
) {
  const busiestDay = findBusiestByMetric(days, (day) => day.total)
  const busiestActiveDay = findBusiestActiveDay(days)
  return {
    total: totals.total,
    input: totals.input,
    output: totals.output,
    cache: totals.cache,
    ...summarizeWindowStats(days, totals.total, totals.cache, totals.activeMs),
    busiestDay,
    hasKnownData: totals.hasTokens,
    totalActiveMs: totals.activeMs,
    busiestActiveDay,
    hasActiveTimeData: totals.hasActiveMs,
    estimatedCost: finalizeCostSummary(totals.cost),
  }
}

export function rollupBotUsage(
  usage: BotTokenUsage | undefined,
  windowDays: UsageWindowDays = 30,
): UsageWindowSummary & {
  windowDays: UsageWindowDays
  days: BotUsageDay[]
  aggregatedDays: AggregatedUsageDay[]
  busiestDay: AggregatedUsageDay | null
  peakDayTotal: number
  totalActiveMs: number
  busiestActiveDay: AggregatedUsageDay | null
  peakDayActiveMs: number
  breakdowns: BotBreakdownRankItem[]
} {
  const days = !usage || (usage.capability !== "supported" && !hasAnyActiveTime(usage))
    ? []
    : sliceWindow(usage.days, windowDays)
  const totals = createDayTotals()
  const breakdownTotals = new Map<string, RankedSubTotal & {
    backendId: string
    model: string | null
  }>()

  const aggregatedDays: AggregatedUsageDay[] = days.map((day) => {
    const p = usageDayPresentation(day)
    addPresentationTotals(totals, p)

    const dayCost = createCostAccumulator()
    let dayAttributed = 0
    for (const entry of day.breakdowns ?? []) {
      const bp = metricsPresentation(entry.metrics)
      if (bp.unavailable && !bp.activeMsKnown) continue
      const estimate = bp.unavailable ? null : estimateBreakdownCostUsd(entry)
      if (!bp.unavailable) {
        dayAttributed += bp.knownTotal
        addCostSample(dayCost, bp.knownTotal, estimate)
      }
      addRankedSubTotal(
        breakdownTotals,
        breakdownModelKey(entry.backendId, entry.model),
        () => ({ backendId: entry.backendId, model: entry.model }),
        bp,
        estimate,
      )
    }
    if (!p.unavailable && p.knownTotal > dayAttributed) {
      dayCost.unpricedTokens += p.knownTotal - dayAttributed
    }

    const dayCostSummary = finalizeCostSummary(dayCost)
    mergeCostSummary(totals.cost, dayCostSummary)

    return buildAggregatedDay(
      day.day,
      day.period,
      {
        total: p.knownTotal,
        input: p.input,
        output: p.output,
        cache: p.cache,
        hasTokens: !p.unavailable,
        activeMs: p.activeMs,
        hasActiveMs: p.activeMsKnown,
      },
      dayCostSummary,
    )
  })

  const attributedSum = [...breakdownTotals.values()].reduce((sum, item) => sum + item.total, 0)
  const attributedActiveSum = [...breakdownTotals.values()].reduce((sum, item) => sum + item.activeMs, 0)
  const breakdowns: BotBreakdownRankItem[] = [...breakdownTotals.entries()]
    .sort(([, a], [, b]) => compareUsageDesc(a, b) || a.backendId.localeCompare(b.backendId) || (a.model ?? "").localeCompare(b.model ?? ""))
    .map(([key, entry]) => ({
      key,
      backendId: entry.backendId,
      backendLabel: runtimeLabel(entry.backendId),
      model: entry.model,
      modelLabel: formatBreakdownModelLabel(entry.model),
      ...rankedMetrics(entry.total, attributedSum, entry.activeMs, attributedActiveSum, finalizeCostSummary(entry.cost)),
    }))
  const summary = finalizeTotalsWindow(aggregatedDays, totals)

  return {
    windowDays,
    days,
    aggregatedDays,
    ...summary,
    peakDayTotal: summary.busiestDay?.total ?? 0,
    peakDayActiveMs: summary.busiestActiveDay?.activeMs ?? 0,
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
  const byDay = new Map<string, { day: AggregatedUsageDay; priced: boolean; unpriced: boolean }>()
  const botTotals: Array<{
    id: string
    name: string
    image: string | null
    total: number
    cache: number
    activeMs: number
    estimatedCost: EstimatedCostSummary
  }> = []

  const totals = createDayTotals()

  for (const bot of supported) {
    const botRollup = rollupBotUsage(bot.usage, windowDays)
    if (botRollup.hasKnownData) totals.hasTokens = true
    if (botRollup.hasActiveTimeData) totals.hasActiveMs = true
    totals.total += botRollup.total
    totals.input += botRollup.input
    totals.output += botRollup.output
    totals.cache += botRollup.cache
    totals.activeMs += botRollup.totalActiveMs
    mergeCostSummary(totals.cost, botRollup.estimatedCost)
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
          day: {
            ...day,
            estimatedCostUsd: dayHasPriced ? day.estimatedCostUsd! : null,
            estimatedCostPartial: dayHasPriced && dayHasUnpriced,
          },
          priced: dayHasPriced,
          unpriced: dayHasUnpriced,
        })
      } else {
        const merged = existing.day
        merged.period = merged.period === "in_progress" || day.period === "in_progress"
          ? "in_progress"
          : "closed"
        if (!day.unavailable) {
          merged.unavailable = false
          merged.total += day.total
          merged.input += day.input
          merged.output += day.output
          merged.cache += day.cache
        }
        if (!day.activeUnavailable) {
          merged.activeUnavailable = false
          merged.activeMs += day.activeMs
        }
        if (dayHasPriced) {
          existing.priced = true
          merged.estimatedCostUsd = (merged.estimatedCostUsd ?? 0) + day.estimatedCostUsd!
        }
        if (dayHasUnpriced) existing.unpriced = true
        merged.estimatedCostPartial = existing.priced && existing.unpriced
      }
    }
  }

  const sortedDays: AggregatedUsageDay[] = [...byDay.values()]
    .map((entry) => entry.day)
    .sort((a, b) => a.day.localeCompare(b.day))
  const days = sliceWindow(sortedDays, windowDays)

  const byBot: BotUsageRankItem[] = botTotals
    .sort((a, b) => compareUsageDesc(a, b) || a.name.localeCompare(b.name))
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      image: entry.image,
      cacheSharePct: computeCacheSharePct(entry.total, entry.cache),
      ...rankedMetrics(entry.total, totals.total, entry.activeMs, totals.activeMs, entry.estimatedCost),
    }))

  return {
    windowDays,
    supportedBotCount: supported.length,
    ...finalizeTotalsWindow(days, totals),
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
    .sort((a, b) => compareUsageDesc(a, b) || a.name.localeCompare(b.name))
    .map((row) => ({
      machineId: row.machineId,
      name: row.name,
      botCount: row.botCount,
      cacheSharePct: computeCacheSharePct(row.total, row.cache),
      ...rankedMetrics(row.total, grandTotal, row.activeMs, grandActiveMs, row.estimatedCost),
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

type BreakdownCostEstimate = ReturnType<typeof estimateBreakdownCostUsd>

type RankedSubTotal = {
  total: number
  activeMs: number
  cost: CostAccumulator
}

function createDayTotals(): DayTotals {
  return {
    total: 0,
    input: 0,
    output: 0,
    cache: 0,
    hasTokens: false,
    activeMs: 0,
    hasActiveMs: false,
    cost: createCostAccumulator(),
  }
}

function addPresentationTotals(target: DayTotals, p: UsageDayPresentation) {
  if (!p.unavailable) {
    target.hasTokens = true
    target.total += p.knownTotal
    target.input += p.input
    target.output += p.output
    target.cache += p.cache
  }
  if (p.activeMsKnown) {
    target.hasActiveMs = true
    target.activeMs += p.activeMs
  }
}

function addBreakdownMetrics(
  target: DayTotals,
  bp: UsageDayPresentation,
  estimate: BreakdownCostEstimate,
) {
  addPresentationTotals(target, bp)
  if (!bp.unavailable) addCostSample(target.cost, bp.knownTotal, estimate)
}

function recordBucketMetrics(
  bucket: DayTotals & { byDay: Map<string, DayTotals> },
  day: string,
  bp: UsageDayPresentation,
  estimate: BreakdownCostEstimate,
) {
  addBreakdownMetrics(bucket, bp, estimate)
  addBreakdownMetrics(getOrCreate(bucket.byDay, day, createDayTotals), bp, estimate)
}

function addRankedSubTotal<T extends RankedSubTotal>(
  map: Map<string, T>,
  key: string,
  createBase: () => Omit<T, keyof RankedSubTotal>,
  bp: UsageDayPresentation,
  estimate: BreakdownCostEstimate,
) {
  const entry = getOrCreate(map, key, () => ({
    ...createBase(),
    total: 0,
    activeMs: 0,
    cost: createCostAccumulator(),
  }) as T)
  if (!bp.unavailable) {
    entry.total += bp.knownTotal
    addCostSample(entry.cost, bp.knownTotal, estimate)
  }
  if (bp.activeMsKnown) entry.activeMs += bp.activeMs
}

function buildWindowTimelineDays(
  dayOrder: Array<{ day: string; period: "closed" | "in_progress" }>,
  byDay: Map<string, DayTotals>,
): AggregatedUsageDay[] {
  return dayOrder.map(({ day, period }) => {
    const entry = byDay.get(day)
    if (!entry) {
      return buildAggregatedDay(day, period, createDayTotals(), EMPTY_COST_SUMMARY)
    }
    return buildAggregatedDay(day, period, entry, finalizeCostSummary(entry.cost))
  })
}

function summarizeTimelineBucket(
  entry: DayTotals & { byDay: Map<string, DayTotals> },
  windowTimeline: Array<{ day: string; period: "closed" | "in_progress" }>,
  attributedTotal: number,
  attributedActiveMs: number,
): TimelineBucketSummary {
  const days = buildWindowTimelineDays(windowTimeline, entry.byDay)
  return {
    total: entry.total,
    input: entry.input,
    output: entry.output,
    cache: entry.cache,
    ...summarizeWindowStats(days, entry.total, entry.cache, entry.activeMs),
    hasKnownData: entry.hasTokens,
    sharePct: computeSharePct(entry.total, attributedTotal),
    activeMs: entry.activeMs,
    hasActiveTimeData: entry.hasActiveMs,
    activeSharePct: computeSharePct(entry.activeMs, attributedActiveMs),
    estimatedCost: finalizeCostSummary(entry.cost),
    days,
  }
}

export function rollupBreakdownsUsage(
  bots: RollupBotInput[],
  windowDays: UsageWindowDays = 30,
): BreakdownUsageRollup {
  const supported = bots.filter(botParticipatesInUsage)
  const timelineByDay = new Map<string, "closed" | "in_progress">()

  const agents = new Map<string, DayTotals & {
    backendId: string
    botIds: Set<string>
    modelKeys: Map<string, RankedSubTotal & { model: string | null }>
    byDay: Map<string, DayTotals>
  }>()
  const models = new Map<string, DayTotals & {
    key: string
    backendId: string
    model: string | null
    botTotals: Map<string, RankedSubTotal & { id: string; name: string; image: string | null }>
    byDay: Map<string, DayTotals>
  }>()

  let attributedTotal = 0
  let unattributedTotal = 0
  let attributedActiveMs = 0
  let unattributedActiveMs = 0

  for (const bot of supported) {
    for (const day of sliceWindow(bot.usage?.days ?? [], windowDays)) {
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
        const bp = metricsPresentation(entry.metrics)
        if (bp.unavailable && !bp.activeMsKnown) continue
        if (!bp.unavailable) dayAttributed += bp.knownTotal
        if (bp.activeMsKnown) dayAttributedActiveMs += bp.activeMs
        const estimate = bp.unavailable ? null : estimateBreakdownCostUsd(entry)

        const agent = getOrCreate(agents, entry.backendId, () => ({
          ...createDayTotals(),
          backendId: entry.backendId,
          botIds: new Set(),
          modelKeys: new Map(),
          byDay: new Map(),
        }))
        agent.botIds.add(bot.id)
        recordBucketMetrics(agent, day.day, bp, estimate)

        const modelKey = breakdownModelKey(entry.backendId, entry.model)
        addRankedSubTotal(agent.modelKeys, modelKey, () => ({ model: entry.model }), bp, estimate)

        const modelEntry = getOrCreate(models, modelKey, () => ({
          ...createDayTotals(),
          key: modelKey,
          backendId: entry.backendId,
          model: entry.model,
          botTotals: new Map(),
          byDay: new Map(),
        }))
        recordBucketMetrics(modelEntry, day.day, bp, estimate)
        addRankedSubTotal(
          modelEntry.botTotals,
          bot.id,
          () => ({ id: bot.id, name: bot.name, image: bot.image }),
          bp,
          estimate,
        )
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

  const windowTimeline = sliceWindow(
    [...timelineByDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, period]) => ({ day, period })),
    windowDays,
  )

  const byAgent: AgentUsageRankItem[] = [...agents.values()]
    .sort((a, b) => compareUsageDesc(a, b) || runtimeLabel(a.backendId).localeCompare(runtimeLabel(b.backendId)))
    .map((entry) => ({
      backendId: entry.backendId,
      label: runtimeLabel(entry.backendId),
      botCount: entry.botIds.size,
      modelCount: entry.modelKeys.size,
      ...summarizeTimelineBucket(entry, windowTimeline, attributedTotal, attributedActiveMs),
      byModel: [...entry.modelKeys.entries()]
        .sort(([, a], [, b]) => compareUsageDesc(a, b) || formatBreakdownModelLabel(a.model).localeCompare(formatBreakdownModelLabel(b.model)))
        .map(([key, modelRow]) => ({
          key,
          model: modelRow.model,
          label: formatBreakdownModelLabel(modelRow.model),
          ...rankedMetrics(modelRow.total, entry.total, modelRow.activeMs, entry.activeMs, finalizeCostSummary(modelRow.cost)),
        })),
    }))

  const byModel: ModelUsageRankItem[] = [...models.values()]
    .sort((a, b) => compareUsageDesc(a, b) || formatBreakdownModelLabel(a.model).localeCompare(formatBreakdownModelLabel(b.model)) || a.backendId.localeCompare(b.backendId))
    .map((entry) => ({
      key: entry.key,
      backendId: entry.backendId,
      backendLabel: runtimeLabel(entry.backendId),
      model: entry.model,
      label: formatBreakdownModelLabel(entry.model),
      botCount: entry.botTotals.size,
      pricing: resolveModelPricing(entry.model, entry.backendId),
      ...summarizeTimelineBucket(entry, windowTimeline, attributedTotal, attributedActiveMs),
      byBot: [...entry.botTotals.values()]
        .sort((a, b) => compareUsageDesc(a, b) || a.name.localeCompare(b.name))
        .map((botRow) => ({
          id: botRow.id,
          name: botRow.name,
          image: botRow.image,
          ...rankedMetrics(botRow.total, entry.total, botRow.activeMs, entry.activeMs, finalizeCostSummary(botRow.cost)),
        })),
    }))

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
