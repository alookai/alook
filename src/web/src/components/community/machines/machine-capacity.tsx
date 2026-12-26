"use client"

import { ArrowRight } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { trackPaywallUpgradeClick, useTrackPaywallHit } from "@/hooks/community/use-analytics-timer"
import type { MachineCapacitySummary } from "@alook/shared"
import { CapacityUsagePopoverBody, CapacityUsageTriggerContent } from "@/components/community/bots/bot-active-summary"
import {
  buildCapacityLimitCopy,
  CapacityLimitFooterActions,
  PlanUpgradeTierList,
  type CapacityLimitDialogProps,
} from "@/components/community/billing/plan-upgrade-prompts"

export function MachineCapacityUsage({ summary, onViewPlan }: { summary: MachineCapacitySummary | null; onViewPlan: () => void }) {
  const online = summary?.onlineCount ?? 0
  const owned = summary?.ownedCount ?? 0
  const limit = summary?.limit ?? 0
  const name = summary?.isFounder ? "Founder" : summary?.plan.displayName
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={150}
        render={
          <button
            type="button"
            data-testid="machine-plan-summary"
            disabled={!summary}
            aria-label={summary ? `Online machines: ${online} of ${limit} allowed, ${owned} owned, ${name} plan` : "Online machines loading"}
            className="flex min-h-11 max-w-full min-w-0 w-fit items-center gap-2 rounded-sm text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-6"
          >
            <CapacityUsageTriggerContent kind="machine" summary={summary} inUse={online} loadingLabel="Online machines" />
          </button>
        }
      />
      <PopoverContent className="w-64 overflow-hidden p-0" side="bottom" align="start">
        <CapacityUsagePopoverBody
          heading="Online machines"
          planName={name}
          inUse={online}
          limit={limit}
          inUseAriaLabel={`${online} of ${limit} online machine slots used`}
          ownedLabel={`${owned} ${owned === 1 ? "machine" : "machines"} owned`}
          footer={<PopoverClose onClick={onViewPlan} render={<Button variant="ghost" size="sm" className="-mx-2 min-h-11 justify-between sm:min-h-8" />}>View plan<ArrowRight className="size-3.5" /></PopoverClose>}
        />
      </PopoverContent>
    </Popover>
  )
}

export function MachineLimitDialog({ open, onOpenChange, onViewPlan, reconnect = false, ...copyProps }: CapacityLimitDialogProps & { reconnect?: boolean }) {
  useTrackPaywallHit(open, "machine_limit")
  const { tiers, upgradeable, title, description } = buildCapacityLimitCopy({ ...copyProps, kind: "machine", reconnect })
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="machine-limit-modal">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <PlanUpgradeTierList kind="machine" tiers={tiers} />
        <DialogFooter>
          <CapacityLimitFooterActions upgradeable={upgradeable} onClose={() => onOpenChange(false)} onViewPlan={() => { trackPaywallUpgradeClick("machine_limit"); onViewPlan() }} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
