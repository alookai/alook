"use client"

import type { BillingOffer } from "@alook/shared"
import { community_billing_cap_desc_bot_free_slot } from "#paraglide/messages/community_billing_cap_desc_bot_free_slot"
import {
  community_billing_cap_desc_bot_upgrade_one,
} from "#paraglide/messages/community_billing_cap_desc_bot_upgrade_one"
import {
  community_billing_cap_desc_bot_upgrade_other,
} from "#paraglide/messages/community_billing_cap_desc_bot_upgrade_other"
import {
  community_billing_cap_desc_machine_remove,
} from "#paraglide/messages/community_billing_cap_desc_machine_remove"
import {
  community_billing_cap_desc_machine_upgrade_one,
} from "#paraglide/messages/community_billing_cap_desc_machine_upgrade_one"
import {
  community_billing_cap_desc_machine_upgrade_other,
} from "#paraglide/messages/community_billing_cap_desc_machine_upgrade_other"
import {
  community_billing_cap_desc_reconnect_disconnect,
} from "#paraglide/messages/community_billing_cap_desc_reconnect_disconnect"
import {
  community_billing_cap_desc_reconnect_upgrade_one,
} from "#paraglide/messages/community_billing_cap_desc_reconnect_upgrade_one"
import {
  community_billing_cap_desc_reconnect_upgrade_other,
} from "#paraglide/messages/community_billing_cap_desc_reconnect_upgrade_other"
import { community_billing_cap_lead_founder } from "#paraglide/messages/community_billing_cap_lead_founder"
import { community_billing_cap_lead_top_tier } from "#paraglide/messages/community_billing_cap_lead_top_tier"
import { community_billing_cap_lead_using_one } from "#paraglide/messages/community_billing_cap_lead_using_one"
import { community_billing_cap_lead_using_other } from "#paraglide/messages/community_billing_cap_lead_using_other"
import { community_billing_cap_plan_current } from "#paraglide/messages/community_billing_cap_plan_current"
import { community_billing_cap_plan_founder } from "#paraglide/messages/community_billing_cap_plan_founder"
import { community_billing_cap_plan_named } from "#paraglide/messages/community_billing_cap_plan_named"
import { community_billing_cap_slot_bot_one } from "#paraglide/messages/community_billing_cap_slot_bot_one"
import { community_billing_cap_slot_bot_other } from "#paraglide/messages/community_billing_cap_slot_bot_other"
import { community_billing_cap_slot_machine_one } from "#paraglide/messages/community_billing_cap_slot_machine_one"
import { community_billing_cap_slot_machine_other } from "#paraglide/messages/community_billing_cap_slot_machine_other"
import {
  community_billing_cap_slot_online_machine_one,
} from "#paraglide/messages/community_billing_cap_slot_online_machine_one"
import {
  community_billing_cap_slot_online_machine_other,
} from "#paraglide/messages/community_billing_cap_slot_online_machine_other"
import { community_billing_cap_strip_bot_one } from "#paraglide/messages/community_billing_cap_strip_bot_one"
import { community_billing_cap_strip_bot_other } from "#paraglide/messages/community_billing_cap_strip_bot_other"
import { community_billing_cap_strip_machine_one } from "#paraglide/messages/community_billing_cap_strip_machine_one"
import { community_billing_cap_strip_machine_other } from "#paraglide/messages/community_billing_cap_strip_machine_other"
import { community_billing_cap_strip_upgrade_to } from "#paraglide/messages/community_billing_cap_strip_upgrade_to"
import {
  community_billing_cap_strip_upgrade_up_to,
} from "#paraglide/messages/community_billing_cap_strip_upgrade_up_to"
import { community_billing_cap_title_one } from "#paraglide/messages/community_billing_cap_title_one"
import { community_billing_cap_title_other } from "#paraglide/messages/community_billing_cap_title_other"
import { community_billing_cap_title_upgrade } from "#paraglide/messages/community_billing_cap_title_upgrade"
import { community_billing_cap_unit_bot_one } from "#paraglide/messages/community_billing_cap_unit_bot_one"
import { community_billing_cap_unit_bot_other } from "#paraglide/messages/community_billing_cap_unit_bot_other"
import { community_billing_cap_unit_machine_one } from "#paraglide/messages/community_billing_cap_unit_machine_one"
import { community_billing_cap_unit_machine_other } from "#paraglide/messages/community_billing_cap_unit_machine_other"
import { community_billing_includes_bots } from "#paraglide/messages/community_billing_includes_bots"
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

function formatCapacityUnit(count: number, kind: PlanCapacityKind): string {
  if (kind === "bot") {
    return count === 1
      ? community_billing_cap_unit_bot_one()
      : community_billing_cap_unit_bot_other({ count: String(count) })
  }
  return count === 1
    ? community_billing_cap_unit_machine_one()
    : community_billing_cap_unit_machine_other({ count: String(count) })
}

