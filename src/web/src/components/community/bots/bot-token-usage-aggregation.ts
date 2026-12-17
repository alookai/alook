import { estimateBreakdownCostUsd, resolveModelPricing } from "@alook/shared"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import {
  botParticipatesInUsage,
  breakdownModelKey,
  compareUsageDesc,
  computeCacheSharePct,
  computeSharePct,
  countActiveTimeDataDays,
  formatBreakdownModelLabel,
  getOrCreate,
  metricsPresentation,
  rankedMetrics,
  sliceWindow,
  usageDayPresentation,
  type AgentUsageRankItem,
  type AggregatedUsageDay,
  type BreakdownUsageRollup,
  type EstimatedCostCoverage,
  type EstimatedCostSummary,
  type ModelUsageRankItem,
  type RollupBotInput,
  type TimelineBucketSummary,
  type UsageDayPresentation,
  type UsageWindowDays,
  type UsageWindowSummary,
} from "./bot-token-usage-format"

export type CostAccumulator = {
  usd: number
  pricedTokens: number
  unpricedTokens: number
  hasApproximateCache: boolean
}

export type DayTotals = {
  total: number
  input: number
  output: number
  cache: number
  hasTokens: boolean
  activeMs: number
  hasActiveMs: boolean
  cost: CostAccumulator
}

export type RankedSubTotal = {
  total: number
  activeMs: number
  cost: CostAccumulator
}

type BreakdownCostEstimate = ReturnType<typeof estimateBreakdownCostUsd>

const EMPTY_COST_SUMMARY: EstimatedCostSummary = {
  usd: 0,
  pricedTokens: 0,
  unpricedTokens: 0,
  coverage: "none",
  hasApproximateCache: false,
}

export function createCostAccumulator(): CostAccumulator {
  return { usd: 0, pricedTokens: 0, unpricedTokens: 0, hasApproximateCache: false }
}

export function addCostSample(
  acc: CostAccumulator,
  tokens: number,
  estimate: BreakdownCostEstimate,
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

export function mergeCostSummary(acc: CostAccumulator, summary: EstimatedCostSummary): void {
  acc.usd += summary.usd
  acc.pricedTokens += summary.pricedTokens
  acc.unpricedTokens += summary.unpricedTokens
  if (summary.hasApproximateCache) acc.hasApproximateCache = true
}

export function finalizeCostSummary(acc: CostAccumulator): EstimatedCostSummary {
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

export function mergeDayPeriod(
  prior: "closed" | "in_progress" | undefined,
  next: "closed" | "in_progress",
): "closed" | "in_progress" {
  return prior === "in_progress" || next === "in_progress" ? "in_progress" : "closed"
}

export function createDayTotals(): DayTotals {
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

export function addPresentationTotals(target: DayTotals, p: UsageDayPresentation): void {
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

export function addRankedSubTotal<T extends RankedSubTotal>(
  map: Map<string, T>,
  key: string,
  createBase: () => Omit<T, keyof RankedSubTotal>,
  bp: UsageDayPresentation,
  estimate: BreakdownCostEstimate,
): void {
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

export function buildAggregatedDay(
  day: string,
  period: "closed" | "in_progress",
  totals: Omit<DayTotals, "cost">,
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

export function buildUsageWindowSummary(
  days: readonly AggregatedUsageDay[],
  totals: DayTotals,
): UsageWindowSummary {
  const newest = days.at(-1)
  const tokenDataDays = days.filter((day) => !day.unavailable && day.total > 0).length
  const activeTimeDataDays = countActiveTimeDataDays(days)
  return {
    total: totals.total,
    input: totals.input,
    output: totals.output,
    cache: totals.cache,
    cacheSharePct: computeCacheSharePct(totals.total, totals.cache),
    todayTotal: newest && !newest.unavailable ? newest.total : null,
    dailyAvg: tokenDataDays > 0 ? totals.total / tokenDataDays : 0,
    tokenDataDays,
    hasKnownData: totals.hasTokens,
    todayActiveMs: newest && !newest.activeUnavailable ? newest.activeMs : null,
    dailyAvgActiveMs: activeTimeDataDays > 0 ? totals.activeMs / activeTimeDataDays : 0,
    activeTimeDataDays,
    hasActiveTimeData: totals.hasActiveMs,
    estimatedCost: finalizeCostSummary(totals.cost),
  }
}

function addBreakdownMetrics(
  target: DayTotals,
  bp: UsageDayPresentation,
  estimate: BreakdownCostEstimate,
): void {
  addPresentationTotals(target, bp)
  if (!bp.unavailable) addCostSample(target.cost, bp.knownTotal, estimate)
}

function recordBucketMetrics(
  bucket: DayTotals & { byDay: Map<string, DayTotals> },
  day: string,
  bp: UsageDayPresentation,
  estimate: BreakdownCostEstimate,
): void {
  addBreakdownMetrics(bucket, bp, estimate)
  addBreakdownMetrics(getOrCreate(bucket.byDay, day, createDayTotals), bp, estimate)
}

function summarizeTimelineBucket(
  entry: DayTotals & { byDay: Map<string, DayTotals> },
  windowTimeline: Array<{ day: string; period: "closed" | "in_progress" }>,
  attributedTotal: number,
  attributedActiveMs: number,
): TimelineBucketSummary {
  const days = windowTimeline.map(({ day, period }) => {
    const dayEntry = entry.byDay.get(day)
    return dayEntry
      ? buildAggregatedDay(day, period, dayEntry, finalizeCostSummary(dayEntry.cost))
      : buildAggregatedDay(day, period, createDayTotals(), EMPTY_COST_SUMMARY)
  })
  return {
    ...buildUsageWindowSummary(days, entry),
    sharePct: computeSharePct(entry.total, attributedTotal),
    activeMs: entry.activeMs,
    activeSharePct: computeSharePct(entry.activeMs, attributedActiveMs),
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
      timelineByDay.set(day.day, mergeDayPeriod(timelineByDay.get(day.day), day.period))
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
