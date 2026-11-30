import type { DailyUsageMetric } from "@alook/shared"
import type { BotSummary, BotTokenUsage, BotUsageDay } from "@/hooks/community/use-bots"

export type UsageWindowDays = 7 | 30

export type UsageDayPresentation = {
  knownTotal: number
  unavailable: boolean
  input: number
  output: number
  cache: number
}

export type AggregatedUsageDay = {
  day: string
  period: "closed" | "in_progress"
  total: number
  input: number
  output: number
  cache: number
  unavailable: boolean
}

type BotUsageRankItem = {
  id: string
  name: string
  image: string | null
  total: number
  cacheSharePct: number | null
  sharePct: number
}

export type MachineUsageRankItem = {
  machineId: string
  name: string
  botCount: number
  total: number
  cacheSharePct: number | null
  sharePct: number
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
  busiestDay: AggregatedUsageDay | null
  hasKnownData: boolean
  days: AggregatedUsageDay[]
  byBot: BotUsageRankItem[]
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

export function formatMetricValue(metric: DailyUsageMetric, mode: "compact" | "exact" = "exact"): string {
  if (metric === null) return "Not reported"
  return mode === "compact" ? formatCompactTokens(metric) : formatExactTokens(metric)
}

export function formatUsageDayLabel(day: string): string {
  const parsed = new Date(`${day}T00:00:00.000Z`)
  return Number.isNaN(parsed.getTime()) ? day : DAY_FMT.format(parsed)
}

export function usageDayPresentation(day: BotUsageDay): UsageDayPresentation {
  const inputKnown = day.metrics.input !== null
  const outputKnown = day.metrics.output !== null
  const cacheKnown = day.metrics.cache !== null
  const input = day.metrics.input ?? 0
  const output = day.metrics.output ?? 0
  const cache = day.metrics.cache ?? 0
  const unavailable = !inputKnown && !outputKnown && !cacheKnown
  return {
    knownTotal: unavailable ? 0 : input + output + cache,
    unavailable,
    input,
    output,
    cache,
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
  busiestDay: AggregatedUsageDay | null
  hasKnownData: boolean
  peakDayTotal: number
} {
  if (!usage || usage.capability !== "supported") {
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
      busiestDay: null,
      hasKnownData: false,
      peakDayTotal: 0,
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

  const aggregatedDays: AggregatedUsageDay[] = days.map((day) => {
    const p = usageDayPresentation(day)
    if (!p.unavailable) {
      hasKnownData = true
      total += p.knownTotal
      input += p.input
      output += p.output
      cache += p.cache
    }
    const row: AggregatedUsageDay = {
      day: day.day,
      period: day.period,
      total: p.knownTotal,
      input: p.input,
      output: p.output,
      cache: p.cache,
      unavailable: p.unavailable,
    }
    if (row.total > peakDayTotal) {
      peakDayTotal = row.total
      busiestDay = row
    }
    return row
  })

  const newest = aggregatedDays.at(-1)
  const todayTotal = newest && !newest.unavailable ? newest.total : null
  const activeSpan = Math.max(1, aggregatedDays.length)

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
    dailyAvg: total / activeSpan,
    busiestDay,
    hasKnownData,
    peakDayTotal,
  }
}

type RollupBotInput = Pick<BotSummary, "id" | "name" | "image" | "usage">

export function rollupCollectionUsage(
  bots: RollupBotInput[],
  windowDays: UsageWindowDays = 30,
): TokenUsageRollup {
  const supported = bots.filter((bot) => bot.usage?.capability === "supported")
  const byDay = new Map<string, AggregatedUsageDay>()
  const botTotals: Array<{
    id: string
    name: string
    image: string | null
    total: number
    cache: number
  }> = []

  let total = 0
  let input = 0
  let output = 0
  let cache = 0
  let hasKnownData = false

  for (const bot of supported) {
    const botRollup = rollupBotUsage(bot.usage, windowDays)
    if (botRollup.hasKnownData) hasKnownData = true
    total += botRollup.total
    input += botRollup.input
    output += botRollup.output
    cache += botRollup.cache
    botTotals.push({
      id: bot.id,
      name: bot.name,
      image: bot.image,
      total: botRollup.total,
      cache: botRollup.cache,
    })

    for (const day of botRollup.aggregatedDays) {
      const existing = byDay.get(day.day)
      if (!existing) {
        byDay.set(day.day, { ...day })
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
      }
    }
  }

  const sortedDays = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day))
  const days = sortedDays.length > windowDays
    ? sortedDays.slice(sortedDays.length - windowDays)
    : sortedDays

  let busiestDay: AggregatedUsageDay | null = null
  for (const day of days) {
    if (day.total > 0 && (!busiestDay || day.total > busiestDay.total)) {
      busiestDay = day
    }
  }

  const newest = days.at(-1)
  const todayTotal = newest && !newest.unavailable ? newest.total : null
  const activeSpan = Math.max(1, days.length)

  const byBot: BotUsageRankItem[] = botTotals
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      image: entry.image,
      total: entry.total,
      cacheSharePct: computeCacheSharePct(entry.total, entry.cache),
      sharePct: total > 0 ? Math.round((entry.total / total) * 100) : 0,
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
    dailyAvg: total / activeSpan,
    busiestDay,
    hasKnownData,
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
      }
    })
    .filter((row) => row.botCount > 0)

  const grandTotal = rows.reduce((sum, row) => sum + row.total, 0)
  return rows
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
    .map((row) => ({
      machineId: row.machineId,
      name: row.name,
      botCount: row.botCount,
      total: row.total,
      cacheSharePct: computeCacheSharePct(row.total, row.cache),
      sharePct: grandTotal > 0 ? Math.round((row.total / grandTotal) * 100) : 0,
    }))
}
