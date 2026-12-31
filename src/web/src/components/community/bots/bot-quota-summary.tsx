"use client"

import * as m from "#paraglide/messages"
import {
  community_bots_quota_daily_remaining_aria,
} from "#paraglide/messages/community_bots_quota_daily_remaining_aria"
import { community_bots_quota_history_label } from "#paraglide/messages/community_bots_quota_history_label"
import { community_bots_quota_no_data } from "#paraglide/messages/community_bots_quota_no_data"
import { community_bots_quota_no_usage_day } from "#paraglide/messages/community_bots_quota_no_usage_day"
import { community_bots_quota_outdated } from "#paraglide/messages/community_bots_quota_outdated"
import { community_bots_quota_percent_left } from "#paraglide/messages/community_bots_quota_percent_left"
import { community_bots_quota_title } from "#paraglide/messages/community_bots_quota_title"
import { community_bots_quota_unavailable } from "#paraglide/messages/community_bots_quota_unavailable"
import { community_bots_quota_updated_ago } from "#paraglide/messages/community_bots_quota_updated_ago"
import {
  community_shell_rail_active_sessions_title,
} from "#paraglide/messages/community_shell_rail_active_sessions_title"
import { pricing_action_unavailable } from "#paraglide/messages/pricing_action_unavailable"
import { getLocale } from "#paraglide/runtime"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { ChevronRight, Gauge } from "@/components/icons/lucide"
import {
  calendarDayKeyDaysAgo,
  DAILY_QUOTA_HISTORY_WINDOW_DAYS,
  type DailyQuotaHistoryEntry,
  type QuotaLimit,
} from "@alook/shared"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Badge } from "@/components/ui/badge"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import {
  backendLabel,
  modelIdentity,
  productIdentity,
  quotaBucketIdentity,
  remainingPercent,
  resetLabel,
  selectMostConstrainedLimit,
  selectPrimaryPoolLimits,
} from "@/lib/community/bots/quota-helpers"
import { QuotaRing } from "./quota-ring"
import { timeAgo } from "@/lib/time"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import type { MachineBackendQuota } from "@/hooks/community/use-machines"

const resetFormatters = new Map<string, Intl.DateTimeFormat>()
const dayLabelFormatters = new Map<string, Intl.DateTimeFormat>()
const observedTimeFormatters = new Map<string, Intl.DateTimeFormat>()

function getCachedDateFmt(
  cache: Map<string, Intl.DateTimeFormat>,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const locale = getLocale()
  let formatter = cache.get(locale)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options)
    cache.set(locale, formatter)
  }
  return formatter
}

export {
  quotaBucketIdentity,
  remainingPercent,
  resetLabel,
  selectMostConstrainedLimit,
  selectPrimaryPoolLimits,
}

function percentLabel(limit: QuotaLimit): string {
  return community_bots_quota_percent_left({ percent: remainingPercent(limit) })
}

function dailyHistoryWindowPriority(limit: QuotaLimit): number {
  const window = limit.bucket.window
  if (window.kind === "calendar") return 2
  if (window.kind === "rolling") return window.durationSeconds >= 86_400 ? 2 : 1
  if ((window.durationSeconds ?? 0) >= 86_400) return 2
  return /week|month|7d|30d|daily|day/i.test(`${window.id} ${window.displayName}`) ? 2 : 1
}

function selectPrimaryDailyQuotaLimit(limits: QuotaLimit[]): QuotaLimit | null {
  const scoped = selectPrimaryPoolLimits(limits)
  if (scoped.length === 0) return null
  return scoped.toSorted((a, b) => {
    const priorityDiff = dailyHistoryWindowPriority(b) - dailyHistoryWindowPriority(a)
    if (priorityDiff !== 0) return priorityDiff
    const remainingDiff = remainingPercent(a) - remainingPercent(b)
    if (remainingDiff !== 0) return remainingDiff
    return quotaBucketIdentity(a).localeCompare(quotaBucketIdentity(b))
  })[0] ?? null
}

