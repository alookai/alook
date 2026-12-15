import { calendarDayKeyDaysAgo, estimateBreakdownCostUsd, type DailyQuotaHistoryEntry, type QuotaLimit } from "@alook/shared"
import type { MachineBackendQuota } from "@/hooks/community/use-machines"
import { compactRuntimeLabel, runtimeLabel } from "@/lib/community/bots/runtime-label"
import type { BotMachineGroup } from "./bot-list-types"
import { quotaBucketIdentity, quotaRowWindowLabel, selectPrimaryPoolLimits } from "./bot-quota-summary"
import { usageDayPresentation } from "./bot-token-usage-model"

export const MIN_QUOTA_DELTA_PCT = 5
export const MIN_DAILY_DELTA_PCT = 1
const MAX_DAILY_TREND_DAYS = 30
type PlanCapacityCostCoverage = "full" | "partial" | "none"

export type PlanCapacityDailyPoint = {
  day: string
  quotaDeltaPct: number | null
  spentUsd: number | null
  estimatedUsdPerFullPlan: number | null
  costCoverage: PlanCapacityCostCoverage
}

export type PlanTokenCapacityEstimate = {
  key: string
  machineId: string
  machineLabel: string | null
  planFamily: string
  backendId: string
  label: string
  planName: string | null
  windowLabel: string
  status: "ready" | "collecting"
  estimatedUsdPerFullPlan: number | null
  costCoverage: PlanCapacityCostCoverage
  totalQuotaDeltaPct: number
  totalMatchedUsd: number
  matchedDays: number
  dailyPoints: PlanCapacityDailyPoint[]
  latestIsToday?: boolean
}

type DayTotals = { total: number; usd: number; priced: number; unpriced: number }
type QuotaObs = { day: string; planName: string | null; usedPercent: number; resetMs: number | null; limit: QuotaLimit }

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

export function canonicalPlanFamily(backendId: string): string {
  if (backendId === "codex" || backendId === "codex-app" || backendId === "codex-cli") return "codex"
  if (backendId === "cursor" || backendId === "cursor-sdk") return "cursor"
  return backendId === "antigravity" ? "agy" : backendId
}

function quotaEntryRank(entry: MachineBackendQuota): number {
  const live = entry.snapshot.status === "available" ? 2 : entry.snapshot.status === "stale" ? 1 : 0
  const id = entry.scope.agentBackendId
  const pref = id === "codex-app" || id === "cursor-sdk" ? 2 : id === "codex-cli" || id === "agy" ? 1 : 0
  return (entry.dailyHistory?.length ?? 0) * 100 + live * 10 + pref
}

function windowDurationSec(limit: QuotaLimit): number {
  const w = limit.bucket.window
  if (w.kind === "rolling") return Number.isFinite(w.durationSeconds) && w.durationSeconds > 0 ? w.durationSeconds : 0
  if (w.kind === "calendar") return w.period === "month" ? 30 * 86_400 : w.period === "week" ? 7 * 86_400 : 86_400
  if (w.durationSeconds !== undefined && Number.isFinite(w.durationSeconds) && w.durationSeconds > 0) return w.durationSeconds
  const label = `${w.id} ${w.displayName}`.replace(/[_-]+/g, " ")
  if (/\bmonth(?:ly)?\b/i.test(label)) return 30 * 86_400
  if (/\bweek(?:ly)?\b/i.test(label)) return 7 * 86_400
  const daysMatch = /(\d+)\s*(?:d\b|days?\b)/i.exec(label)
  if (daysMatch) return Math.max(1, Number(daysMatch[1])) * 86_400
  if (/\bdaily\b|\bday\b/i.test(label)) return 86_400
  const hoursMatch = /(\d+)\s*(?:h\b|hrs?\b|hours?\b)/i.exec(label)
  if (hoursMatch) return Math.max(1, Number(hoursMatch[1])) * 3_600
  if (/\bhour(?:ly)?\b/i.test(label)) return 3_600
  return 0
}

