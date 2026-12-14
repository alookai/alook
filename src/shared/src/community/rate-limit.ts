import {
  RATE_LIMITS,
  type RateLimitName,
  type RateLimitPolicy,
  type RateLimitResult,
} from "../index"
import { wsDoFetch, type WsDoEnv } from "./ws-do-client"

const MIN_RATE_LIMIT_MAX_MULTIPLIER = 1
const MAX_RATE_LIMIT_MAX_MULTIPLIER = 1000

export interface RateLimitEnv extends WsDoEnv {
  RATE_LIMIT_MAX_MULTIPLIER?: string
}

export type RateLimitWsDoFetch = typeof wsDoFetch

export function resolveRateLimitMaxMultiplier(raw: string | undefined): number {
  const trimmed = raw?.trim()
  if (!trimmed || !/^\d+$/.test(trimmed)) return MIN_RATE_LIMIT_MAX_MULTIPLIER
  const parsed = Number.parseInt(trimmed, 10)
  if (
    !Number.isSafeInteger(parsed)
    || parsed < MIN_RATE_LIMIT_MAX_MULTIPLIER
    || parsed > MAX_RATE_LIMIT_MAX_MULTIPLIER
  ) {
    return MIN_RATE_LIMIT_MAX_MULTIPLIER
  }
  return parsed
}

export async function checkRateLimit(
  env: RateLimitEnv,
  name: RateLimitName,
  key: string,
  overrides?: Partial<RateLimitPolicy>,
  fetcher: RateLimitWsDoFetch = wsDoFetch,
): Promise<RateLimitResult> {
  const policy: RateLimitPolicy = RATE_LIMITS[name]
  const windowMs = overrides?.windowMs ?? policy.windowMs
  const multiplier = resolveRateLimitMaxMultiplier(env.RATE_LIMIT_MAX_MULTIPLIER)
  const max = (overrides?.max ?? policy.max) * multiplier
  const unavailable: RateLimitResult = policy.failClosed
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
