import * as m from "#paraglide/messages"
import { getLocale } from "#paraglide/runtime"
import { isSelfHostedPlan, type BillingOffer } from "@alook/shared"

export type PlanCapacityKind = "bot" | "machine"

export type PlanCapacityRef = {
  limit: number
  ownedCount?: number
  plan?: { id: string; displayName: string }
  isFounder?: boolean
}

export type PlanUpgradeTier = {
  id: string
  displayName: string
  botLimit: number
  machineLimit: number
  priceLabel: string | null
}

const FALLBACK_TIERS: readonly PlanUpgradeTier[] = [
  { id: "studio", displayName: "Studio", botLimit: 10, machineLimit: 5, priceLabel: null },
  { id: "house", displayName: "House", botLimit: 40, machineLimit: 10, priceLabel: null },
]

const tierLimit = (tier: Pick<PlanUpgradeTier, "botLimit" | "machineLimit">, kind: PlanCapacityKind) =>
  kind === "bot" ? tier.botLimit : tier.machineLimit

const isMonthly = (offer: BillingOffer) => offer.interval === "month" && offer.intervalCount === 1

export function formatOfferCompactPrice(offer: BillingOffer): string {
  const currency = offer.currency.toUpperCase()
  const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2
  const value = offer.unitAmount / 10 ** digits
  const amount = new Intl.NumberFormat(getLocale(), {
    style: "currency",
    currency,
    maximumFractionDigits: Number.isInteger(value) ? 0 : digits,
  }).format(value)
  if (offer.intervalCount === 1) {
    if (offer.interval === "month") return m.community_billing_compact_month({ amount })
    if (offer.interval === "year") return m.community_billing_compact_year({ amount })
    return m.community_billing_compact_interval({ amount, period: offer.interval })
  }
  const period = offer.interval === "month"
    ? m.community_billing_period_month_other({ count: offer.intervalCount })
    : offer.interval === "year"
      ? m.community_billing_period_year_other({ count: offer.intervalCount })
      : `${offer.intervalCount} ${offer.interval}s`
  return m.community_billing_compact_interval({ amount, period })
}

export function resolveUpgradeTiers(kind: PlanCapacityKind, summary?: PlanCapacityRef | null, offers?: readonly BillingOffer[]): PlanUpgradeTier[] {
  if (!summary || summary.isFounder || isSelfHostedPlan(summary.plan)) return []
  const currentId = summary.plan?.id.toLowerCase() ?? null
  if (offers !== undefined) {
    const eligible = offers
      .filter((offer) => tierLimit(offer, kind) > summary.limit && offer.plan.id.toLowerCase() !== currentId)
      .sort((a, b) => tierLimit(a, kind) - tierLimit(b, kind))
    const byPlan = new Map<string, BillingOffer>()
    for (const offer of eligible) {
      const key = offer.plan.id.toLowerCase()
      const prev = byPlan.get(key)
      if (!prev || (!isMonthly(prev) && isMonthly(offer))) byPlan.set(key, offer)
    }
    return [...byPlan.values()].map((offer) => ({
      id: offer.plan.id,
      displayName: offer.plan.displayName,
      botLimit: offer.botLimit,
      machineLimit: offer.machineLimit,
      priceLabel: formatOfferCompactPrice(offer),
    }))
  }
  if (currentId === "house") return []
  return FALLBACK_TIERS.filter((tier) => tierLimit(tier, kind) > summary.limit && tier.id !== currentId)
}

export const canUpgradePlan = (kind: PlanCapacityKind, summary?: PlanCapacityRef | null, offers?: readonly BillingOffer[]): boolean =>
  resolveUpgradeTiers(kind, summary, offers).length > 0