function daysBetween(a: string, b: string): number {
  const diff = Date.parse(`${b}T00:00:00.000Z`) - Date.parse(`${a}T00:00:00.000Z`)
  return Number.isNaN(diff) ? 0 : Math.round(diff / DAY_MS)
}

function collectMachineSpendIndex(group: BotMachineGroup) {
  let inProgressDay: string | null = null
  const byFamilyDay = new Map<string, Map<string, DayTotals>>()
  const getDay = (family: string, day: string): DayTotals => {
    let map = byFamilyDay.get(family)
    if (!map) byFamilyDay.set(family, (map = new Map()))
    let row = map.get(day)
    if (!row) map.set(day, (row = { total: 0, usd: 0, priced: 0, unpriced: 0 }))
    return row
  }

  for (const bot of group.bots) {
    if (bot.usage?.capability !== "supported") continue
    for (const day of bot.usage.days) {
      if (day.period === "in_progress" && (!inProgressDay || day.day > inProgressDay)) inProgressDay = day.day
      if (day.breakdowns?.length) {
        for (const entry of day.breakdowns) {
          if (entry.metrics.input === null && entry.metrics.output === null && entry.metrics.cache === null) continue
          const total = (entry.metrics.input ?? 0) + (entry.metrics.output ?? 0) + (entry.metrics.cache ?? 0)
          const target = getDay(canonicalPlanFamily(entry.backendId), day.day)
          target.total += total
          const est = total > 0 ? estimateBreakdownCostUsd(entry) : null
          if (est) {
            target.usd += est.usd
            target.priced += total
          } else {
            target.unpriced += total
          }
        }
      } else {
        const pres = usageDayPresentation(day)
        if (!pres.unavailable && bot.runtime) {
          const target = getDay(canonicalPlanFamily(bot.runtime), day.day)
          target.total += pres.knownTotal
          target.unpriced += pres.knownTotal
        }
      }
    }
  }
  return { inProgressDay, byFamilyDay }
}

function selectPrimaryObservations(entry: MachineBackendQuota, inProgressDay: string | null) {
  const byDay = new Map<string, DailyQuotaHistoryEntry>()
  let latestPlanName: string | null = null
  let latestHistoryObservedMs = Number.NEGATIVE_INFINITY
  for (const item of entry.dailyHistory ?? []) {
    byDay.set(item.day, item)
    if (item.planName) latestPlanName = item.planName
    const observedMs = Date.parse(item.observedAt)
    if (!Number.isNaN(observedMs) && observedMs > latestHistoryObservedMs) latestHistoryObservedMs = observedMs
  }
  if ((entry.snapshot.status === "available" || entry.snapshot.status === "stale") && entry.snapshot.limits.length > 0) {
    const liveMs = Date.parse(entry.snapshot.observedAt)
    if (!Number.isNaN(liveMs) && liveMs > latestHistoryObservedMs) {
      if (entry.snapshot.planName) latestPlanName = entry.snapshot.planName
      const utcDay = entry.snapshot.observedAt.slice(0, 10)
      const liveDay = inProgressDay && Math.abs(daysBetween(inProgressDay, utcDay)) <= 1 ? inProgressDay : utcDay
      const existing = byDay.get(liveDay)
      const existingMs = existing ? Date.parse(existing.observedAt) : Number.NEGATIVE_INFINITY
      if (!existing || Number.isNaN(existingMs) || liveMs > existingMs) {
        byDay.set(liveDay, {
          day: liveDay,
          ...(entry.snapshot.planName ? { planName: entry.snapshot.planName } : {}),
          limits: entry.snapshot.limits,
          observedAt: entry.snapshot.observedAt,
        })
      }
    }
  }

  const byBucket = new Map<string, { durationSec: number; obs: QuotaObs[] }>()
  for (const item of [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day))) {
    for (const limit of selectPrimaryPoolLimits(item.limits)) {
      if (!Number.isFinite(limit.usedPercent)) continue
      const id = quotaBucketIdentity(limit)
      const parsedReset = limit.resetsAt ? Date.parse(limit.resetsAt) : Number.NaN
      const rec: QuotaObs = {
        day: item.day,
        planName: item.planName ?? null,
        usedPercent: limit.usedPercent,
        resetMs: Number.isNaN(parsedReset) ? null : parsedReset,
        limit,
      }
      const bucket = byBucket.get(id)
      if (bucket) bucket.obs.push(rec)
      else byBucket.set(id, { durationSec: windowDurationSec(limit), obs: [rec] })
    }
  }

  const obs = [...byBucket.entries()]
    .filter(([, b]) => b.durationSec === 0 || b.durationSec > 86_400)
    .sort(([idA, a], [idB, b]) =>
      (Number(b.durationSec > 86_400) - Number(a.durationSec > 86_400))
      || (b.durationSec - a.durationSec) || (b.obs.length - a.obs.length) || idA.localeCompare(idB),
    )[0]?.[1].obs ?? []
  return { obs, planName: obs.at(-1)?.planName ?? latestPlanName }
}

