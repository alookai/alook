import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it } from "vitest"
import type { BillingOffer } from "@alook/shared"
import { canUpgradePlan, formatOfferCompactPrice, resolveUpgradeTiers } from "./plan-upgrade"

const STUDIO_OFFER: BillingOffer = {
  priceId: "price_studio",
  plan: { id: "studio", displayName: "Studio" },
  botLimit: 10,
  machineLimit: 5,
  unitAmount: 2000,
  currency: "usd",
  interval: "month",
  intervalCount: 1,
}

const STUDIO_YEARLY: BillingOffer = { ...STUDIO_OFFER, priceId: "price_studio_yr", unitAmount: 20000, interval: "year" }

const HOUSE_OFFER: BillingOffer = {
  priceId: "price_house",
  plan: { id: "house", displayName: "House" },
  botLimit: 40,
  machineLimit: 10,
  unitAmount: 4000,
  currency: "usd",
  interval: "month",
  intervalCount: 1,
}

const HOUSE_YEARLY: BillingOffer = { ...HOUSE_OFFER, priceId: "price_house_yr", unitAmount: 40000, interval: "year" }

describe("plan-upgrade", () => {
  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("formats compact prices across whole, fractional, annual, and multi-interval offers", () => {
    expect(formatOfferCompactPrice(STUDIO_OFFER)).toBe("$20/mo")
    expect(formatOfferCompactPrice(HOUSE_OFFER)).toBe("$40/mo")
    expect(formatOfferCompactPrice({ ...STUDIO_OFFER, unitAmount: 1999 })).toBe("$19.99/mo")
    expect(formatOfferCompactPrice({ ...STUDIO_OFFER, unitAmount: 19900, interval: "year" })).toBe("$199/yr")
    expect(formatOfferCompactPrice({ ...STUDIO_OFFER, intervalCount: 3 })).toBe("$20/3 months")
    expect(formatOfferCompactPrice({ ...STUDIO_YEARLY, intervalCount: 2 })).toBe("$200/2 years")
    expect(formatOfferCompactPrice({ ...STUDIO_OFFER, interval: "week" as never, intervalCount: 1 })).toBe("$20/week")
    expect(
      formatOfferCompactPrice({ ...STUDIO_OFFER, interval: "week" as never, intervalCount: 2 }),
    ).toBe("$20/2 weeks")

    setLocale("zh-CN", { reload: false })
    expect(formatOfferCompactPrice(STUDIO_OFFER)).toBe(
      m.community_billing_compact_month({ amount: "US$20" }),
    )
    expect(formatOfferCompactPrice(STUDIO_YEARLY)).toBe(
      m.community_billing_compact_year({ amount: "US$200" }),
    )
    expect(formatOfferCompactPrice({ ...STUDIO_YEARLY, intervalCount: 2 })).toBe(
      m.community_billing_compact_interval({
        amount: "US$200",
        period: m.community_billing_period_year_other({ count: 2 }),
      }),
    )
  })

  it("falls back to static Studio and House tiers before live offers load", () => {
    expect(resolveUpgradeTiers("bot", { limit: 3, plan: { id: "free", displayName: "Free" } })).toEqual([
      { id: "studio", displayName: "Studio", botLimit: 10, machineLimit: 5, priceLabel: null },
      { id: "house", displayName: "House", botLimit: 40, machineLimit: 10, priceLabel: null },
    ])
    expect(resolveUpgradeTiers("bot", { limit: 10, plan: { id: "studio", displayName: "Studio" } })).toEqual([
      { id: "house", displayName: "House", botLimit: 40, machineLimit: 10, priceLabel: null },
    ])
    expect(resolveUpgradeTiers("machine", { limit: 1, plan: { id: "free", displayName: "Free" } })).toEqual([
      { id: "studio", displayName: "Studio", botLimit: 10, machineLimit: 5, priceLabel: null },
      { id: "house", displayName: "House", botLimit: 40, machineLimit: 10, priceLabel: null },
    ])
    expect(resolveUpgradeTiers("machine", { limit: 5, plan: { id: "studio", displayName: "Studio" } })).toEqual([
      { id: "house", displayName: "House", botLimit: 40, machineLimit: 10, priceLabel: null },
    ])
  })

  it("dedupes multi-interval offers per plan preferring monthly and respects empty catalogs", () => {
    expect(
      resolveUpgradeTiers("bot", { limit: 3, plan: { id: "free", displayName: "Free" } }, [HOUSE_YEARLY, STUDIO_YEARLY, STUDIO_OFFER, HOUSE_OFFER]),
    ).toEqual([
      { id: "studio", displayName: "Studio", botLimit: 10, machineLimit: 5, priceLabel: "$20/mo" },
      { id: "house", displayName: "House", botLimit: 40, machineLimit: 10, priceLabel: "$40/mo" },
    ])
    expect(
      resolveUpgradeTiers("bot", { limit: 10, plan: { id: "studio", displayName: "Studio" } }, [HOUSE_YEARLY, HOUSE_OFFER]),
    ).toEqual([
      { id: "house", displayName: "House", botLimit: 40, machineLimit: 10, priceLabel: "$40/mo" },
    ])
    expect(
      resolveUpgradeTiers("bot", { limit: 10, plan: { id: "studio", displayName: "Studio" } }, [HOUSE_YEARLY]),
    ).toEqual([
      { id: "house", displayName: "House", botLimit: 40, machineLimit: 10, priceLabel: "$400/yr" },
    ])
    expect(resolveUpgradeTiers("bot", { limit: 3, plan: { id: "free", displayName: "Free" } }, [])).toEqual([])
  })

  it("returns no upgrade tiers for House, Founder, null summary, or top-tier limits", () => {
    expect(resolveUpgradeTiers("bot", null)).toEqual([])
    expect(resolveUpgradeTiers("bot", { limit: 40, plan: { id: "house", displayName: "House" } }, [STUDIO_OFFER, HOUSE_OFFER])).toEqual([])
    expect(resolveUpgradeTiers("bot", { limit: 40 })).toEqual([])
    expect(resolveUpgradeTiers("machine", { limit: 10, plan: { id: "house", displayName: "House" } })).toEqual([])
    expect(resolveUpgradeTiers("bot", { limit: 3, plan: { id: "free", displayName: "Free" }, isFounder: true }, [STUDIO_OFFER, HOUSE_OFFER])).toEqual([])
    expect(canUpgradePlan("bot", { limit: 3, plan: { id: "free", displayName: "Free" } })).toBe(true)
    expect(canUpgradePlan("bot", { limit: 40, plan: { id: "house", displayName: "House" } })).toBe(false)
    expect(canUpgradePlan("machine", { limit: 1, plan: { id: "free", displayName: "Free" }, isFounder: true })).toBe(false)
    expect(resolveUpgradeTiers("bot", { limit: 3, plan: { id: "self_hosted", displayName: "Self-Hosted" } }, [STUDIO_OFFER, HOUSE_OFFER])).toEqual([])
    expect(canUpgradePlan("machine", { limit: 1, plan: { id: "self_hosted", displayName: "Self-Hosted" } }, [STUDIO_OFFER, HOUSE_OFFER])).toBe(false)
  })
})
