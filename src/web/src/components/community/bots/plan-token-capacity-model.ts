import { calendarDayKeyDaysAgo, estimateBreakdownCostUsd, type DailyQuotaHistoryEntry, type QuotaLimit } from "@alook/shared"
import type { MachineBackendQuota } from "@/hooks/community/use-machines"
import { compactRuntimeLabel, runtimeLabel } from "@/lib/community/bots/runtime-label"
import type { BotMachineGroup } from "./bot-list-types"
import { quotaBucketIdentity, quotaRowWindowLabel, selectPrimaryPoolLimits } from "./bot-quota-summary"
import { computeCacheSharePct, usageDayPresentation } from "./bot-token-usage-model"

export const MIN_QUOTA_DELTA_PCT = 5
export const MIN_DAILY_DELTA_PCT = 1
type PlanCapacityCostCoverage = "full" | "partial" | "none"

export type PlanTokenCapacityEstimate = {
  key: string; machineId: string; machineLabel: string | null; planFamily: string; backendId: string
  label: string; planName: string | null; windowLabel: string; status: "ready" | "collecting"
  estimatedTokensPerFullPlan: number | null; uncachedTokensPerFullPlan: number | null; cachedTokensPerFullPlan: number | null
  cacheSharePct: number | null; estimatedUsdPerFullPlan: number | null; costCoverage: PlanCapacityCostCoverage
  totalQuotaDeltaPct: number; totalMatchedTokens: number; matchedDays: number
}

type DayTotals = { total: number; uncached: number; cache: number; usd: number; priced: number; unpriced: number }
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

function collectMachineTokenIndex(group: BotMachineGroup) {
  let inProgressDay: string | null = null
  const byFamilyDay = new Map<string, Map<string, DayTotals>>()
  const getDay = (family: string, day: string): DayTotals => {
    let map = byFamilyDay.get(family)
    if (!map) byFamilyDay.set(family, (map = new Map()))
    let row = map.get(day)
    if (!row) map.set(day, (row = { total: 0, uncached: 0, cache: 0, usd: 0, priced: 0, unpriced: 0 }))
    return row
  }

  for (const bot of group.bots) {
    if (bot.usage?.capability !== "supported") continue
    for (const day of bot.usage.days) {
      if (day.period === "in_progress" && (!inProgressDay || day.day > inProgressDay)) inProgressDay = day.day
      if (day.breakdowns?.length) {
        for (const entry of day.breakdowns) {
          if (entry.metrics.input === null && entry.metrics.output === null && entry.metrics.cache === null) continue
          const uncached = (entry.metrics.input ?? 0) + (entry.metrics.output ?? 0)
          const cache = entry.metrics.cache ?? 0
          const total = uncached + cache
          const target = getDay(canonicalPlanFamily(entry.backendId), day.day)
          target.total += total; target.uncached += uncached; target.cache += cache
          const est = total > 0 ? estimateBreakdownCostUsd(entry) : null
          if (est) { target.usd += est.usd; target.priced += total }
          else target.unpriced += total
        }
      } else {
        const pres = usageDayPresentation(day)
        if (!pres.unavailable && bot.runtime) {
          const target = getDay(canonicalPlanFamily(bot.runtime), day.day)
          target.total += pres.knownTotal; target.uncached += pres.input + pres.output; target.cache += pres.cache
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

  const indexByMachine = new Map<string, ReturnType<typeof collectMachineTokenIndex>>()
  const results: PlanTokenCapacityEstimate[] = []

  for (const { group, family, entry } of candidates) {
    let idx = indexByMachine.get(group.machineId)
    if (!idx) indexByMachine.set(group.machineId, (idx = collectMachineTokenIndex(group)))
    const { obs, planName } = selectPrimaryObservations(entry, idx.inProgressDay)
    const latest = obs.at(-1)
    if (!latest) continue

    const familyDays = idx.byFamilyDay.get(family)
    let deltaPct = 0, total = 0, uncached = 0, cache = 0, usd = 0, priced = 0, unpriced = 0, matchedDays = 0

    for (let i = 1; i < obs.length; i += 1) {
      const prev = obs[i - 1]!
      const curr = obs[i]!
      if (calendarDayKeyDaysAgo(curr.day, 1) !== prev.day) continue
      if (prev.planName && curr.planName && prev.planName !== curr.planName) continue
      if (prev.resetMs !== null && curr.resetMs !== null && Math.abs(curr.resetMs - prev.resetMs) > HOUR_MS) continue
      const dayDelta = curr.usedPercent - prev.usedPercent
      if (!Number.isFinite(dayDelta) || dayDelta < MIN_DAILY_DELTA_PCT) continue
      const dayTokens = familyDays?.get(curr.day)
      if (!dayTokens || dayTokens.total <= 0) continue

      matchedDays += 1
      deltaPct += dayDelta
      total += dayTokens.total
      uncached += dayTokens.uncached
      cache += dayTokens.cache
      usd += dayTokens.usd
      priced += dayTokens.priced
      unpriced += dayTokens.unpriced
    }

    const ready = deltaPct >= MIN_QUOTA_DELTA_PCT && matchedDays >= 1 && total > 0
    const scale = ready ? 100 / deltaPct : 0
    const costCoverage: PlanCapacityCostCoverage = !ready || priced <= 0 ? "none" : unpriced > 0 ? "partial" : "full"
    const totalQuotaDeltaPct = ready
      ? Math.round(deltaPct * 10) / 10
      : Math.min(MIN_QUOTA_DELTA_PCT - 0.1, Math.floor((Math.max(0, deltaPct) + 1e-9) * 10) / 10)

    results.push({
      key: `${group.machineId}:${family}`,
      machineId: group.machineId,
      machineLabel: (familyCounts.get(family) ?? 0) > 1 ? machineName(group.machineId) : null,
      planFamily: family,
      backendId: entry.scope.agentBackendId,
      label: family === "codex" ? compactRuntimeLabel("codex") : family === "cursor" ? runtimeLabel("cursor") : runtimeLabel(entry.scope.agentBackendId),
      planName,
      windowLabel: quotaRowWindowLabel(latest.limit),
      status: ready ? "ready" : "collecting",
      estimatedTokensPerFullPlan: ready ? Math.round(total * scale) : null,
      uncachedTokensPerFullPlan: ready ? Math.round(uncached * scale) : null,
      cachedTokensPerFullPlan: ready ? Math.round(cache * scale) : null,
      cacheSharePct: ready ? computeCacheSharePct(total, cache) : null,
      estimatedUsdPerFullPlan: costCoverage === "none" ? null : usd * scale,
      costCoverage,
      totalQuotaDeltaPct,
      totalMatchedTokens: total,
      matchedDays,
    })
  }

  return results.sort((a, b) =>
    a.status !== b.status
      ? (a.status === "ready" ? -1 : 1)
      : a.status === "ready"
        ? (b.estimatedTokensPerFullPlan! - a.estimatedTokensPerFullPlan!) || a.label.localeCompare(b.label)
        : (b.totalQuotaDeltaPct - a.totalQuotaDeltaPct) || a.label.localeCompare(b.label),
  )
}
