"use client"

import { useMemo } from "react"
import { formatEstimatedUsd } from "@alook/shared"
import { InfoIcon } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { tid } from "@/lib/community/testids"
import type { BotMachineGroup } from "./bot-list-types"
import { formatCompactTokens, formatExactTokens } from "./bot-token-usage-model"
import {
  estimatePlanTokenCapacities,
  MIN_QUOTA_DELTA_PCT,
  type PlanTokenCapacityEstimate,
} from "./plan-token-capacity-model"

function formatCollectingQuotaPct(value: number): string {
  const floored = Math.min(MIN_QUOTA_DELTA_PCT - 0.1, Math.floor((Math.max(0, value) + 1e-9) * 10) / 10)
  return `${Number.isInteger(floored) ? floored.toFixed(0) : floored.toFixed(1)}%`
}

function formatProvenance(estimate: PlanTokenCapacityEstimate): string {
  return `Based on ${estimate.matchedDays}d · ${Math.round(estimate.totalQuotaDeltaPct)}% quota`
}

function PlanCapacityRow({ estimate }: { estimate: PlanTokenCapacityEstimate }) {
  const subtitle = estimate.machineLabel
    ? `${estimate.windowLabel} · ${estimate.machineLabel}`
    : estimate.windowLabel
  const uncached = estimate.uncachedTokensPerFullPlan ?? 0
  const cached = estimate.cachedTokensPerFullPlan ?? 0
  const progressPct = Math.min(99, Math.floor((Math.max(0, estimate.totalQuotaDeltaPct) / MIN_QUOTA_DELTA_PCT) * 100))

  return (
    <div
      data-testid={tid.botPlanCapacityRow(estimate.key)}
      className="flex min-w-0 flex-col gap-2 py-3 first:pt-1 last:pb-0"
    >
      <div className="flex min-w-0 items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <span className="grid size-7 shrink-0 place-items-center rounded-md bg-secondary text-foreground">
            <ProviderLogo provider={estimate.backendId} className="size-4" />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <span title={estimate.label} className="truncate text-sm font-medium leading-snug text-foreground">
                {estimate.label}
              </span>
              {estimate.planName && (
                <Badge variant="secondary" className="shrink-0">
                  {estimate.planName}
                </Badge>
              )}
            </div>
            <span title={subtitle} className="truncate text-xs leading-snug text-muted-foreground">
              {subtitle}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 flex-col items-end text-right">
          {estimate.status === "ready" && estimate.estimatedTokensPerFullPlan !== null ? (
            <>
              <span
                title={`~${formatExactTokens(estimate.estimatedTokensPerFullPlan)} tokens per full plan`}
                className="whitespace-nowrap font-mono text-base font-semibold leading-tight tracking-tight tabular-nums text-foreground"
              >
                ~{formatCompactTokens(estimate.estimatedTokensPerFullPlan)}
              </span>
              <span className="whitespace-nowrap text-xs leading-snug text-muted-foreground">
                tokens / full plan
              </span>
            </>
          ) : (
            <Badge variant="outline" className="shrink-0 font-normal text-muted-foreground">
              Collecting
            </Badge>
          )}
        </div>
      </div>

      {estimate.status === "ready" ? (
        <div className="flex min-w-0 flex-col gap-1.5 sm:pl-10">
          <div aria-hidden className="flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full bg-muted/60">
            {uncached > 0 && (
              <div
                className="h-full min-w-1 bg-primary first:rounded-l-full last:rounded-r-full"
                style={{ flex: `${uncached} 1 0` }}
              />
            )}
            {cached > 0 && (
              <div
                className="h-full min-w-1 bg-foreground/20 first:rounded-l-full last:rounded-r-full"
                style={{ flex: `${cached} 1 0` }}
              />
            )}
          </div>

          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden className="size-2 shrink-0 rounded-xs bg-primary" />
                <span>Uncached</span>
                <span className="font-mono font-medium tabular-nums text-foreground">
                  ~{formatCompactTokens(uncached)}
                </span>
              </span>
              {estimate.cacheSharePct !== null && (
                <span className="inline-flex items-center gap-1.5">
                  <span aria-hidden className="size-2 shrink-0 rounded-xs bg-foreground/20" />
                  <span>Cached</span>
                  <span className="font-mono tabular-nums">{estimate.cacheSharePct}%</span>
                </span>
              )}
              {estimate.estimatedUsdPerFullPlan !== null && (
                <span className="inline-flex items-center gap-1">
                  <span aria-hidden className="hidden pr-1 text-muted-foreground/50 sm:inline">·</span>
                  <span>API equiv</span>
                  <span className="font-mono font-medium tabular-nums text-foreground">
                    ~{formatEstimatedUsd(estimate.estimatedUsdPerFullPlan)}
                    {estimate.costCoverage === "partial" ? "+" : ""}
                  </span>
                </span>
              )}
            </div>
            <span className="tabular-nums text-muted-foreground">
              {formatProvenance(estimate)}
            </span>
          </div>
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-1.5 sm:pl-10">
          <div aria-hidden className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted/60">
            {progressPct > 0 && estimate.totalMatchedTokens > 0 && (
              <div
                className="h-full rounded-full bg-primary/50"
                style={{ width: `${progressPct}%` }}
              />
            )}
          </div>
          <span className="text-xs text-muted-foreground">
            Collecting data · {formatCollectingQuotaPct(estimate.totalQuotaDeltaPct)} / {MIN_QUOTA_DELTA_PCT}% min quota delta
          </span>
        </div>
      )}
    </div>
  )
}

function PlanCapacityInfoButton() {
  return (
    <TooltipProvider delay={120}>
      <Tooltip>
        <TooltipTrigger
          delay={80}
          render={
            <button
              type="button"
              aria-label="How plan capacity is estimated"
              className="grid size-11 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:size-7"
            />
          }
        >
          <InfoIcon aria-hidden="true" className="size-3.5" />
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={6} className="max-w-72 text-xs">
          Estimated from consecutive daily quota increases paired with daily token usage across all available history. Account switches and quota resets are automatically skipped.
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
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
  if (computed.length === 0) return null

  return (
    <Card data-shell="cassette" data-testid={tid.botPlanCapacity} className="flex flex-col gap-3 p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 className="text-balance text-base font-semibold leading-snug tracking-tight text-foreground">
            Plan capacity
          </h2>
          <span className="text-xs text-muted-foreground">
            Estimated tokens per full plan
          </span>
        </div>
        <PlanCapacityInfoButton />
      </div>
      <div className="flex flex-col divide-y divide-dashed divide-border/70">
        {computed.map((estimate) => (
          <PlanCapacityRow key={estimate.key} estimate={estimate} />
        ))}
      </div>
    </Card>
  )
}
