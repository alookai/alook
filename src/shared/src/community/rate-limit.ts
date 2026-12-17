import {
  clampRateLimitWindowMs,
  parseStrictPositiveInt,
  RATE_LIMITS,
  type RateLimitName,
  type RateLimitPolicy,
  type RateLimitResult,
} from "../lib/rate-limits"
import { wsDoFetch, type WsDoEnv } from "./ws-do-client"

const MIN_RATE_LIMIT_MAX_MULTIPLIER = 1
const MAX_RATE_LIMIT_MAX_MULTIPLIER = 1000

export interface RateLimitEnv extends WsDoEnv {
  RATE_LIMIT_MAX_MULTIPLIER?: string
}

export type RateLimitWsDoFetch = typeof wsDoFetch

export function resolveRateLimitMaxMultiplier(raw: string | undefined): number {
  return parseStrictPositiveInt(raw, MIN_RATE_LIMIT_MAX_MULTIPLIER, MAX_RATE_LIMIT_MAX_MULTIPLIER)
}

export async function checkRateLimit(
  env: RateLimitEnv,
  name: RateLimitName,
  key: string,
  overrides?: Partial<Pick<RateLimitPolicy, "windowMs" | "max" | "failClosed" | "ignoreMultiplier">>,
  fetcher: RateLimitWsDoFetch = wsDoFetch,
): Promise<RateLimitResult> {
  const policy: RateLimitPolicy = RATE_LIMITS[name]
  const windowMs = clampRateLimitWindowMs(name, overrides?.windowMs)
  const ignoreMultiplier = overrides?.ignoreMultiplier ?? policy.ignoreMultiplier === true
  const multiplier = ignoreMultiplier
    ? 1
    : resolveRateLimitMaxMultiplier(env.RATE_LIMIT_MAX_MULTIPLIER)
  const rawMax = overrides?.max
  const baseMax =
    typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax >= 1
      ? Math.trunc(rawMax)
      : policy.max
  const scaled = baseMax * multiplier
  const max = Number.isSafeInteger(scaled) && scaled >= 1 ? scaled : policy.max * multiplier
  const failClosed = overrides?.failClosed ?? policy.failClosed === true
  const unavailable: RateLimitResult = failClosed
    ? { allowed: false, retryAfterSec: 60 }
    : { allowed: true }
  try {
    const res = await fetcher(
      env,
      "/rate-limit/check",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, key, windowMs, max }),
      },
      { label: `${name}:${key}`, type: "rate-limit" },
    )
    if (!res.ok) return unavailable
    return (await res.json()) as RateLimitResult
  } catch {
    return unavailable
  }
}
