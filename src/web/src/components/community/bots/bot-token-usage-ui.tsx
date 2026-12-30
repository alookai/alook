"use client"

import { community_bots_token_usage_active_time } from "#paraglide/messages/community_bots_token_usage_active_time"
import { tools_cost_usage_col_tokens } from "#paraglide/messages/tools_cost_usage_col_tokens"
import type { ReactNode } from "react"
import { ChevronRight } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Badge } from "@/components/ui/badge"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { modelLogoProvider } from "@/lib/community/bots/model-logo-provider"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import {
  formatActiveDuration,
  formatCompactTokens,
  formatEstimatedCostSummary,
  type EstimatedCostSummary,
  type UsageMetricMode,
} from "./bot-token-usage-model"

export { modelLogoProvider }

const METER_BLOCKS = 10
const RANK_BADGE_VARIANTS = { 1: "default", 2: "secondary", 3: "outline" } as const

export function pluralCount(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`
}

export function formatOrdinalRank(rank: number): string {
  const mod100 = rank % 100
  if (mod100 >= 11 && mod100 <= 13) return `${rank}th`
  const mod10 = rank % 10
  if (mod10 === 1) return `${rank}st`
  if (mod10 === 2) return `${rank}nd`
  if (mod10 === 3) return `${rank}rd`
  return `${rank}th`
}

function RankBadge({ rank }: { rank: number }) {
  const label = formatOrdinalRank(rank)
  const variant = RANK_BADGE_VARIANTS[rank as keyof typeof RANK_BADGE_VARIANTS]
  if (variant) {
    return (
      <Badge variant={variant} className={cn("w-10 justify-center px-1.5 font-mono tabular-nums", rank === 3 && "text-muted-foreground")}>
        {label}
      </Badge>
    )
  }
  return (
    <span className="inline-flex w-10 shrink-0 items-center justify-center font-mono text-xs tabular-nums text-muted-foreground">
      {label}
    </span>
  )
}

export function RetroStepMeter({ value, peak, rank }: { value: number; peak: number; rank: number }) {
  const filled = peak > 0 && value > 0
    ? Math.max(1, Math.round((value / peak) * METER_BLOCKS))
    : 0
  const fillClass = rank === 1
    ? "bg-primary"
    : rank <= 3
      ? "bg-primary/65"
      : "bg-foreground/30"
  return (
    <span aria-hidden className="hidden items-center gap-0.5 sm:inline-flex">
      {Array.from({ length: METER_BLOCKS }, (_, index) => (
        <span
          key={index}
          className={cn(
            "h-2.5 w-2 rounded-xs transition-colors motion-reduce:transition-none",
            index < filled ? fillClass : "bg-muted",
          )}
        />
      ))}
    </span>
  )
}

export function DetailMetricTabs({
  value,
  onChange,
  metricTestId = tid.botUsageDetailMetric,
}: {
  value: UsageMetricMode
  onChange: (next: UsageMetricMode) => void
  metricTestId?: (metric: UsageMetricMode) => string
}) {
  return (
    <Tabs value={value} onValueChange={(next) => { if (next === "tokens" || next === "active_time") onChange(next) }}>
      <TabsList size="sm" className="shrink-0">
        <TabsTrigger value="tokens" data-testid={metricTestId("tokens")}>
          {tools_cost_usage_col_tokens()}
        </TabsTrigger>
        <TabsTrigger value="active_time" data-testid={metricTestId("active_time")}>
          {community_bots_token_usage_active_time()}
        </TabsTrigger>
      </TabsList>
    </Tabs>
  )
}

export function UsageMetricCell({
  variant,
  metricMode = "tokens",
  total,
  activeMs = 0,
  activeSharePct,
  cost,
  unpricedLabel,
}: {
  variant: "leaderboard" | "dialog"
  metricMode?: UsageMetricMode
  total: number
  activeMs?: number
  activeSharePct?: number
  cost: EstimatedCostSummary
  unpricedLabel?: string
}) {
  const isActiveMode = metricMode === "active_time"
  const isLeaderboard = variant === "leaderboard"
  const primaryLabel = isActiveMode ? formatActiveDuration(activeMs) : formatCompactTokens(total)
  const secondaryLabel = isActiveMode
    ? (total > 0 ? `${formatCompactTokens(total)} tok` : (activeSharePct && activeSharePct > 0 ? `${activeSharePct}%` : null))
    : (formatEstimatedCostSummary(cost) ?? unpricedLabel ?? (isLeaderboard && total === 0 && activeMs > 0 ? formatActiveDuration(activeMs) : null))

  const stack = (
    <span className={cn("flex flex-col items-end leading-tight", !isLeaderboard && "w-20 shrink-0")}>
      <span className={cn(
        "whitespace-nowrap font-mono font-semibold tabular-nums",
        isLeaderboard
          ? cn("text-sm", isActiveMode && activeMs <= 0 ? "text-muted-foreground" : "text-foreground")
          : "text-xs text-foreground",
      )}>
        {primaryLabel}
      </span>
      {secondaryLabel && (
        <span className="whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground">
          {secondaryLabel}
        </span>
      )}
    </span>
  )

  if (!isLeaderboard) return stack
  return (
    <span className="flex shrink-0 items-center justify-end gap-1.5">
      {stack}
      <ChevronRight className="size-3.5 text-muted-foreground transition-transform motion-reduce:transition-none group-hover:translate-x-0.5" />
    </span>
  )
}

export function ProviderBadgeIcon({ provider, size = "sm" }: { provider: string; size?: "sm" | "md" }) {
  return (
    <span className={cn(
      "grid shrink-0 place-items-center rounded-md bg-secondary text-foreground",
      size === "md" ? "size-7" : "size-6",
    )}>
      <ProviderLogo provider={provider} className={size === "md" ? "size-4" : "size-3.5"} />
    </span>
  )
}

export function LeaderboardRowButton({
  testId,
  rank,
  icon,
  title,
  subtitle,
  metricMode = "tokens",
  total,
  peak,
  activeMs,
  activeSharePct,
  cost,
  unpricedLabel,
  onClick,
}: {
  testId: string
  rank: number
  icon: ReactNode
  title: ReactNode
  subtitle?: string | null
  metricMode?: UsageMetricMode
  total: number
  peak: number
  activeMs?: number
  activeSharePct?: number
  cost: EstimatedCostSummary
  unpricedLabel?: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className="group grid min-h-12 grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-4 rounded-md px-2 py-2 text-left transition-colors motion-reduce:transition-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:grid-cols-[2.5rem_minmax(0,1fr)_auto_6.5rem]"
    >
      <RankBadge rank={rank} />
      <span className="flex min-w-0 items-center gap-2">
        {icon}
        <span className="flex min-w-0 flex-col gap-0.5">
          {typeof title === "string"
            ? <span title={title} className="truncate text-sm font-medium leading-snug text-foreground">{title}</span>
            : title}
          {subtitle && (
            <span className="truncate text-xs leading-snug text-muted-foreground">
              {subtitle}
            </span>
          )}
        </span>
      </span>
      <RetroStepMeter value={metricMode === "active_time" ? (activeMs ?? 0) : total} peak={peak} rank={rank} />
      <UsageMetricCell
        variant="leaderboard"
        metricMode={metricMode}
        total={total}
        activeMs={activeMs}
        activeSharePct={activeSharePct}
        cost={cost}
        unpricedLabel={unpricedLabel}
      />
    </button>
  )
}