function formatCapacitySlot(limit: number, kind: PlanCapacityKind, reconnect: boolean): string {
  const limitText = String(limit)
  if (kind === "bot") {
    return limit === 1
      ? community_billing_cap_slot_bot_one()
      : community_billing_cap_slot_bot_other({ limit: limitText })
  }
  if (reconnect) {
    return limit === 1
      ? community_billing_cap_slot_online_machine_one()
      : community_billing_cap_slot_online_machine_other({ limit: limitText })
  }
  return limit === 1
    ? community_billing_cap_slot_machine_one()
    : community_billing_cap_slot_machine_other({ limit: limitText })
}

function formatCapacityStripLead(limit: number, kind: PlanCapacityKind): string {
  const limitText = String(limit)
  if (kind === "bot") {
    return limit === 1
      ? community_billing_cap_strip_bot_one({ limit: limitText })
      : community_billing_cap_strip_bot_other({ limit: limitText })
  }
  return limit === 1
    ? community_billing_cap_strip_machine_one({ limit: limitText })
    : community_billing_cap_strip_machine_other({ limit: limitText })
}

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
  const slot = formatCapacitySlot(limit, kind, reconnect)
  const plan = isFounder
    ? community_billing_cap_plan_founder()
    : planName
      ? community_billing_cap_plan_named({ planName })
      : community_billing_cap_plan_current()
  const title = upgradeable
    ? community_billing_cap_title_upgrade({ unit: formatCapacityUnit(limit, kind) })
    : limit === 1
      ? community_billing_cap_title_one({ slot })
      : community_billing_cap_title_other({ slot })
  const isTopTier = !isFounder
    && Boolean(planName)
    && (planId?.toLowerCase() === "house" || (offers !== undefined && offers.length > 0))
  const nonUpgradeLead = isFounder
    ? community_billing_cap_lead_founder({ slot })
    : isTopTier && planName
      ? community_billing_cap_lead_top_tier({ planName, slot })
      : limit === 1
        ? community_billing_cap_lead_using_one({ slot, plan })
        : community_billing_cap_lead_using_other({ slot, plan })
  const description =
    kind === "bot"
      ? upgradeable
        ? limit === 1
          ? community_billing_cap_desc_bot_upgrade_one({ slot, plan })
          : community_billing_cap_desc_bot_upgrade_other({ slot, plan })
        : community_billing_cap_desc_bot_free_slot({ lead: nonUpgradeLead })
      : upgradeable
        ? reconnect
          ? limit === 1
            ? community_billing_cap_desc_reconnect_upgrade_one({ slot, plan })
            : community_billing_cap_desc_reconnect_upgrade_other({ slot, plan })
          : limit === 1
            ? community_billing_cap_desc_machine_upgrade_one({ slot, plan })
            : community_billing_cap_desc_machine_upgrade_other({ slot, plan })
        : reconnect
          ? community_billing_cap_desc_reconnect_disconnect({ lead: nonUpgradeLead })
          : community_billing_cap_desc_machine_remove({ lead: nonUpgradeLead })
  return { tiers, upgradeable, title, description }
}

export function PlanUpgradeTierList({ kind, tiers }: { kind: PlanCapacityKind; tiers: readonly PlanUpgradeTier[] }) {
  if (tiers.length === 0) return null
  return (
    <div data-slot="plan-upgrade-tiers" className="space-y-1 rounded-xl bg-muted/40 p-2">
      {tiers.map((tier) => {
        const botText = formatCapacityUnit(tier.botLimit, "bot")
        const machineText = formatCapacityUnit(tier.machineLimit, "machine")
        return (
          <div key={tier.id} className="flex items-center justify-between gap-4 rounded-lg px-2.5 py-2">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="font-brand text-xl leading-snug font-bold text-foreground">{tier.displayName}</span>
                {tier.priceLabel && <span className="text-xs font-medium text-muted-foreground tabular-nums">{tier.priceLabel}</span>}
              </div>
              <p className="text-xs text-muted-foreground tabular-nums">
                <span>
                  {kind === "machine"
                    ? community_billing_includes_bots({ bots: botText })
                    : `${botText} · ${machineText}`}
                </span>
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
  const maxUnit = formatCapacityUnit(maxLimit, kind)
  const lead = formatCapacityStripLead(summary.limit, kind)
  const detail = tiers.length === 1
    ? community_billing_cap_strip_upgrade_to({ planName: topTier.displayName, unit: maxUnit })
    : community_billing_cap_strip_upgrade_up_to({ unit: maxUnit })
  return (
    <div data-slot="capacity-upgrade-banner" data-testid={testId} className="flex flex-col gap-2.5 rounded-xl border border-dashed border-foreground/20 bg-card/80 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <p className="min-w-0 text-sm text-foreground/75">
        <span className="font-medium text-foreground tabular-nums">{lead}</span>{" "}
        <span>{detail}</span>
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
