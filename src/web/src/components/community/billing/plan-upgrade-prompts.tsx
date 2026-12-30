"use client"

import type { BillingOffer } from "@alook/shared"
import { community_billing_upgrade_got_it } from "#paraglide/messages/community_billing_upgrade_got_it"
import { community_billing_upgrade_not_now } from "#paraglide/messages/community_billing_upgrade_not_now"
import { community_billing_upgrade_plan } from "#paraglide/messages/community_billing_upgrade_plan"
import { community_billing_upgrade_view_plan } from "#paraglide/messages/community_billing_upgrade_view_plan"
import { ArrowRight } from "@/components/icons/lucide"
import { PlanBotDots } from "@/components/pricing/plan-bot-dots"
import { Button } from "@/components/ui/button"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { resolveUpgradeTiers, type PlanCapacityKind, type PlanCapacityRef, type PlanUpgradeTier } from "@/lib/billing/plan-upgrade"

export type CapacityLimitDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  onViewPlan: () => void
  summary?: PlanCapacityRef | null
  limit?: number
  planId?: string | null
  planName?: string | null
  isFounder?: boolean
  offers?: readonly BillingOffer[]
}

const unit = (count: number, singular: string) => `${count} ${count === 1 ? singular : `${singular}s`}`

function toCapacityRef({ summary, limit, planId, planName, isFounder }: Pick<CapacityLimitDialogProps, "summary" | "limit" | "planId" | "planName" | "isFounder">): PlanCapacityRef {
  if (summary) return summary
  return {
    limit: limit ?? 0,
    isFounder,
    ...(planId || planName ? { plan: { id: planId ?? "", displayName: planName ?? "" } } : {}),
  }
}

export function buildCapacityLimitCopy(props: Omit<CapacityLimitDialogProps, "open" | "onOpenChange" | "onViewPlan"> & { kind: PlanCapacityKind; reconnect?: boolean }) {
  const { kind, reconnect = false, offers } = props
  const ref = toCapacityRef(props)
  const limit = ref.limit
  const planId = ref.plan?.id || null
  const planName = ref.plan?.displayName || null
  const isFounder = Boolean(ref.isFounder)
  const tiers = resolveUpgradeTiers(kind, ref, offers)
  const upgradeable = tiers.length > 0
  const singular = kind === "bot" ? "bot" : "machine"
  const slotLabel = kind === "machine" && reconnect ? "online machine" : singular
  const slotPhrase = limit === 1 ? `your 1 ${slotLabel} slot` : `all ${limit} ${slotLabel} slots`
  const currentPlan = isFounder ? "the Founder plan" : planName ? `the ${planName} plan` : "your current plan"
  const title = upgradeable
    ? `Need more than ${unit(limit, singular)}?`
    : limit === 1
      ? `Your 1 ${slotLabel} slot is in use`
      : `All ${limit} ${slotLabel} slots in use`
  const isTopTier = !isFounder && Boolean(planName) && (planId?.toLowerCase() === "house" || (offers !== undefined && offers.length > 0))
  const nonUpgradeLead = isFounder
    ? `You’re on the Founder plan with ${limit} ${slotLabel} ${limit === 1 ? "slot" : "slots"}.`
    : isTopTier
      ? `You’re on ${planName}, our highest plan, with ${limit} ${slotLabel} ${limit === 1 ? "slot" : "slots"}.`
      : `You’re using ${slotPhrase} on ${currentPlan}.`
  const description =
    kind === "bot"
      ? upgradeable
        ? `You’re using ${slotPhrase} on ${currentPlan}. Upgrade for more bots, or delete an unused bot to free a slot.`
        : `${nonUpgradeLead} Delete an unused bot to free a slot.`
      : upgradeable
        ? reconnect
          ? `${limit === 1 ? "Your 1 online machine slot is" : `All ${limit} online machine slots are`} in use on ${currentPlan}. Upgrade for more online machines, or disconnect another machine before reconnecting this one.`
          : `You’re using ${slotPhrase} (online and offline) on ${currentPlan}. `
            + "Upgrade for more machines, or remove an unused machine to add a new one."
        : reconnect
          ? `${nonUpgradeLead} Disconnect another machine before reconnecting this one.`
          : `${nonUpgradeLead} Both online and offline machines use a slot — `
            + "remove an unused machine to add a new one."
  return { tiers, upgradeable, title, description }
}