function productLabel(limit: QuotaLimit): string {
  return limit.bucket.product.displayName
}

function modelLabel(limit: QuotaLimit): string | null {
  const model = limit.bucket.model
  if (model.kind === "not_applicable") return null
  return model.kind === "unknown" ? m.community_bots_quota_model_unavailable() : model.id
}

export function quotaRowWindowLabel(limit: QuotaLimit): string {
  const raw = limit.bucket.window.displayName.trim()
  if (/^five\s+hour\s+limit(?:\s+remaining)?$/i.test(raw)) {
    return m.community_bots_quota_window_5h()
  }
  const periodLimit = /^(weekly|daily|monthly|session)\s+limit(?:\s+remaining)?$/i.exec(raw)
  if (periodLimit) {
    const period = periodLimit[1]!.toLowerCase()
    if (period === "weekly") return m.community_bots_quota_window_weekly()
    if (period === "daily") return m.community_bots_quota_window_daily()
    if (period === "monthly") return m.community_bots_quota_window_monthly()
    return m.community_bots_quota_window_session()
  }
  return raw.replace(/\s+remaining$/i, "").trim() || raw
}

function quotaWindowShortLabel(limit: QuotaLimit): string {
  return limit.bucket.window.displayName
    .replace(/\s+limit\s+remaining$/i, "")
    .replace(/\s+remaining$/i, "")
    .trim() || limit.bucket.window.displayName
}

function quotaLimitCompactLabel(limit: QuotaLimit): string {
  const win = quotaWindowShortLabel(limit)
  const model = modelLabel(limit)
  return model ? `${model} · ${win}` : win
}

