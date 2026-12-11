import type {
  BillingOffer,
  BillingRedirectResponse,
  BillingSubscription,
  BillingSummary,
  PublicPricing,
} from "@alook/shared/billing"

const VALID_INTERVALS = new Set<string>(["month", "year", "week", "day"])
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Invalid ${label}`)
  }
  return value as Record<string, unknown>
}

function expectNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid ${label}`)
  }
  return value
}

function expectNonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid ${label}`)
  }
  return value
}

function expectPositiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid ${label}`)
  }
  return value
}

function expectIsoDatetime(value: unknown, label: string): string {
  if (typeof value !== "string" || !ISO_DATETIME_RE.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error(`Invalid ${label}`)
  }
  return value
}

function parsePlan(value: unknown, label: string): { id: string; displayName: string } {
  const record = asRecord(value, label)
  return {
    id: expectNonEmptyString(record.id, `${label}.id`),
    displayName: expectNonEmptyString(record.displayName, `${label}.displayName`),
  }
}

function parseOffer(value: unknown, index: number): BillingOffer {
  const label = `offers[${index}]`
  const record = asRecord(value, label)
  const interval = record.interval
  if (typeof interval !== "string" || !VALID_INTERVALS.has(interval)) {
    throw new Error(`Invalid ${label}.interval`)
  }
  return {
    priceId: expectNonEmptyString(record.priceId, `${label}.priceId`),
    botLimit: expectNonNegativeInt(record.botLimit, `${label}.botLimit`),
    machineLimit: expectNonNegativeInt(record.machineLimit, `${label}.machineLimit`),
    plan: parsePlan(record.plan, `${label}.plan`),
    unitAmount: expectNonNegativeInt(record.unitAmount, `${label}.unitAmount`),
    currency: expectNonEmptyString(record.currency, `${label}.currency`),
    interval: interval as BillingOffer["interval"],
    intervalCount: expectPositiveInt(record.intervalCount, `${label}.intervalCount`),
  }
}

function parseOffers(value: unknown): BillingOffer[] {
  if (!Array.isArray(value)) throw new Error("Invalid offers")
  return value.map((item, index) => parseOffer(item, index))
}

function parseSubscription(value: unknown): BillingSubscription | null {
  if (value === null) return null
  const record = asRecord(value, "subscription")
  const scheduledRaw = record.scheduledChange
  let scheduledChange: BillingSubscription["scheduledChange"] = null
  if (scheduledRaw !== null) {
    const scheduledRecord = asRecord(scheduledRaw, "subscription.scheduledChange")
    scheduledChange = {
      plan: parsePlan(scheduledRecord.plan, "subscription.scheduledChange.plan"),
      effectiveAt: expectIsoDatetime(scheduledRecord.effectiveAt, "subscription.scheduledChange.effectiveAt"),
    }
  }
  return {
    plan: parsePlan(record.plan, "subscription.plan"),
    status: expectNonEmptyString(record.status, "subscription.status"),
    currentPeriodEnd: record.currentPeriodEnd === null
      ? null
      : expectIsoDatetime(record.currentPeriodEnd, "subscription.currentPeriodEnd"),
    cancelAt: record.cancelAt === null
      ? null
      : expectIsoDatetime(record.cancelAt, "subscription.cancelAt"),
    scheduledChange,
  }
}

export function parsePublicPricing(value: unknown): PublicPricing {
  const record = asRecord(value, "public pricing")
  const freeRecord = asRecord(record.free, "public pricing.free")
  return {
    free: {
      plan: parsePlan(freeRecord.plan, "public pricing.free.plan"),
      botLimit: expectNonNegativeInt(freeRecord.botLimit, "public pricing.free.botLimit"),
      machineLimit: expectNonNegativeInt(freeRecord.machineLimit, "public pricing.free.machineLimit"),
    },
    offers: parseOffers(record.offers),
  }
}

export function parseBillingSummary(value: unknown): BillingSummary {
  const record = asRecord(value, "billing summary")
  if (typeof record.isFounder !== "boolean") {
    throw new Error("Invalid billing summary.isFounder")
  }
  return {
    plan: parsePlan(record.plan, "billing summary.plan"),
    isFounder: record.isFounder,
    offers: parseOffers(record.offers),
    subscription: parseSubscription(record.subscription),
  }
}

export function parseBillingRedirectResponse(value: unknown): BillingRedirectResponse {
  const record = asRecord(value, "billing redirect response")
  const rawUrl = expectNonEmptyString(record.url, "billing redirect response.url")
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error("Invalid billing redirect response.url")
  }
  if (!parsed.protocol) throw new Error("Invalid billing redirect response.url")
  return { url: rawUrl }
}