export function PlanUpgradeTierList({ kind, tiers }: { kind: PlanCapacityKind; tiers: readonly PlanUpgradeTier[] }) {
  if (tiers.length === 0) return null
  return (
    <div data-slot="plan-upgrade-tiers" className="space-y-1 rounded-xl bg-muted/40 p-2">
      {tiers.map((tier) => {
        const botText = unit(tier.botLimit, "bot")
        const machineText = unit(tier.machineLimit, "machine")
        return (
          <div key={tier.id} className="flex items-center justify-between gap-4 rounded-lg px-2.5 py-2">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="font-brand text-xl leading-snug font-bold text-foreground">{tier.displayName}</span>
                {tier.priceLabel && <span className="text-xs font-medium text-muted-foreground tabular-nums">{tier.priceLabel}</span>}
              </div>
              <p className="text-xs text-muted-foreground tabular-nums">
                {kind === "machine" ? `Includes ${botText}` : `${botText} · ${machineText}`}
              </p>
            </div>
            {kind === "bot" ? (
              <PlanBotDots count={tier.botLimit} className="h-7 w-16 shrink-0 text-foreground/45" />
            ) : (
              <span className="shrink-0 font-mono text-xs font-medium text-foreground tabular-nums">{machineText}</span>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function CapacityLimitFooterActions({ upgradeable, onClose, onViewPlan }: { upgradeable: boolean; onClose: () => void; onViewPlan: () => void }) {
  const openPlans = () => { onClose(); onViewPlan() }
  return upgradeable ? (
    <>
      <Button variant="outline" onClick={onClose}>{community_billing_upgrade_not_now()}</Button>
      <Button onClick={openPlans}>{community_billing_upgrade_plan()}</Button>
    </>
  ) : (
    <>
      <Button variant="outline" onClick={openPlans}>{community_billing_upgrade_view_plan()}</Button>
      <Button onClick={onClose}>{community_billing_upgrade_got_it()}</Button>
    </>
  )
}

export function CapacityUpgradeStrip({ kind, summary, offers, onUpgrade, testId }: { kind: PlanCapacityKind; summary: PlanCapacityRef | null; offers?: readonly BillingOffer[]; onUpgrade: () => void; testId?: string }) {
  if (!summary || summary.limit <= 0 || (summary.ownedCount ?? 0) < summary.limit) return null
  const tiers = resolveUpgradeTiers(kind, summary, offers)
  if (tiers.length === 0) return null
  const topTier = tiers[tiers.length - 1]!
  const maxLimit = kind === "bot" ? topTier.botLimit : topTier.machineLimit
  const singular = kind === "bot" ? "bot" : "machine"
  const lead = `${summary.limit}/${summary.limit} ${singular} ${summary.limit === 1 ? "slot" : "slots"} full.`
  const detail = tiers.length === 1 ? `Upgrade to ${topTier.displayName} for ${unit(maxLimit, singular)}.` : `Upgrade for up to ${unit(maxLimit, singular)}.`
  return (
    <div data-slot="capacity-upgrade-banner" data-testid={testId} className="flex flex-col gap-2.5 rounded-xl border border-dashed border-foreground/20 bg-card/80 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <p className="min-w-0 text-sm text-foreground/75">
        <span className="font-medium text-foreground tabular-nums">{lead}</span> {detail}
      </p>
      <div className="flex shrink-0 items-center gap-3">
        {kind === "bot" && <PlanBotDots count={tiers[0]!.botLimit} className="hidden h-6 w-14 shrink-0 text-foreground/45 sm:block" />}
        <Button
          variant="secondary"
          size="sm"
          className="w-fit shrink-0 px-3"
          onClick={() => {
            trackAnalyticsEvent({
              kind: "interaction",
              name: "paywall.upgrade_click",
              surface: kind === "bot" ? "bot_limit" : "machine_limit",
              target: "capacity_strip",
            })
            onUpgrade()
          }}
        >
          {community_billing_upgrade_plan()}
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  )
}
