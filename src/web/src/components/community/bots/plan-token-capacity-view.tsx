"use client"

import * as m from "#paraglide/messages"
import { community_bots_plan_capacity_avg_legend } from "#paraglide/messages/community_bots_plan_capacity_avg_legend"
import { community_bots_plan_capacity_based_on } from "#paraglide/messages/community_bots_plan_capacity_based_on"
import { community_bots_plan_capacity_collecting } from "#paraglide/messages/community_bots_plan_capacity_collecting"
import {
  community_bots_plan_capacity_collecting_badge,
} from "#paraglide/messages/community_bots_plan_capacity_collecting_badge"
import {
  community_bots_plan_capacity_compare_agents,
} from "#paraglide/messages/community_bots_plan_capacity_compare_agents"
import { community_bots_plan_capacity_comparing } from "#paraglide/messages/community_bots_plan_capacity_comparing"
import { community_bots_plan_capacity_info_aria } from "#paraglide/messages/community_bots_plan_capacity_info_aria"
import {
  community_bots_plan_capacity_no_pricing_badge,
} from "#paraglide/messages/community_bots_plan_capacity_no_pricing_badge"
import {
  community_bots_plan_capacity_partial_price,
} from "#paraglide/messages/community_bots_plan_capacity_partial_price"
import {
  community_bots_plan_capacity_point_detail,
} from "#paraglide/messages/community_bots_plan_capacity_point_detail"
import {
  community_bots_plan_capacity_pricing_unavailable,
} from "#paraglide/messages/community_bots_plan_capacity_pricing_unavailable"
import { community_bots_plan_capacity_subtitle } from "#paraglide/messages/community_bots_plan_capacity_subtitle"
import { community_bots_plan_capacity_title } from "#paraglide/messages/community_bots_plan_capacity_title"
import { community_bots_plan_capacity_tooltip } from "#paraglide/messages/community_bots_plan_capacity_tooltip"
import { community_bots_token_usage_avg } from "#paraglide/messages/community_bots_token_usage_avg"
import { home_demo_today } from "#paraglide/messages/home_demo_today"
import { getLocale } from "#paraglide/runtime"
import { useId, useMemo, useState } from "react"
import { calendarDayKeyDaysAgo, formatEstimatedUsd } from "@alook/shared"
import { InfoIcon } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import type { BotMachineGroup } from "./bot-list-types"
import { formatUsageDayLabel } from "./bot-token-usage-model"
import {
  estimatePlanTokenCapacities,
  MIN_QUOTA_DELTA_PCT,
  type PlanCapacityDailyPoint,
  type PlanTokenCapacityEstimate,
} from "./plan-token-capacity-model"

const SVG_WIDTH = 1000, SVG_HEIGHT = 100, CHART_PAD = 12, CHART_USABLE = SVG_HEIGHT - CHART_PAD * 2
const GRID_Y_TICKS = [CHART_PAD, SVG_HEIGHT / 2, SVG_HEIGHT - CHART_PAD] as const
const MAX_COMPARE_DAYS = 30, DAY_MS = 86_400_000

type SeriesTone = { text: string; dotBg: string; dotHollow: string; activeBadge: string }
type PlottedPoint = { day: string; point: PlanCapacityDailyPoint; value: number; xPct: number; yPct: number; xSvg: number }
type PlottedSeries = {
  estimate: PlanTokenCapacityEstimate; tone: SeriesTone; cycleUnit: string; avgYPct: number | null
  plottedAll: PlottedPoint[]; segments: PlottedPoint[][]; isolatedDays: Set<string>
}
type DayEntry = { day: string; xSvg: number; items: Array<{ series: PlottedSeries; plotted: PlottedPoint }> }

