import { estimateBreakdownCostUsd } from "@alook/shared"
import type { BotTokenUsage, BotUsageDay } from "@/hooks/community/use-bots"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import {
  addCostSample,
  addPresentationTotals,
  addRankedSubTotal,
  buildAggregatedDay,
  buildUsageWindowSummary,
  createCostAccumulator,
  createDayTotals,
  finalizeCostSummary,
  mergeCostSummary,
  mergeDayPeriod,
  type DayTotals,
  type RankedSubTotal,
} from "./bot-token-usage-aggregation"
import {
  botParticipatesInUsage,
  breakdownModelKey,
  compareUsageDesc,
  computeCacheSharePct,
  findBusiestActiveDay,
  findBusiestByMetric,
  formatBreakdownModelLabel,
  hasAnyActiveTime,
  metricsPresentation,
  rankedMetrics,
  sliceWindow,
  usageDayPresentation,
  type AggregatedUsageDay,
  type BotBreakdownRankItem,
  type BotUsageRankItem,
  type EstimatedCostSummary,
  type MachineUsageRankItem,
  type RollupBotInput,
  type TokenUsageRollup,
  type UsageWindowDays,
  type UsageWindowSummary,
} from "./bot-token-usage-format"

export {
  breakdownModelKey,
  computeCacheSharePct,
  findBusiestActiveDay,
  usageDayPresentation,
  type AggregatedUsageDay,
  type BotBreakdownRankItem,
  type EstimatedCostSummary,
  type MachineUsageRankItem,
  type TokenUsageRollup,
  type UsageWindowDays,
}
export {
  countActiveTimeDataDays,
  countEstimatedCostDataDays,
  formatActiveDuration,
  formatCompactTokens,
  formatEstimatedCostSummary,
  formatEstimatedDayCost,
  formatExactTokens,
  formatMetricValue,
  formatModelRateLine,
  formatUsageDayLabel,
  sortBotUsageByActiveTime,
  type BreakdownUsageRollup,
  type UsageMetricMode,
} from "./bot-token-usage-format"
export { rollupBreakdownsUsage } from "./bot-token-usage-aggregation"

function finalizeTotalsWindow(days: readonly AggregatedUsageDay[], totals: DayTotals) {
  return {
    ...buildUsageWindowSummary(days, totals),
    busiestDay: findBusiestByMetric(days, (day) => day.total),
    totalActiveMs: totals.activeMs,
    busiestActiveDay: findBusiestActiveDay(days),
  }
}

function rankByUsageWithCache<T extends { name: string; total: number; cache: number; activeMs: number; estimatedCost: EstimatedCostSummary }>(
  items: T[],
  totalDenom: number,
  activeDenom: number,
) {
  return items
    .sort((a, b) => compareUsageDesc(a, b) || a.name.localeCompare(b.name))
    .map(({ total, cache, activeMs, estimatedCost, ...rest }) => ({
      ...rest,
      cacheSharePct: computeCacheSharePct(total, cache),
      ...rankedMetrics(total, totalDenom, activeMs, activeDenom, estimatedCost),
    }))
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
  const breakdownTotals = new Map<string, RankedSubTotal & { backendId: string; model: string | null }>()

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
      { ...p, total: p.knownTotal, hasTokens: !p.unavailable, hasActiveMs: p.activeMsKnown },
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

export function rollupCollectionUsage(
  bots: RollupBotInput[],
  windowDays: UsageWindowDays = 30,
): TokenUsageRollup {
  const supported = bots.filter(botParticipatesInUsage)
  const byDay = new Map<string, { day: AggregatedUsageDay; priced: boolean; unpriced: boolean }>()
  const botTotals = [] as Array<Pick<BotUsageRankItem, "id" | "name" | "image" | "total" | "activeMs" | "estimatedCost"> & { cache: number }>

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
        merged.period = mergeDayPeriod(merged.period, day.period)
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

  const days = sliceWindow(
    [...byDay.values()].map((entry) => entry.day).sort((a, b) => a.day.localeCompare(b.day)),
    windowDays,
  )
  const byBot: BotUsageRankItem[] = rankByUsageWithCache(botTotals, totals.total, totals.activeMs)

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
  return rankByUsageWithCache(rows, grandTotal, grandActiveMs)
}
