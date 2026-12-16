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

type PublicPricing = ReturnType<typeof PublicPricingSchema.parse>

const PUBLIC_PRICING_TTL_MS = 60_000
const PUBLIC_PRICING_CACHE_MAX_ENTRIES = 8
const publicPricingCache = new Map<string, { value: PublicPricing; expiresAt: number }>()
const inFlightPublicPricing = new Map<string, Promise<PublicPricing>>()

function publicPricingCacheKey(env: Pick<ApiEnv, "STRIPE_SECRET_KEY">): string {
  return env.STRIPE_SECRET_KEY ?? ""
}

function writePublicPricingCache(key: string, value: PublicPricing, nowMs: number): void {
  if (!publicPricingCache.has(key) && publicPricingCache.size >= PUBLIC_PRICING_CACHE_MAX_ENTRIES) {
    const oldestKey = publicPricingCache.keys().next().value
    if (oldestKey !== undefined) publicPricingCache.delete(oldestKey)
  }
  publicPricingCache.set(key, { value, expiresAt: nowMs + PUBLIC_PRICING_TTL_MS })
}

export function clearPublicPricingCache(): void {
  publicPricingCache.clear()
  inFlightPublicPricing.clear()
}

export async function getPublicPricing(
  db: Database,
  stripe: () => Stripe,
  env: Pick<ApiEnv, "STRIPE_SECRET_KEY">,
  options?: { onCacheMiss?: () => Promise<void> },
): Promise<PublicPricing> {
  const key = publicPricingCacheKey(env)
  const nowMs = Date.now()
  const cached = publicPricingCache.get(key)
  if (cached && cached.expiresAt > nowMs) {
    return cached.value
  }
  if (cached) publicPricingCache.delete(key)

  const existingBeforeMiss = inFlightPublicPricing.get(key)
  if (existingBeforeMiss) return existingBeforeMiss

  if (options?.onCacheMiss) {
    await options.onCacheMiss()
    const cachedAfterMiss = publicPricingCache.get(key)
    if (cachedAfterMiss && cachedAfterMiss.expiresAt > Date.now()) {
      return cachedAfterMiss.value
    }
  }

  const existing = inFlightPublicPricing.get(key)
  if (existing) return existing

  const pending = (async () => {
    const [free, offers] = await Promise.all([
      queries.billing.getDefaultPlanOffer(db),
      getOffers(db, stripe, env),
    ])
    const parsed = PublicPricingSchema.parse({ free, offers })
    writePublicPricingCache(key, parsed, Date.now())
    return parsed
  })().finally(() => {
    if (inFlightPublicPricing.get(key) === pending) {
      inFlightPublicPricing.delete(key)
    }
  })

  inFlightPublicPricing.set(key, pending)
  return pending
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