const SERIES_TONES: readonly SeriesTone[] = [
  { text: "text-primary", dotBg: "bg-primary", dotHollow: "border-primary/70", activeBadge: "border-primary/45 bg-card text-foreground" },
  { text: "text-emerald-600 dark:text-emerald-400", dotBg: "bg-emerald-600 dark:bg-emerald-400", dotHollow: "border-emerald-600/70 dark:border-emerald-400/70", activeBadge: "border-emerald-600/45 bg-card text-foreground dark:border-emerald-400/45" },
  { text: "text-amber-600 dark:text-amber-400", dotBg: "bg-amber-600 dark:bg-amber-400", dotHollow: "border-amber-600/70 dark:border-amber-400/70", activeBadge: "border-amber-600/45 bg-card text-foreground dark:border-amber-400/45" },
  { text: "text-violet-600 dark:text-violet-400", dotBg: "bg-violet-600 dark:bg-violet-400", dotHollow: "border-violet-600/70 dark:border-violet-400/70", activeBadge: "border-violet-600/45 bg-card text-foreground dark:border-violet-400/45" },
  { text: "text-rose-600 dark:text-rose-400", dotBg: "bg-rose-600 dark:bg-rose-400", dotHollow: "border-rose-600/70 dark:border-rose-400/70", activeBadge: "border-rose-600/45 bg-card text-foreground dark:border-rose-400/45" },
]
const PREFERRED_FAMILY_TONE: Readonly<Record<string, number>> = { claude: 0, codex: 1, agy: 2, cursor: 3 }

const isPricedReady = (est: PlanTokenCapacityEstimate) =>
  est.status === "ready" && est.estimatedUsdPerFullPlan !== null
  && est.dailyPoints.some((p) => p.estimatedUsdPerFullPlan !== null && Number.isFinite(p.estimatedUsdPerFullPlan))

const agentDisplayName = (est: PlanTokenCapacityEstimate) =>
  est.machineLabel ? `${est.label} · ${est.machineLabel}` : est.label

const formatPct = (v: number) => {
  const r = Math.round(v * 10) / 10
  return `${Number.isInteger(r) ? r.toFixed(0) : r.toFixed(1)}%`
}

const formatCollectingPct = (v: number) =>
  formatPct(Math.min(MIN_QUOTA_DELTA_PCT - 0.1, Math.floor((Math.max(0, v) + 1e-9) * 10) / 10))

function assignSeriesTones(estimates: readonly PlanTokenCapacityEstimate[]): Map<string, SeriesTone> {
  const used = new Set<number>()
  const map = new Map<string, SeriesTone>()
  for (const est of estimates) {
    const pref = PREFERRED_FAMILY_TONE[est.planFamily]
    let slot = pref !== undefined && !used.has(pref) ? pref : SERIES_TONES.findIndex((_, i) => !used.has(i))
    if (slot === -1) slot = map.size % SERIES_TONES.length
    used.add(slot)
    map.set(est.key, SERIES_TONES[slot]!)
  }
  return map
}

export function formatCycleUnit(windowLabel: string): string {
  const s = windowLabel.replace(/[_-]+/g, " ")
  const days = /\b(\d+)\s*(?:days?|d)\b/i.exec(s)
  if (days) {
    const n = Number(days[1])
    if (n === 7) return "/wk"
    if (n === 30) return "/mo"
    if (n === 1) return "/day"
    if (n > 0) return `/${n}d`
  }
  const weeks = /\b(\d+)\s*(?:weeks?|wks?|w)\b/i.exec(s)
  if (weeks) {
    const n = Number(weeks[1])
    if (n === 1) return "/wk"
    if (n > 0) return `/${n}w`
  }
  const months = /\b(\d+)\s*(?:months?|mos?)\b/i.exec(s)
  if (months) {
    const n = Number(months[1])
    if (n === 1) return "/mo"
    if (n > 0) return `/${n}mo`
  }
  const hours = /\b(\d+)\s*(?:hours?|hrs?|h)\b/i.exec(s)
  if (hours) {
    const n = Number(hours[1])
    if (n === 24) return "/day"
    if (n > 0) return `/${n}h`
  }
  if (/\bweekly\b|\bweek\b/i.test(s)) return "/wk"
  if (/\bmonthly\b|\bmonth\b/i.test(s)) return "/mo"
  if (/\bdaily\b|\bday\b/i.test(s)) return "/day"
  if (/\bhourly\b|\bhour\b/i.test(s)) return "/hr"
  return "/100%"
}

function formatAxisUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0"
  if (usd >= 10) return `$${Math.round(usd).toLocaleString(getLocale())}`
  return usd >= 1 ? `$${Number.isInteger(usd) ? usd.toFixed(0) : usd.toFixed(1)}` : `$${usd.toFixed(2)}`
}

