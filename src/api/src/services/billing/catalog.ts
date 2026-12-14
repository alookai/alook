import { BillingOfferSchema, PublicPricingSchema } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import type Stripe from "stripe"
import type { ApiEnv } from "../../types"
import { ApiBillingError, assertStripeMode } from "./client"

type Mapping = Awaited<ReturnType<typeof queries.billing.listPrices>>[number]

export async function getCatalog(db: Database) {
  return queries.billing.listPrices(db, true)
}

async function offerFor(
  stripe: Stripe,
  env: Pick<ApiEnv, "STRIPE_SECRET_KEY">,
  mapping: Mapping,
) {
  const price = await stripe.prices.retrieve(mapping.priceId, { expand: ["product"] })
  assertStripeMode(env, price)
  const product = price.product
  if (
    !price.active
    || !price.recurring
    || price.type !== "recurring"
    || price.unit_amount === null
    || typeof product === "string"
    || product.deleted
    || !product.active
  ) {
    return null
  }
  return BillingOfferSchema.parse({
    priceId: price.id,
    plan: { id: mapping.planId, displayName: mapping.displayName },
    botLimit: mapping.botLimit,
    machineLimit: mapping.machineLimit,
    unitAmount: price.unit_amount,
    currency: price.currency,
    interval: price.recurring.interval,
    intervalCount: price.recurring.interval_count,
  })
}

export async function getOffers(
  db: Database,
  stripe: () => Stripe,
  env: Pick<ApiEnv, "STRIPE_SECRET_KEY">,
) {
  const mappings = await queries.billing.listPrices(db)
  if (mappings.length === 0) return []
  const client = stripe()
  const offers = await Promise.all(mappings.map((mapping) => offerFor(client, env, mapping)))
  return offers.filter((offer) => offer !== null)
}

export async function getPublicPricing(
  db: Database,
  stripe: () => Stripe,
  env: Pick<ApiEnv, "STRIPE_SECRET_KEY">,
) {
  const [free, offers] = await Promise.all([
    queries.billing.getDefaultPlanOffer(db),
    getOffers(db, stripe, env),
  ])
  return PublicPricingSchema.parse({ free, offers })
}

export async function requireOffer(
  db: Database,
  stripe: Stripe,
  env: Pick<ApiEnv, "STRIPE_SECRET_KEY">,
  priceId: string,
) {
  const mapping = (await queries.billing.listPrices(db)).find((item) => item.priceId === priceId)
  const offer = mapping ? await offerFor(stripe, env, mapping) : null
  if (!offer) throw new ApiBillingError("BILLING_PRICE_UNAVAILABLE", 400)
  return offer
}
