"use client"

import { community_billing_founder_name } from "#paraglide/messages/community_billing_founder_name"
import { community_billing_upgrade_view_plan } from "#paraglide/messages/community_billing_upgrade_view_plan"
import { community_machines_capacity_aria } from "#paraglide/messages/community_machines_capacity_aria"
import {
  community_machines_capacity_loading_aria,
} from "#paraglide/messages/community_machines_capacity_loading_aria"
import {
  community_machines_capacity_online_count,
} from "#paraglide/messages/community_machines_capacity_online_count"
import {
  community_machines_capacity_slots_used_aria,
} from "#paraglide/messages/community_machines_capacity_slots_used_aria"
import { home_preview_machines_heading } from "#paraglide/messages/home_preview_machines_heading"
import { ArrowRight } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { trackPaywallUpgradeClick, useTrackPaywallHit } from "@/hooks/community/use-analytics-timer"
import type { MachineCapacitySummary } from "@alook/shared"
import {
  CAPACITY_USAGE_TRIGGER_CLASS,
  CapacityUsagePopoverBody,
  CapacityUsageTriggerContent,
} from "@/components/community/bots/bot-active-summary"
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
  const name = summary?.isFounder ? community_billing_founder_name() : summary?.plan.displayName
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
            aria-label={
              summary
                ? community_machines_capacity_aria({ owned, limit, online, planName: name ?? "" })
                : community_machines_capacity_loading_aria()
            }
            className={CAPACITY_USAGE_TRIGGER_CLASS}
          >
            <CapacityUsageTriggerContent
              kind="machine"
              summary={summary}
              inUse={online}
              loadingLabel={home_preview_machines_heading()}
            />
          </button>
        }
      />
      <PopoverContent className="w-64 overflow-hidden p-0" side="bottom" align="start">
        <CapacityUsagePopoverBody
          heading={home_preview_machines_heading()}
          planName={name}
          inUse={owned}
          limit={limit}
          inUseAriaLabel={community_machines_capacity_slots_used_aria({ used: owned, limit })}
          ownedLabel={community_machines_capacity_online_count({ count: online })}
          footer={
            <PopoverClose
              onClick={onViewPlan}
              render={
                <Button
                  variant="ghost"
                  size="sm"
                  className="-mx-2 min-h-11 justify-between sm:min-h-8"
                />
              }
            >
              {community_billing_upgrade_view_plan()}
              <ArrowRight className="size-3.5" />
            </PopoverClose>
          }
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