function formatBadgeMetric(est: PlanTokenCapacityEstimate): { text: string; isUsd: boolean } {
  if (est.status === "ready" && est.estimatedUsdPerFullPlan !== null) {
    const partial = est.costCoverage === "partial" ? "+" : ""
    return { text: `~${formatEstimatedUsd(est.estimatedUsdPerFullPlan)}${partial}${formatCycleUnit(est.windowLabel)}`, isUsd: true }
  }
  return {
    text: est.status === "collecting"
      ? community_bots_plan_capacity_collecting_badge()
      : community_bots_plan_capacity_no_pricing_badge(),
    isUsd: false,
  }
}

function computeChartDomain(values: readonly number[]): { min: number; mid: number; max: number } {
  const rawMin = Math.min(...values)
  const rawMax = Math.max(...values)
  if (!Number.isFinite(rawMin) || !Number.isFinite(rawMax) || rawMax <= 0) return { min: 0, mid: 0.5, max: 1 }
  const spread = rawMax - rawMin
  const center = (rawMin + rawMax) / 2
  const isFlat = spread < rawMax * 0.12
  const low = isFlat ? center - Math.max(center * 0.15, 1) : rawMin - spread * 0.08
  const high = isFlat ? center + Math.max(center * 0.15, 1) : rawMax + spread * 0.08
  const rough = Math.max(1e-6, (high - low) / 4)
  const mag = 10 ** Math.floor(Math.log10(rough))
  const norm = rough / mag
  const step = (norm <= 1.5 ? 1 : norm <= 3 ? 2 : norm <= 7 ? 5 : 10) * mag
  const min = Math.max(0, Math.floor(low / step) * step)
  let max = Math.max(min + step * 2, Math.ceil(high / step) * step)
  if (Math.round((max - min) / step) % 2 !== 0) max += step
  return { min, mid: (min + max) / 2, max }
}

const toChartY = (val: number, min: number, max: number) =>
  max <= min ? SVG_HEIGHT / 2 : CHART_PAD + (1 - Math.min(1, Math.max(0, (val - min) / (max - min)))) * CHART_USABLE

const buildLinePath = (seg: readonly PlottedPoint[]) =>
  seg.map((pt, i) => `${i === 0 ? "M" : "L"} ${pt.xSvg.toFixed(2)} ${pt.yPct.toFixed(2)}`).join(" ")

const buildAreaPath = (seg: readonly PlottedPoint[]) =>
  `${buildLinePath(seg)} L ${seg.at(-1)!.xSvg.toFixed(2)} ${SVG_HEIGHT} L ${seg[0]!.xSvg.toFixed(2)} ${SVG_HEIGHT} Z`