export function estimatePlanTokenCapacities(
  groups: readonly BotMachineGroup[],
  machineName: (machineId: string) => string,
): PlanTokenCapacityEstimate[] {
  const candidates: Array<{ group: BotMachineGroup; family: string; entry: MachineBackendQuota }> = []
  const familyCounts = new Map<string, number>()

  for (const group of groups) {
    const best = new Map<string, MachineBackendQuota>()
    for (const entry of group.machine?.quota ?? []) {
      if (entry.capability !== "supported") continue
      const hasData = ((entry.snapshot.status === "available" || entry.snapshot.status === "stale") && entry.snapshot.limits.length > 0)
        || (entry.dailyHistory?.length ?? 0) > 0
      if (!hasData) continue
      const family = canonicalPlanFamily(entry.scope.agentBackendId)
      const prior = best.get(family)
      if (!prior || quotaEntryRank(entry) > quotaEntryRank(prior)) best.set(family, entry)
    }
    for (const [family, entry] of best) {
      candidates.push({ group, family, entry })
      familyCounts.set(family, (familyCounts.get(family) ?? 0) + 1)
    }
  }

  const indexByMachine = new Map<string, ReturnType<typeof collectMachineSpendIndex>>()
  const results: PlanTokenCapacityEstimate[] = []

  for (const { group, family, entry } of candidates) {
    let idx = indexByMachine.get(group.machineId)
    if (!idx) indexByMachine.set(group.machineId, (idx = collectMachineSpendIndex(group)))
    const { obs, planName } = selectPrimaryObservations(entry, idx.inProgressDay)
    const latest = obs.at(-1)
    if (!latest) continue

    const firstObs = obs[0]!
    const spanDays = Math.min(MAX_DAILY_TREND_DAYS, Math.max(1, daysBetween(firstObs.day, latest.day) + 1))
    const windowStartDay = calendarDayKeyDaysAgo(latest.day, spanDays - 1)

    const familyDays = idx.byFamilyDay.get(family)
    let totalDeltaPct = 0
    let totalMatchedDays = 0
    let pricedDeltaPct = 0
    let pricedMatchedDays = 0
    let totalMatchedUsd = 0
    let unpricedOnPricedDays = 0
    const validByDay = new Map<string, PlanCapacityDailyPoint>()

    for (let i = 1; i < obs.length; i += 1) {
      const prev = obs[i - 1]!
      const curr = obs[i]!
      if (curr.day < windowStartDay) continue
      if (calendarDayKeyDaysAgo(curr.day, 1) !== prev.day) continue
      if (prev.planName && curr.planName && prev.planName !== curr.planName) continue
      if (prev.resetMs !== null && curr.resetMs !== null && Math.abs(curr.resetMs - prev.resetMs) > HOUR_MS) continue
      const dayDelta = curr.usedPercent - prev.usedPercent
      if (!Number.isFinite(dayDelta) || dayDelta < MIN_DAILY_DELTA_PCT) continue
      const dayTotals = familyDays?.get(curr.day)
      if (!dayTotals || dayTotals.total <= 0) continue

      totalDeltaPct += dayDelta
      totalMatchedDays += 1

      if (dayTotals.priced > 0 && dayTotals.usd > 0) {
        const dayCoverage: PlanCapacityCostCoverage = dayTotals.unpriced > 0 ? "partial" : "full"
        const dayScale = 100 / dayDelta
        validByDay.set(curr.day, {
          day: curr.day,
          quotaDeltaPct: Math.round(dayDelta * 10) / 10,
          spentUsd: dayTotals.usd,
          estimatedUsdPerFullPlan: dayTotals.usd * dayScale,
          costCoverage: dayCoverage,
        })
        pricedDeltaPct += dayDelta
        pricedMatchedDays += 1
        totalMatchedUsd += dayTotals.usd
        unpricedOnPricedDays += dayTotals.unpriced
      }
    }

    const dailyPoints: PlanCapacityDailyPoint[] = Array.from({ length: spanDays }, (_, index) => {
      const day = calendarDayKeyDaysAgo(latest.day, spanDays - 1 - index)
      return validByDay.get(day) ?? {
        day,
        quotaDeltaPct: null,
        spentUsd: null,
        estimatedUsdPerFullPlan: null,
        costCoverage: "none",
      }
    })

    const hasPricedReady = pricedDeltaPct >= MIN_QUOTA_DELTA_PCT && pricedMatchedDays >= 1 && totalMatchedUsd > 0
    const isUnpricedReady = !hasPricedReady && pricedMatchedDays === 0 && totalDeltaPct >= MIN_QUOTA_DELTA_PCT
    const status: "ready" | "collecting" = hasPricedReady || isUnpricedReady ? "ready" : "collecting"
    const costCoverage: PlanCapacityCostCoverage = !hasPricedReady
      ? "none"
      : unpricedOnPricedDays > 0
        ? "partial"
        : "full"
    const estimatedUsdPerFullPlan = hasPricedReady ? totalMatchedUsd * (100 / pricedDeltaPct) : null
    const effectiveDelta = hasPricedReady
      ? pricedDeltaPct
      : isUnpricedReady
        ? totalDeltaPct
        : pricedMatchedDays > 0
          ? pricedDeltaPct
          : totalDeltaPct
    const totalQuotaDeltaPct = status === "ready"
      ? Math.round(effectiveDelta * 10) / 10
      : Math.min(MIN_QUOTA_DELTA_PCT - 0.1, Math.floor((Math.max(0, effectiveDelta) + 1e-9) * 10) / 10)
    const matchedDays = hasPricedReady
      ? pricedMatchedDays
      : isUnpricedReady
        ? 0
        : pricedMatchedDays > 0
          ? pricedMatchedDays
          : totalMatchedDays

    results.push({
      key: `${group.machineId}:${family}`,
      machineId: group.machineId,
      machineLabel: (familyCounts.get(family) ?? 0) > 1 ? machineName(group.machineId) : null,
      planFamily: family,
      backendId: entry.scope.agentBackendId,
      label: family === "codex" ? compactRuntimeLabel("codex") : family === "cursor" ? runtimeLabel("cursor") : runtimeLabel(entry.scope.agentBackendId),
      planName,
      windowLabel: quotaRowWindowLabel(latest.limit),
      status,
      estimatedUsdPerFullPlan,
      costCoverage,
      totalQuotaDeltaPct,
      totalMatchedUsd,
      matchedDays,
      dailyPoints,
      latestIsToday: latest.day === idx.inProgressDay,
    })
  }

  return results.sort((a, b) => {
    const rank = (item: PlanTokenCapacityEstimate) =>
      item.status === "ready" ? (item.estimatedUsdPerFullPlan !== null ? 2 : 1) : 0
    const rankDiff = rank(b) - rank(a)
    if (rankDiff !== 0) return rankDiff
    if (a.estimatedUsdPerFullPlan !== null && b.estimatedUsdPerFullPlan !== null) {
      return (b.estimatedUsdPerFullPlan - a.estimatedUsdPerFullPlan) || a.label.localeCompare(b.label)
    }
    return (b.totalQuotaDeltaPct - a.totalQuotaDeltaPct) || a.label.localeCompare(b.label)
  })
}
