import { wsDoFetch } from "@/lib/broadcast"
import type { RateLimitName, RateLimitPolicy, RateLimitResult } from "@alook/shared"
import {
  checkRateLimit as sharedCheckRateLimit,
  resolveRateLimitMaxMultiplier,
} from "@alook/shared/rate-limit"

export { resolveRateLimitMaxMultiplier }
export type { RateLimitName, RateLimitPolicy, RateLimitResult }

export async function checkRateLimit(
  env: Env,
  name: RateLimitName,
  key: string,
  overrides?: Partial<RateLimitPolicy>,
): Promise<RateLimitResult> {
  return sharedCheckRateLimit(
    env,
    name,
    key,
    overrides,
    (targetEnv, path, init, opts) => wsDoFetch(targetEnv as Env, path, init, opts),
  )
}