function resetExactLabel(limit: QuotaLimit): string | undefined {
  if (!limit.resetsAt) return undefined
  const parsed = new Date(limit.resetsAt)
  if (Number.isNaN(parsed.getTime())) return undefined
  const when = getCachedDateFmt(resetFormatters, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(parsed)
  return m.community_bots_quota_resets_at({ when })
}

function formatDayShort(day: string): string {
  const parsed = new Date(`${day}T12:00:00Z`)
  if (Number.isNaN(parsed.getTime())) return day
  return getCachedDateFmt(dayLabelFormatters, { month: "short", day: "numeric" }).format(parsed)
}

function formatObservedClock(observedAt: string | null | undefined): string | null {
  if (!observedAt) return null
  const parsed = new Date(observedAt)
  if (Number.isNaN(parsed.getTime())) return null
  return getCachedDateFmt(observedTimeFormatters, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(parsed)
}

function quotaToneTextClass(remainingPct: number): string {
  if (remainingPct <= 10) return "text-destructive"
  if (remainingPct <= 25) return "text-warning"
  return "text-foreground"
}

function quotaToneBarClass(remainingPct: number, isSelected: boolean): string {
  if (remainingPct <= 10) return isSelected ? "bg-destructive" : "bg-destructive/85"
  if (remainingPct <= 25) return isSelected ? "bg-warning" : "bg-warning/85"
  return isSelected ? "bg-primary" : "bg-primary/70 group-hover:bg-primary/90"
}

type QuotaGroup = {
  key: string
  product: string
  model: string | null
  limits: QuotaLimit[]
}

export function groupQuotaLimits(limits: QuotaLimit[]): QuotaGroup[] {
  const groups = new Map<string, QuotaGroup>()
  for (const limit of limits) {
    const key = `${productIdentity(limit)}\u0000${modelIdentity(limit)}`
    const current = groups.get(key)
    if (current) current.limits.push(limit)
    else groups.set(key, {
      key,
      product: productLabel(limit),
      model: modelLabel(limit),
      limits: [limit],
    })
  }
  return [...groups.values()]
}

function hasQuotaLimits(entry: MachineBackendQuota): boolean {
  return (
    entry.capability === "supported"
    && (entry.snapshot.status === "available" || entry.snapshot.status === "stale")
    && entry.snapshot.limits.length > 0
  )
}

function quotaPlaceholder(entries: MachineBackendQuota[] | undefined): string | null {
  if (entries?.some(hasQuotaLimits)) return null
  if (!entries?.length) return community_bots_quota_unavailable()
  if (entries.some((entry) => entry.capability === "supported" && entry.snapshot.status === "pending")) {
    return m.community_bots_quota_checking()
  }
  if (entries.every((entry) => entry.capability === "unsupported")) {
    return m.community_bots_quota_not_supported()
  }
  return community_bots_quota_unavailable()
}

function backendPlaceholder(entry: MachineBackendQuota): string {
  if (entry.capability === "unsupported") return m.community_bots_quota_backend_not_supported()
  if (entry.capability === "supported" && entry.snapshot.status === "pending") {
    return m.community_settings_computer_use_checking()
  }
  return pricing_action_unavailable()
}

type BackendQuotaSummary = {
  entry: MachineBackendQuota
  limit: QuotaLimit
}

export function summarizeQuotaEntries(entries: MachineBackendQuota[]): BackendQuotaSummary[] {
  return entries
    .filter(hasQuotaLimits)
    .toSorted((a, b) => a.scope.agentBackendId.localeCompare(b.scope.agentBackendId))
    .flatMap((entry) => {
      if (entry.snapshot.status !== "available" && entry.snapshot.status !== "stale") return []
      const limit = selectMostConstrainedLimit(selectPrimaryPoolLimits(entry.snapshot.limits))
      return limit ? [{ entry, limit }] : []
    })
}

export function sortQuotaEntries(entries: MachineBackendQuota[]): MachineBackendQuota[] {
  return entries.toSorted((a, b) => {
    const dataRank = Number(hasQuotaLimits(b)) - Number(hasQuotaLimits(a))
    if (dataRank !== 0) return dataRank
    return a.scope.agentBackendId.localeCompare(b.scope.agentBackendId)
  })
}

type QuotaHistoryPoint = {
  day: string
  entry: DailyQuotaHistoryEntry | null
  primaryLimit: QuotaLimit | null
  primaryRemainingPct: number | null
}

function buildQuotaHistoryPoints(history: readonly DailyQuotaHistoryEntry[] | undefined): QuotaHistoryPoint[] {
  if (!history || history.length === 0) return []
  const sorted = history.toSorted((a, b) => a.day.localeCompare(b.day))
  const anchorDay = sorted.at(-1)!.day
  const byDay = new Map(sorted.map((item) => [item.day, item]))
  return Array.from({ length: DAILY_QUOTA_HISTORY_WINDOW_DAYS }, (_, idx) => {
    const day = calendarDayKeyDaysAgo(anchorDay, DAILY_QUOTA_HISTORY_WINDOW_DAYS - 1 - idx)
    const entry = byDay.get(day) ?? null
    const primaryLimit = entry ? selectPrimaryDailyQuotaLimit(entry.limits) : null
    return {
      day,
      entry,
      primaryLimit,
      primaryRemainingPct: primaryLimit ? remainingPercent(primaryLimit) : null,
    }
  })
}

function QuotaHistoryBarStrip({
  backendId,
  label,
  points,
  selectedDay,
  onSelectDay,
}: {
  backendId: string
  label: string
  points: QuotaHistoryPoint[]
  selectedDay: string | null
  onSelectDay: (day: string | null) => void
}) {
  if (points.length === 0) return null
  const firstDay = points[0]?.day
  const lastDay = points.at(-1)?.day

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <TooltipProvider delay={120}>
        <div
          role="group"
          aria-label={community_bots_quota_daily_remaining_aria({ label })}
          className="flex h-10 w-full items-end gap-0.5 border-b border-border/60 pb-1"
        >
          {points.map((point) => {
            const isSelected = selectedDay === point.day
            const hasSelection = selectedDay !== null
            const pct = point.primaryRemainingPct
            const barHeight = pct !== null ? Math.max(10, Math.round(pct)) : 0
            const observed = formatObservedClock(point.entry?.observedAt)
            const dayLabel = formatDayShort(point.day)
            const ariaLabel = pct !== null
              ? m.community_bots_quota_day_left_aria({ day: dayLabel, pct })
              : m.community_bots_quota_day_no_data_aria({ day: dayLabel })

            return (
              <Tooltip key={point.day}>
                <TooltipTrigger
                  delay={80}
                  closeOnClick={false}
                  render={
                    <button
                      type="button"
                      aria-label={ariaLabel}
                      aria-pressed={isSelected}
                      onClick={() => onSelectDay(isSelected ? null : point.day)}
                      className={cn(
                        "group relative flex h-full min-w-0 flex-1 flex-col justify-end rounded-t-xs px-px outline-none transition-opacity motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring",
                        hasSelection
                          ? isSelected
                            ? "opacity-100"
                            : "opacity-45 hover:opacity-85"
                          : "opacity-90 hover:opacity-100",
                      )}
                    />
                  }
                >
                  {pct !== null ? (
                    <span className="flex h-full w-full flex-col justify-end overflow-hidden rounded-t-xs bg-foreground/8">
                      <span
                        className={cn(
                          "w-full rounded-t-xs transition-colors motion-reduce:transition-none",
                          quotaToneBarClass(pct, isSelected),
                        )}
                        style={{ height: `${barHeight}%` }}
                      />
                    </span>
                  ) : (
                    <span className="h-0.5 w-full rounded-full bg-muted-foreground/25" />
                  )}
                  {isSelected && (
                    <span aria-hidden className="pointer-events-none absolute inset-x-0.5 -bottom-1 h-0.5 rounded-full bg-foreground" />
                  )}
                </TooltipTrigger>
                <TooltipContent side="top" sideOffset={6} className="max-w-72">
                  <div className="flex flex-col gap-1 text-xs">
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="font-medium">
                        {observed ? `${formatDayShort(point.day)} · ${observed}` : formatDayShort(point.day)}
                      </span>
                      {point.entry?.planName && <span className="opacity-75">{point.entry.planName}</span>}
                    </div>
                    {!point.entry || point.entry.limits.length === 0 ? (
                      <span className="opacity-75">{community_bots_quota_no_data()}</span>
                    ) : (
                      <div className="flex flex-col gap-0.5 opacity-90">
                        {point.entry.limits.map((limit, idx) => (
                          <div key={`${backendId}-tip-${limit.bucket.limitId}-${idx}`} className="flex items-baseline justify-between gap-3">
                            <span className="truncate opacity-85">{quotaLimitCompactLabel(limit)}</span>
                            <span className="shrink-0 font-mono tabular-nums">{percentLabel(limit)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </TooltipContent>
              </Tooltip>
            )
          })}
        </div>
      </TooltipProvider>

      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{firstDay ? formatDayShort(firstDay) : ""}</span>
        <span>{lastDay ? formatDayShort(lastDay) : ""}</span>
      </div>
    </div>
  )
}

export function MachineQuotaCard({
  entry,
  selectedDay = null,
  onSelectDay,
  hideHistory = false,
  headlineLimitOverride,
}: {
  entry: MachineBackendQuota
  selectedDay?: string | null
  onSelectDay?: (day: string | null) => void
  hideHistory?: boolean
  headlineLimitOverride?: QuotaLimit
}) {
  const backendId = entry.scope.agentBackendId
  const label = backendLabel(backendId)
  const snapshot = entry.snapshot
  const isAvailable = entry.capability === "supported"
    && (snapshot.status === "available" || snapshot.status === "stale")
  const historyPoints = !hideHistory && entry.capability === "supported" ? buildQuotaHistoryPoints(entry.dailyHistory) : []
  const hasHistory = historyPoints.some((point) => point.primaryRemainingPct !== null)
  const selectedPoint = selectedDay
    ? historyPoints.find((point) => point.day === selectedDay) ?? null
    : null

  if (!isAvailable || snapshot.limits.length === 0) {
    return (
      <section
        data-quota-backend={backendId}
        className="flex min-w-0 flex-col gap-2 rounded-xl bg-secondary/35 p-3"
      >
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="grid size-6 shrink-0 place-items-center rounded-md bg-secondary text-foreground">
              <ProviderLogo provider={backendId} className="size-3.5" />
            </span>
            <span title={label} className="truncate text-sm font-medium text-foreground">
              {label}
            </span>
          </div>
          <span className="shrink-0 text-xs text-muted-foreground">
            {isAvailable ? pricing_action_unavailable() : backendPlaceholder(entry)}
          </span>
        </div>
        {hasHistory && onSelectDay && (
          <QuotaHistoryBarStrip
            backendId={backendId}
            label={label}
            points={historyPoints}
            selectedDay={selectedDay}
            onSelectDay={onSelectDay}
          />
        )}
      </section>
    )
  }

  const primaryLiveLimit = headlineLimitOverride ?? selectPrimaryDailyQuotaLimit(snapshot.limits)
  const headlineLimit = selectedPoint ? selectedPoint.primaryLimit : primaryLiveLimit
  const headlinePct = headlineLimit ? remainingPercent(headlineLimit) : null
  const primaryWindow = primaryLiveLimit ? quotaWindowShortLabel(primaryLiveLimit) : null
  const selectedClock = formatObservedClock(selectedPoint?.entry?.observedAt)
  const groups = groupQuotaLimits(snapshot.limits).map((group) => ({
    ...group,
    limits: group.limits.toSorted((a, b) => dailyHistoryWindowPriority(b) - dailyHistoryWindowPriority(a)),
  }))
  const primaryModel = primaryLiveLimit ? modelLabel(primaryLiveLimit) : null
  const primarySubtitle = primaryLiveLimit
    ? (groups.length > 1 && primaryModel ? `${primaryWindow} · ${primaryModel}` : primaryWindow)
    : null

  return (
    <section
      data-quota-backend={backendId}
      className="flex min-w-0 flex-col gap-2.5 rounded-xl bg-secondary/35 p-3"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="grid size-6 shrink-0 place-items-center rounded-md bg-secondary text-foreground">
              <ProviderLogo provider={backendId} className="size-3.5" />
            </span>
            <span title={label} className="truncate text-sm font-medium text-foreground">
              {label}
            </span>
            {snapshot.planName && (
              <Badge variant="secondary" className="shrink-0">
                {snapshot.planName}
              </Badge>
            )}
            {snapshot.status === "stale" && (
              <span className="shrink-0 text-xs font-medium text-warning">
                {community_bots_quota_outdated()}
              </span>
            )}
          </div>

          <div className="shrink-0 text-right">
            {headlinePct !== null ? (
              <span className={cn("font-mono text-sm font-semibold tabular-nums", quotaToneTextClass(headlinePct))}>
                {community_bots_quota_percent_left({ percent: headlinePct })}
              </span>
            ) : (
              <span className="text-xs text-muted-foreground">{community_bots_quota_no_data()}</span>
            )}
          </div>
        </div>

        <div className="flex min-w-0 items-baseline justify-between gap-2 pl-8 text-xs text-muted-foreground">
          <span
            title={selectedPoint ? undefined : (primarySubtitle ?? undefined)}
            className="truncate"
          >
            {selectedPoint
              ? `${formatDayShort(selectedPoint.day)}${selectedClock ? ` · ${selectedClock}` : ""}`
              : (primarySubtitle ?? "")}
          </span>
          {selectedPoint ? (
            <button
              type="button"
              onClick={() => onSelectDay?.(null)}
              className="shrink-0 text-xs font-medium text-foreground underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              {community_shell_rail_active_sessions_title()}
            </button>
          ) : (
            <span className="shrink-0 text-xs tabular-nums">
              {community_bots_quota_updated_ago({ time: timeAgo(snapshot.observedAt) })}
            </span>
          )}
        </div>
      </div>

      {hasHistory && onSelectDay && (
        <QuotaHistoryBarStrip
          backendId={backendId}
          label={label}
          points={historyPoints}
          selectedDay={selectedDay}
          onSelectDay={onSelectDay}
        />
      )}

      {selectedPoint ? (
        <div className="flex min-w-0 flex-col gap-1 pt-2 text-xs">
          {!selectedPoint.entry || selectedPoint.entry.limits.length === 0 ? (
            <span className="text-muted-foreground">{community_bots_quota_no_usage_day()}</span>
          ) : (
            selectedPoint.entry.limits.map((limit, idx) => (
              <div key={`${backendId}-hist-${limit.bucket.limitId}-${idx}`} className="flex min-w-0 items-baseline justify-between gap-3">
                <span className="truncate text-muted-foreground">{quotaLimitCompactLabel(limit)}</span>
                <span className={cn("shrink-0 font-mono font-medium tabular-nums", quotaToneTextClass(remainingPercent(limit)))}>
                  {percentLabel(limit)}
                </span>
              </div>
            ))
          )}
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-3 pt-2">
          {groups.map((group) => (
            <div key={group.key} className="flex min-w-0 flex-col gap-2">
              {group.model && (
                <span className="truncate text-xs font-semibold text-foreground">
                  {group.model}
                </span>
              )}
              {group.limits.map((limit) => {
                const remainingPct = remainingPercent(limit)
                const exactReset = resetExactLabel(limit)
                return (
                  <div key={quotaBucketIdentity(limit)} className="flex min-w-0 items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="truncate text-xs font-medium text-foreground/90">
                        {quotaRowWindowLabel(limit)}
                      </span>
                      <span title={exactReset} className="truncate text-xs text-muted-foreground">
                        {resetLabel(limit)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className={cn("font-mono text-xs font-medium tabular-nums", quotaToneTextClass(remainingPct))}>
                        {percentLabel(limit)}
                      </span>
                      <QuotaRing remainingPct={remainingPct} />
                    </div>
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

export function MachineQuotaSummary({
  machineId,
  entries,
}: {
  machineId: string
  entries?: MachineBackendQuota[]
}) {
  const [open, setOpen] = useAtom(useCreateAtom(false))
  const [selectedDaysByBackend, setSelectedDaysByBackend] = useAtom(
    useCreateAtom<Record<string, string | null>>({}),
  )
  const hasExplicitCodex = entries?.some(({ scope }) => (
    scope.agentBackendId === "codex-app" || scope.agentBackendId === "codex-cli"
  ))
  const summaryEntries = (entries ?? []).filter(({ scope }) => (
    scope.agentBackendId !== "codex" || !hasExplicitCodex
  ))
  if (!entries?.length) {
    return (
      <div
        data-testid={tid.machineQuota(machineId)}
        role="img"
        aria-label={community_bots_quota_unavailable()}
        title={community_bots_quota_unavailable()}
        className="flex h-11 items-center text-muted-foreground sm:h-7"
      >
        <Gauge aria-hidden="true" className="size-3.5 shrink-0" />
      </div>
    )
  }

  const placeholder = quotaPlaceholder(summaryEntries)
  const backendSummaries = summarizeQuotaEntries(summaryEntries)
  const limitCount = entries.reduce((count, entry) => (
    entry.snapshot.status === "available" || entry.snapshot.status === "stale"
      ? count + entry.snapshot.limits.length
      : count
  ), 0)
  const summary = backendSummaries.map(({ entry, limit }) => {
    const backend = backendLabel(entry.scope.agentBackendId)
    const percent = percentLabel(limit)
    return entry.snapshot.status === "stale"
      ? m.community_bots_quota_summary_item_outdated({ backend, percent })
      : `${backend} ${percent}`
  }).join("; ")
  const providerSummaries = placeholder
    ? summaryEntries.map((entry) => ({
        id: entry.scope.agentBackendId,
        title: `${backendLabel(entry.scope.agentBackendId)}: ${backendPlaceholder(entry)}`,
        remaining: null,
        stale: false,
      }))
    : backendSummaries.map(({ entry, limit }) => {
        const stale = entry.snapshot.status === "stale"
        const backend = backendLabel(entry.scope.agentBackendId)
        const percent = percentLabel(limit)
        return {
          id: entry.scope.agentBackendId,
          title: stale
            ? m.community_bots_quota_provider_title_outdated({ backend, percent })
            : `${backend}: ${percent}`,
          remaining: remainingPercent(limit),
          stale,
        }
      })
  const sortedEntries = sortQuotaEntries(entries)
  const hasAnyHistory = sortedEntries.some(
    (entry) => entry.capability === "supported" && (entry.dailyHistory?.length ?? 0) > 0,
  )

  const visiblePercentList = providerSummaries
    .filter((item): item is typeof item & { remaining: number } => item.remaining !== null)
    .map((item) => `${item.remaining}%`)
  const quotaAriaLabel = placeholder
    ? m.community_bots_quota_aria_placeholder({
        backends: summaryEntries.map((entry) => backendLabel(entry.scope.agentBackendId)).join(", "),
        status: placeholder,
      })
    : visiblePercentList.length > 1
      ? (limitCount === 1
          ? m.community_bots_quota_aria_multi_one({
              percents: visiblePercentList.join(" "),
              summary,
              count: limitCount,
            })
          : m.community_bots_quota_aria_multi_other({
              percents: visiblePercentList.join(" "),
              summary,
              count: limitCount,
            }))
      : (limitCount === 1
          ? m.community_bots_quota_aria_single_one({ summary, count: limitCount })
          : m.community_bots_quota_aria_single_other({ summary, count: limitCount }))

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setSelectedDaysByBackend({})
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-expanded={open}
            aria-label={quotaAriaLabel}
            data-testid={tid.machineQuota(machineId)}
            className="group flex min-h-11 max-w-full min-w-11 flex-wrap items-center gap-x-2 gap-y-1 rounded-md py-2 text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-7 sm:min-w-0 sm:py-1"
          >
            <ChevronRight aria-hidden="true" className="size-3 shrink-0 transition-transform group-data-popup-open:rotate-90" />
            {providerSummaries.map(({ id, title, remaining, stale }, index) => (
              <span key={id} title={title} aria-hidden="true" className="inline-flex shrink-0 items-center gap-1.5">
                {index > 0 ? <span className="contents">{" "}</span> : null}
                <ProviderLogo provider={id} className="size-3.5 shrink-0" monochrome />
                {remaining !== null && (
                  <span className={stale ? "font-mono text-xs tabular-nums text-warning" : "font-mono text-xs tabular-nums text-foreground/85"}>
                    {remaining}%
                  </span>
                )}
              </span>
            ))}
          </button>
        }
      />
      <PopoverContent
        align="start"
        className="flex max-h-[min(34rem,calc(var(--app-overlay-safe-height)-2rem))] w-96 max-w-[calc(var(--app-safe-width)-1rem)] flex-col overflow-hidden p-0"
        data-testid={tid.machineQuotaDetail(machineId)}
      >
        <ScrollArea
          className="flex min-h-0 flex-1 flex-col"
          viewportClassName="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
          contentClassName="flex flex-col gap-3 p-4"
        >
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-medium text-foreground">{community_bots_quota_title()}</h3>
            {hasAnyHistory && (
              <span className="text-xs text-muted-foreground">
                {community_bots_quota_history_label()}
              </span>
            )}
          </div>
          {sortedEntries.map((entry) => {
            const key = entry.scope.agentBackendId
            return (
              <MachineQuotaCard
                key={key}
                entry={entry}
                selectedDay={selectedDaysByBackend[key] ?? null}
                onSelectDay={(day) => {
                  setSelectedDaysByBackend((current) => ({ ...current, [key]: day }))
                }}
              />
            )
          })}
        </ScrollArea>
      </PopoverContent>
    </Popover>
  )
}