function buildChartModel(readyEstimates: readonly PlanTokenCapacityEstimate[], tones: ReadonlyMap<string, SeriesTone>) {
  let minDay: string | null = null, maxDay: string | null = null
  for (const est of readyEstimates) {
    const first = est.dailyPoints[0]?.day, last = est.dailyPoints.at(-1)?.day
    if (first && (!minDay || first < minDay)) minDay = first
    if (last && (!maxDay || last > maxDay)) maxDay = last
  }
  if (!minDay || !maxDay) return null

  const diffDays = Math.round((Date.parse(`${maxDay}T00:00:00.000Z`) - Date.parse(`${minDay}T00:00:00.000Z`)) / DAY_MS)
  const span = Math.min(MAX_COMPARE_DAYS, Math.max(1, (Number.isNaN(diffDays) ? 0 : diffDays) + 1))
  const timelineDays = Array.from({ length: span }, (_, i) => calendarDayKeyDaysAgo(maxDay, span - 1 - i))
  const timelineSet = new Set(timelineDays)

  const validValues = readyEstimates.flatMap((est) => [
    ...est.dailyPoints.flatMap((p) => (timelineSet.has(p.day) && p.estimatedUsdPerFullPlan !== null && Number.isFinite(p.estimatedUsdPerFullPlan) ? [p.estimatedUsdPerFullPlan] : [])),
    ...(est.estimatedUsdPerFullPlan !== null && Number.isFinite(est.estimatedUsdPerFullPlan) ? [est.estimatedUsdPerFullPlan] : []),
  ])
  if (validValues.length === 0) return null

  const domain = computeChartDomain(validValues)
  const count = timelineDays.length
  const dayEntries: DayEntry[] = timelineDays.map((day, i) => ({ day, xSvg: ((i + 0.5) / count) * SVG_WIDTH, items: [] }))

  const seriesList: PlottedSeries[] = readyEstimates.map((est) => {
    const byDay = new Map(est.dailyPoints.map((p) => [p.day, p]))
    const plottedAll: PlottedPoint[] = [], segments: PlottedPoint[][] = []
    let run: PlottedPoint[] = []
    const series: PlottedSeries = {
      estimate: est,
      tone: tones.get(est.key) ?? SERIES_TONES[0]!,
      cycleUnit: formatCycleUnit(est.windowLabel),
      avgYPct: est.estimatedUsdPerFullPlan !== null && Number.isFinite(est.estimatedUsdPerFullPlan) ? toChartY(est.estimatedUsdPerFullPlan, domain.min, domain.max) : null,
      plottedAll, segments, isolatedDays: new Set<string>(),
    }

    for (let i = 0; i < count; i += 1) {
      const day = timelineDays[i]!, point = byDay.get(day), value = point?.estimatedUsdPerFullPlan ?? null
      if (point && value !== null && Number.isFinite(value)) {
        const xPct = ((i + 0.5) / count) * 100
        const pt: PlottedPoint = { day, point, value, xPct, yPct: toChartY(value, domain.min, domain.max), xSvg: (xPct / 100) * SVG_WIDTH }
        plottedAll.push(pt); run.push(pt)
        if (point.quotaDeltaPct !== null && point.spentUsd !== null) dayEntries[i]!.items.push({ series, plotted: pt })
      } else if (run.length > 0) {
        segments.push(run); run = []
      }
    }
    if (run.length > 0) segments.push(run)
    for (const seg of segments) if (seg.length === 1) series.isolatedDays.add(seg[0]!.day)
    return series
  })

  return {
    domain, timelineDays, seriesList, dayEntries,
    dayEntriesByKey: new Map(dayEntries.map((e) => [e.day, e])),
    latestIsToday: readyEstimates.some((est) => est.latestIsToday && est.dailyPoints.at(-1)?.day === maxDay),
  }
}

function formatDayAriaLabel(entry: DayEntry, isMulti: boolean): string {
  const dayLabel = formatUsageDayLabel(entry.day)
  const fmt = (series: PlottedSeries, plotted: PlottedPoint) => {
    const partial = plotted.point.costCoverage === "partial" ? "+" : ""
    return {
      usd: `~${formatEstimatedUsd(plotted.value)}${partial}${series.cycleUnit}`,
      pct: formatPct(plotted.point.quotaDeltaPct!),
      spent: `${formatEstimatedUsd(plotted.point.spentUsd!)}${partial}`,
    }
  }
  if (!isMulti) {
    const f = fmt(entry.items[0]!.series, entry.items[0]!.plotted)
    return m.community_bots_capacity_day_single_aria({
      day: dayLabel,
      usd: f.usd,
      spent: f.spent,
      pct: f.pct,
    })
  }
  const items = entry.items.map(({ series, plotted }) => {
    const f = fmt(series, plotted)
    return m.community_bots_capacity_day_multi_item({
      name: agentDisplayName(series.estimate),
      usd: f.usd,
      pct: f.pct,
    })
  }).join(", ")
  return m.community_bots_capacity_day_multi_aria({ day: dayLabel, items })
}

function DashedLegend({ label, mono = false }: { label: string; mono?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      <svg aria-hidden="true" width="14" height="2" viewBox="0 0 14 2" className="shrink-0">
        <line x1="0" y1="1" x2="14" y2="1" stroke="var(--muted-foreground)" strokeOpacity={0.65} strokeWidth={1.5} strokeDasharray="3 3" />
      </svg>
      <span className={cn("whitespace-nowrap", mono && "font-mono tabular-nums")}>{label}</span>
    </span>
  )
}

