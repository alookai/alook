import * as m from "#paraglide/messages"
import { community_billing_upgrade_view_plan } from "#paraglide/messages/community_billing_upgrade_view_plan"
import { community_bots_summary_aria } from "#paraglide/messages/community_bots_summary_aria"
import { community_bots_summary_loading_aria } from "#paraglide/messages/community_bots_summary_loading_aria"
import { community_shell_rail_bots } from "#paraglide/messages/community_shell_rail_bots"
import type { ReactNode } from "react"
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ArrowRight } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { tid } from "@/lib/community/testids"
import type { BotCapacitySummary } from "@/hooks/community/use-bots"
import type { PlanCapacityKind, PlanCapacityRef } from "@/lib/billing/plan-upgrade"

export const CAPACITY_USAGE_TRIGGER_CLASS = [
  "flex min-h-11 max-w-full min-w-0 w-fit items-center gap-2 rounded-sm text-sm",
  "text-muted-foreground hover:text-foreground focus-visible:outline-none",
  "focus-visible:ring-2 focus-visible:ring-ring sm:min-h-6",
].join(" ")

export function CapacityUsageTriggerContent({ kind, summary, inUse, isFounder, loadingLabel }: { kind: PlanCapacityKind; summary: PlanCapacityRef | null; inUse: number; isFounder?: boolean; loadingLabel: string }) {
  const owned = summary?.ownedCount ?? 0
  const limit = summary?.limit ?? 0
  const percent = limit > 0 ? Math.min(100, Math.max(0, (owned / limit) * 100)) : 0
  const planName = (isFounder ?? summary?.isFounder)
    ? m.community_billing_founder_name()
    : summary?.plan?.displayName
  const atCapacity = Boolean(summary && limit > 0 && (owned >= limit || inUse >= limit))
  const ratio = `${owned}/${limit}`
  const isSingular = limit === 1 && owned === 1
  const botUnitLabel = isSingular
    ? m.community_bots_summary_unit_bot_one()
    : m.community_bots_summary_unit_bot_other()
  const botUnitSuffix = ` ${botUnitLabel}`
  const [machineBefore, machineAfter = ""] = (
    isSingular
      ? m.community_bots_summary_machines_ratio_one({ ratio: "\u0000" })
      : m.community_bots_summary_machines_ratio_other({ ratio: "\u0000" })
  ).split("\u0000")
  return (
    <>
      <svg aria-hidden="true" className="size-4 shrink-0 -rotate-90" viewBox="0 0 20 20" fill="none">
        <circle cx="10" cy="10" r="8" stroke="currentColor" strokeWidth="2" className="text-border" />
        <circle cx="10" cy="10" r="8" stroke="currentColor" strokeWidth="2" pathLength="100" strokeDasharray={`${percent} 100`} strokeLinecap={percent > 0 ? "round" : "butt"} className={atCapacity ? "text-warning" : undefined} />
      </svg>
      {summary ? (
        <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
          <span className={atCapacity ? "shrink-0 font-medium text-foreground tabular-nums" : "shrink-0 tabular-nums"}>
            {kind === "bot" ? (
              <>
                {ratio}
                <span className="hidden @[540px]:inline">{botUnitSuffix}</span>
              </>
            ) : (
              <>
                {machineBefore ? <span className="hidden @[540px]:inline">{machineBefore}</span> : null}
                {ratio}
                {machineAfter ? <span className="hidden @[540px]:inline">{machineAfter}</span> : null}
              </>
            )}
          </span>
          <span className="hidden truncate text-muted-foreground @[540px]:inline">· {planName}</span>
        </span>
      ) : (
        <span className="truncate">{loadingLabel}</span>
      )}
    </>
  )
}

export function CapacityUsagePopoverBody({ heading, planName, inUse, limit, inUseAriaLabel, ownedLabel, footer }: { heading: string; planName?: string; inUse: number; limit: number; inUseAriaLabel: string; ownedLabel: string; footer?: ReactNode }) {
  return (
    <div className="flex flex-col gap-4 p-5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm font-medium">{heading}</span>
        <span className="font-brand text-xl font-bold leading-none">{planName}</span>
      </div>
      <p className="text-2xl font-semibold leading-none tracking-tight tabular-nums" aria-label={inUseAriaLabel}>
        {inUse}<span className="text-lg font-normal text-muted-foreground"> / {limit}</span>
      </p>
      <p className="text-sm text-muted-foreground">{ownedLabel}</p>
      {footer}
    </div>
  )
}

export function BotActiveSummary({ summary, isFounder = false, onViewPlan }: { summary: BotCapacitySummary | null; isFounder?: boolean; onViewPlan?: () => void }) {
  const active = summary?.activeCount ?? 0
  const total = summary?.ownedCount ?? 0
  const limit = summary?.limit ?? 0
  const planName = isFounder ? m.community_billing_founder_name() : summary?.plan.displayName
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={150}
        render={
          <button
            type="button"
            data-testid={tid.myBotsPlanSummary}
            disabled={!summary}
            aria-label={
              summary
                ? community_bots_summary_aria({
                    total,
                    limit: summary.limit,
                    active,
                    planName: planName ?? "",
                  })
                : community_bots_summary_loading_aria()
            }
            className={CAPACITY_USAGE_TRIGGER_CLASS}
          >
            <CapacityUsageTriggerContent
              kind="bot"
              summary={summary}
              inUse={active}
              isFounder={isFounder}
              loadingLabel={community_shell_rail_bots()}
            />
          </button>
        }
      />
      <PopoverContent className="w-64 overflow-hidden p-0" side="bottom" align="start">
        <CapacityUsagePopoverBody
          heading={community_shell_rail_bots()}
          planName={planName}
          inUse={total}
          limit={limit}
          inUseAriaLabel={m.community_bots_summary_slots_used_aria({ used: total, limit })}
          ownedLabel={
            total === 1
              ? m.community_bots_summary_owned_one({ active, owned: total })
              : m.community_bots_summary_owned_other({ active, owned: total })
          }
          footer={onViewPlan && (
            <PopoverClose
              onClick={onViewPlan}
              render={
                <Button variant="ghost" className="-mx-2 justify-between" />
              }
            >
              <span>{community_billing_upgrade_view_plan()}</span>
              <ArrowRight className="size-3.5" />
            </PopoverClose>
          )}
        />
      </PopoverContent>
    </Popover>
  )
}
