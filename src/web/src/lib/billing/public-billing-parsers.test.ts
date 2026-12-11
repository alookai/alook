import { describe, expect, it } from "vitest"
import {
  BillingRedirectResponseSchema,
  BillingSummarySchema,
  PublicPricingSchema,
} from "@alook/shared/billing"
import {
  parseBillingRedirectResponse,
  parseBillingSummary,
  parsePublicPricing,
} from "./public-billing-parsers"

const validOffer = {
  priceId: "price_studio_1",
  botLimit: 10,
  machineLimit: 5,
  plan: { id: "studio", displayName: "Studio" },
  unitAmount: 2000,
  currency: "usd",
  interval: "month" as const,
  intervalCount: 1,
}

const validPublicPricing = {
  free: {
    plan: { id: "free", displayName: "Free" },
    botLimit: 3,
    machineLimit: 1,
  },
  offers: [validOffer],
}

const validSummary = {
  plan: { id: "studio", displayName: "Studio" },
  isFounder: false,
  offers: [validOffer],
  subscription: {
    plan: { id: "studio", displayName: "Studio" },
    status: "active",
    currentPeriodEnd: "2027-01-01T00:00:00.000Z",
    cancelAt: null,
    scheduledChange: {
      plan: { id: "house", displayName: "House" },
      effectiveAt: "2027-02-01T00:00:00Z",
    },
  },
}

describe("public-billing-parsers", () => {
  it("matches PublicPricingSchema on valid payloads and strips extra keys", () => {
    const withExtra = { ...validPublicPricing, extra: true }
    expect(parsePublicPricing(withExtra)).toEqual(PublicPricingSchema.parse(withExtra))
  })

  it("rejects malformed PublicPricing payloads", () => {
    for (const bad of [
      null,
      {},
      { ...validPublicPricing, free: { ...validPublicPricing.free, botLimit: -1 } },
      { ...validPublicPricing, free: { ...validPublicPricing.free, machineLimit: 1.5 } },
      { ...validPublicPricing, offers: [{ ...validOffer, interval: "decade" }] },
      { ...validPublicPricing, offers: [{ ...validOffer, intervalCount: 0 }] },
      { ...validPublicPricing, offers: [{ ...validOffer, priceId: "" }] },
    ]) {
      expect(() => parsePublicPricing(bad)).toThrow()
      expect(PublicPricingSchema.safeParse(bad).success).toBe(false)
    }
  })

  it("matches BillingSummarySchema on valid payloads and strips DisplayReadProof observed flag", () => {
    const withObserved = { ...validSummary, observed: true }
    expect(parseBillingSummary(withObserved)).toEqual(BillingSummarySchema.parse(withObserved))
    expect(parseBillingSummary({ ...validSummary, subscription: null })).toEqual(
      BillingSummarySchema.parse({ ...validSummary, subscription: null }),
    )
  })

  it("rejects malformed BillingSummary payloads", () => {
    for (const bad of [
      null,
      { ...validSummary, isFounder: "yes" },
      { ...validSummary, subscription: { ...validSummary.subscription, currentPeriodEnd: "not-a-date" } },
      { ...validSummary, subscription: { ...validSummary.subscription, scheduledChange: { plan: { id: "house", displayName: "House" }, effectiveAt: "2027-02-01" } } },
    ]) {
      expect(() => parseBillingSummary(bad)).toThrow()
      expect(BillingSummarySchema.safeParse(bad).success).toBe(false)
    }
  })

  it("matches BillingRedirectResponseSchema on valid and invalid URLs", () => {
    const valid = { url: "https://checkout.stripe.com/c/pay/cs_test_123" }
    expect(parseBillingRedirectResponse(valid)).toEqual(BillingRedirectResponseSchema.parse(valid))
    for (const bad of [null, {}, { url: "" }, { url: "not a url" }]) {
      expect(() => parseBillingRedirectResponse(bad)).toThrow()
      expect(BillingRedirectResponseSchema.safeParse(bad).success).toBe(false)
    }
  })
})