function PlanCapacityNonReadyPanel({ estimates, tones }: { estimates: readonly PlanTokenCapacityEstimate[]; tones: ReadonlyMap<string, SeriesTone> }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {estimates.map((est) => {
        const tone = tones.get(est.key) ?? SERIES_TONES[0]!
        const progressPct = Math.min(99, Math.floor((Math.max(0, est.totalQuotaDeltaPct) / MIN_QUOTA_DELTA_PCT) * 100))
        return (
          <div key={est.key} data-testid={tid.botPlanCapacityRow(est.key)} className="flex min-w-0 flex-col gap-2">
            {estimates.length > 1 && (
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
                <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", tone.dotBg)} />
                <span className="font-medium text-foreground">{agentDisplayName(est)}</span>
                <Badge variant="outline" className="font-normal text-muted-foreground">
                  {est.status === "collecting"
                    ? community_bots_plan_capacity_collecting_badge()
                    : community_bots_plan_capacity_no_pricing_badge()}
                </Badge>
              </div>
            )}
            {est.status === "collecting" ? (
              <div className="flex min-w-0 flex-col gap-1.5">
                <div aria-hidden="true" className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted/60">
                  {progressPct > 0 && <div className={cn("h-full rounded-full opacity-65", tone.dotBg)} style={{ width: `${progressPct}%` }} />}
                </div>
                <span className="text-xs text-muted-foreground">
                  {community_bots_plan_capacity_collecting({
                    pct: formatCollectingPct(est.totalQuotaDeltaPct),
                    minPct: MIN_QUOTA_DELTA_PCT,
                  })}
                </span>
              </div>
            ) : (
              <span className="text-xs text-muted-foreground">
                {community_bots_plan_capacity_pricing_unavailable()}
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}

function PlanCapacityReadout({ readyEstimates, activeEntry }: { readyEstimates: readonly PlanTokenCapacityEstimate[]; activeEntry: DayEntry | null }) {
  const isMulti = readyEstimates.length >= 2
  const single = readyEstimates[0]!
  const singleAvgLabel = single.estimatedUsdPerFullPlan !== null ? formatBadgeMetric(single).text : null

  return (
    <div aria-live="polite" data-testid={tid.botPlanCapacityMeta} className="flex min-h-10 flex-wrap items-center justify-between gap-x-4 gap-y-0.5 text-xs leading-5 text-muted-foreground sm:min-h-5">
      {activeEntry ? (
        <div className={cn("flex flex-wrap items-center gap-y-0.5", isMulti ? "gap-x-3" : "gap-x-1.5")}>
          <span className="font-medium text-foreground">{formatUsageDayLabel(activeEntry.day)}</span>
          {activeEntry.items.map(({ series, plotted }) => {
            const partial = plotted.point.costCoverage === "partial" ? "+" : ""
            const usdLabel = `~${formatEstimatedUsd(plotted.value)}${partial}${series.cycleUnit}`
            const pctLabel = formatPct(plotted.point.quotaDeltaPct!)
            return isMulti ? (
              <span key={series.estimate.key} className="inline-flex items-center gap-1">
                <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", series.tone.dotBg)} />
                <span>{agentDisplayName(series.estimate)}</span>
                <span className="font-mono font-medium tabular-nums text-foreground">{usdLabel}</span>
                <span className="font-mono tabular-nums">({pctLabel})</span>
              </span>
            ) : (
              <span key={series.estimate.key} className="contents">
                <span aria-hidden="true">·</span>
                <span className="font-mono font-medium tabular-nums text-foreground">{usdLabel}</span>
                <span className="tabular-nums">
                  {community_bots_plan_capacity_point_detail({
                    spent: formatEstimatedUsd(plotted.point.spentUsd!),
                    partial,
                    pct: pctLabel,
                  })}
                </span>
              </span>
            )
          })}
        </div>
      ) : isMulti ? (
        <>
          <span className="tabular-nums">
            {community_bots_plan_capacity_comparing({ count: readyEstimates.length })}
          </span>
          <DashedLegend label={community_bots_plan_capacity_avg_legend()} />
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span className="tabular-nums">
              {community_bots_plan_capacity_based_on({
                days: single.matchedDays,
                pct: Math.round(single.totalQuotaDeltaPct),
              })}
            </span>
            {single.costCoverage === "partial" && (
              <>
                <span aria-hidden="true">·</span>
                <span>{community_bots_plan_capacity_partial_price()}</span>
              </>
            )}
          </div>
          {singleAvgLabel && <DashedLegend label={`${community_bots_token_usage_avg()} ${singleAvgLabel}`} mono />}
        </>
      )}
    </div>
  )
}

function PlanCapacityComparisonPanel({
  readyEstimates,
  nonReadyEstimates,
  tones,
}: {
  readyEstimates: readonly PlanTokenCapacityEstimate[]
  nonReadyEstimates: readonly PlanTokenCapacityEstimate[]
  tones: ReadonlyMap<string, SeriesTone>
}) {
  const gradientId = useId()
  const hoverCapable = useHoverCapable()
  const [hoveredDay, setHoveredDay] = useState<string | null>(null)
  const [focusedDay, setFocusedDay] = useState<string | null>(null)
  const [lockedDay, setLockedDay] = useState<string | null>(null)

  const chart = useMemo(() => buildChartModel(readyEstimates, tones), [readyEstimates, tones])
  const isMulti = readyEstimates.length >= 2
  const single = readyEstimates[0]!
  const singleSeries = chart && chart.seriesList.length === 1 ? chart.seriesList[0]! : null

  const activeDay = hoveredDay ?? focusedDay ?? lockedDay
  const activeCandidate = activeDay && chart ? chart.dayEntriesByKey.get(activeDay) ?? null : null
  const activeEntry = activeCandidate && activeCandidate.items.length > 0 ? activeCandidate : null
  const firstDay = chart?.timelineDays[0] ?? null
  const lastDay = chart?.timelineDays.at(-1) ?? null
  const chartAriaLabel = isMulti
    ? m.community_bots_capacity_chart_multi_aria({
        names: readyEstimates.map(agentDisplayName).join(", "),
      })
    : m.community_bots_capacity_chart_single_aria({
        name: single.label,
        avg: formatBadgeMetric(single).text,
      })

  return (
    <div className="flex min-w-0 flex-col gap-2.5">
      <PlanCapacityReadout readyEstimates={readyEstimates} activeEntry={activeEntry} />

      {chart && (
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex min-w-0 items-stretch gap-2">
            <div aria-hidden="true" className="relative h-32 w-12 shrink-0 select-none text-right font-mono text-xs leading-none tabular-nums text-muted-foreground">
              {([chart.domain.max, chart.domain.mid, chart.domain.min] as const).map((tick, idx) => (
                <span key={GRID_Y_TICKS[idx]} className="absolute right-0 -translate-y-1/2" style={{ top: `${GRID_Y_TICKS[idx]}%` }}>{formatAxisUsd(tick)}</span>
              ))}
            </div>

            <div role="group" aria-label={chartAriaLabel} onMouseLeave={() => setHoveredDay(null)} className="relative h-32 min-w-0 flex-1 border-b border-border/70">
              <svg aria-hidden="true" viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`} preserveAspectRatio="none" className="pointer-events-none absolute inset-0 size-full overflow-visible">
                {singleSeries && (
                  <defs>
                    <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1" className={singleSeries.tone.text}>
                      <stop offset="0%" stopColor="currentColor" stopOpacity={0.18} />
                      <stop offset="100%" stopColor="currentColor" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                )}

                <g className="opacity-65">
                  {GRID_Y_TICKS.map((y) => (
                    <line key={y} x1={0} x2={SVG_WIDTH} y1={y} y2={y} stroke="var(--border)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
                  ))}
                </g>

                {chart.seriesList.map((series) => (
                  <g key={series.estimate.key} className={series.tone.text}>
                    {series.avgYPct !== null && (
                      <line x1={0} x2={SVG_WIDTH} y1={series.avgYPct} y2={series.avgYPct} stroke="currentColor" strokeOpacity={0.45} strokeWidth={1.2} strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />
                    )}
                    {series.segments.map((seg) => seg.length >= 2 && (
                      <g key={`${series.estimate.key}:${seg[0]!.day}`}>
                        {!isMulti && <path d={buildAreaPath(seg)} fill={`url(#${gradientId})`} />}
                        <path d={buildLinePath(seg)} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
                      </g>
                    ))}
                  </g>
                ))}

                {activeEntry && (
                  <line
                    x1={activeEntry.xSvg}
                    x2={activeEntry.xSvg}
                    y1={0}
                    y2={SVG_HEIGHT}
                    className={singleSeries ? singleSeries.tone.text : undefined}
                    stroke={singleSeries ? "currentColor" : "var(--muted-foreground)"}
                    strokeOpacity={0.42}
                    strokeWidth={1}
                    vectorEffect="non-scaling-stroke"
                  />
                )}
              </svg>

              <div aria-hidden="true" className="pointer-events-none absolute inset-0">
                {chart.seriesList.map((series) =>
                  series.plottedAll.map((pt) => {
                    const isActive = activeEntry?.day === pt.day
                    return (
                      <span
                        key={`${series.estimate.key}:${pt.day}`}
                        className={cn(
                          "absolute -translate-x-1/2 -translate-y-1/2 rounded-full transition-opacity duration-150 motion-reduce:transition-none",
                          series.tone.dotBg,
                          isActive ? "z-10 size-2.5 ring-2 ring-card sm:size-3" : series.plottedAll.length <= 4 || series.isolatedDays.has(pt.day) ? "size-2 ring-1 ring-card" : "size-1.5 ring-1 ring-card sm:size-2",
                          activeEntry !== null && !isActive && "opacity-45",
                        )}
                        style={{ left: `${pt.xPct}%`, top: `${pt.yPct}%` }}
                      />
                    )
                  }),
                )}
              </div>

              <div className="relative z-10 flex size-full">
                {chart.dayEntries.map((entry) =>
                  entry.items.length === 0 ? (
                    <span key={entry.day} aria-hidden="true" onMouseEnter={() => { if (hoverCapable) setHoveredDay(null) }} className="h-full min-w-0 flex-1" />
                  ) : (
                    <button
                      key={entry.day}
                      type="button"
                      data-testid={tid.botPlanCapacityDay(entry.day)}
                      aria-label={formatDayAriaLabel(entry, isMulti)}
                      aria-pressed={lockedDay === entry.day}
                      onMouseEnter={() => { if (hoverCapable) setHoveredDay(entry.day) }}
                      onFocus={() => setFocusedDay(entry.day)}
                      onBlur={() => setFocusedDay((prev) => (prev === entry.day ? null : prev))}
                      onClick={() => {
                        const unlocking = lockedDay === entry.day
                        setLockedDay(unlocking ? null : entry.day)
                        if (unlocking) { setHoveredDay(null); setFocusedDay(null) }
                      }}
                      className="h-full min-w-0 flex-1 cursor-pointer rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    />
                  ),
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 pl-14 text-xs leading-tight text-muted-foreground">
            <span>{firstDay ? formatUsageDayLabel(firstDay) : ""}</span>
            <span>{lastDay ? (chart.latestIsToday ? home_demo_today() : formatUsageDayLabel(lastDay)) : ""}</span>
          </div>
        </div>
      )}

      {nonReadyEstimates.length > 0 && (
        <div className="flex min-w-0 flex-col gap-1">
          {nonReadyEstimates.map((est) => (
            <div key={est.key} data-testid={tid.botPlanCapacityRow(est.key)} className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
              <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", (tones.get(est.key) ?? SERIES_TONES[0]!).dotBg)} />
              <span className="font-medium text-foreground">{agentDisplayName(est)}</span>
              <span aria-hidden="true">·</span>
              <span>
                {est.status === "collecting"
                  ? community_bots_plan_capacity_collecting({
                      pct: formatCollectingPct(est.totalQuotaDeltaPct),
                      minPct: MIN_QUOTA_DELTA_PCT,
                    })
                  : community_bots_plan_capacity_pricing_unavailable()}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function PlanTokenCapacityCard({
  groups,
  machineName,
  estimates: providedEstimates,
}: {
  groups?: readonly BotMachineGroup[]
  machineName?: (machineId: string) => string
  estimates?: readonly PlanTokenCapacityEstimate[]
}) {
  const computed = useMemo(
    () => (providedEstimates ? providedEstimates : groups && machineName ? estimatePlanTokenCapacities(groups, machineName) : []),
    [providedEstimates, groups, machineName],
  )
  const [customKeys, setCustomKeys] = useState<readonly string[] | null>(null)
  const tones = useMemo(() => assignSeriesTones(computed), [computed])

  const { selectedKeys, selectedSet, selectedReady, selectedNonReady } = useMemo(() => {
    if (computed.length === 0) {
      return {
        selectedKeys: [] as string[],
        selectedSet: new Set<string>(),
        selectedReady: [] as PlanTokenCapacityEstimate[],
        selectedNonReady: [] as PlanTokenCapacityEstimate[],
      }
    }
    const available = new Set(computed.map((e) => e.key))
    const validCustom = customKeys?.filter((k) => available.has(k)) ?? []
    const defaultReady = computed.filter(isPricedReady).map((e) => e.key)
    const keys = validCustom.length > 0 ? validCustom : (defaultReady.length > 0 ? defaultReady : [computed[0]!.key])
    const set = new Set(keys)
    const chosen = computed.filter((e) => set.has(e.key))
    return {
      selectedKeys: keys,
      selectedSet: set,
      selectedReady: chosen.filter(isPricedReady),
      selectedNonReady: chosen.filter((e) => !isPricedReady(e)),
    }
  }, [computed, customKeys])

  if (computed.length === 0) return null

  const toggleAgent = (key: string) => {
    if (selectedSet.has(key)) {
      if (selectedKeys.length > 1) setCustomKeys(selectedKeys.filter((k) => k !== key))
    } else {
      setCustomKeys([...selectedKeys, key])
    }
  }

  return (
    <Card data-shell="cassette" data-testid={tid.botPlanCapacity} className="flex flex-col gap-3 p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="text-balance text-base font-semibold leading-snug tracking-tight text-foreground">
            {community_bots_plan_capacity_title()}
          </h2>
          <span className="text-xs text-muted-foreground">
            {community_bots_plan_capacity_subtitle()}
          </span>
        </div>
        <TooltipProvider delay={120}>
          <Tooltip>
            <TooltipTrigger
              delay={80}
              render={
                <button
                  type="button"
                  aria-label={community_bots_plan_capacity_info_aria()}
                  className={
                    "grid size-11 shrink-0 place-items-center rounded-md text-muted-foreground "
                    + "transition-colors hover:bg-accent hover:text-foreground "
                    + "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:size-7"
                  }
                />
              }
            >
              <InfoIcon aria-hidden="true" className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={6} className="max-w-72 text-xs">
              {community_bots_plan_capacity_tooltip()}
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>

      <div
        role="group"
        aria-label={community_bots_plan_capacity_compare_agents()}
        data-testid={tid.botPlanCapacitySwitcher}
        className="flex min-w-0 flex-wrap items-center gap-2"
      >
        {computed.map((est) => {
          const isSelected = selectedSet.has(est.key)
          const tone = tones.get(est.key) ?? SERIES_TONES[0]!
          const metric = formatBadgeMetric(est)
          return (
            <button
              key={est.key}
              type="button"
              aria-pressed={isSelected}
              data-testid={tid.botPlanCapacityAgent(est.key)}
              onClick={() => toggleAgent(est.key)}
              className={cn(
                "inline-flex min-h-9 max-w-full cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none sm:min-h-8 sm:px-3",
                isSelected ? cn(tone.activeBadge, "shadow-2xs") : "border-dashed border-border bg-transparent text-muted-foreground hover:border-border hover:bg-accent/50 hover:text-foreground",
              )}
            >
              <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", isSelected ? tone.dotBg : cn("border bg-transparent", tone.dotHollow))} />
              <ProviderLogo provider={est.backendId} className="size-3.5 shrink-0" />
              <span className={cn("truncate", isSelected && "font-medium")}>{agentDisplayName(est)}</span>
              {est.planName && <span className="shrink-0 text-muted-foreground">{est.planName}</span>}
              <span className={cn("shrink-0 whitespace-nowrap font-mono tabular-nums", metric.isUsd ? (isSelected ? "font-semibold text-foreground" : "font-medium text-muted-foreground") : "font-sans text-muted-foreground")}>
                {metric.text}
              </span>
            </button>
          )
        })}
      </div>

      {selectedReady.length > 0 ? (
        <PlanCapacityComparisonPanel key={selectedReady.map((e) => e.key).join(",")} readyEstimates={selectedReady} nonReadyEstimates={selectedNonReady} tones={tones} />
      ) : (
        <PlanCapacityNonReadyPanel estimates={selectedNonReady} tones={tones} />
      )}
    </Card>
  )
}
