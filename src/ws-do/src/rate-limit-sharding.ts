import {
  RATE_LIMITS,
  resolveRateLimitMaxWindowMs,
  SHARDED_RATE_LIMIT_WINDOW_MAX_MS,
  type RateLimitName,
  type RateLimitPolicy,
  type RateLimitResult,
} from "@alook/shared"

export const RATE_LIMIT_SHARD_COUNT = 16
export const SHARDED_WINDOW_MAX_MS = SHARDED_RATE_LIMIT_WINDOW_MAX_MS
export const MAX_KEYS_PER_SCOPE_PER_SHARD = 4_096
export const MAX_SCOPES_PER_SHARD = 64

const SHARD_PREFIX = "wnam-shard:"
const SWEEP_THRESHOLD = 256
const SWEEP_INTERVAL_MS = 10_000
const EVICT_OLDEST_ON_FULL_SCOPES = new Set(["webhook:coalesce"])

interface HotWindowEntry {
  count: number
  windowStart: number
  windowEnd: number
}

interface ScopeBucket {
  entries: Map<string, HotWindowEntry>
  singleHitKeys: Set<string>
  belowMaxKeys: Set<string>
  earliestExpiryMs: number
  earliestExpiryDirty: boolean
  latestExpiryMs: number
  lastSweepAt: number
}

export function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}

function getKnownRateLimitPolicy(
  scope?: string,
): { name: RateLimitName; policy: RateLimitPolicy } | null {
  if (!scope || !Object.hasOwn(RATE_LIMITS, scope)) return null
  const name = scope as RateLimitName
  return { name, policy: RATE_LIMITS[name] }
}

export function isShardedOnlyPolicy(scope: string): boolean {
  return getKnownRateLimitPolicy(scope)?.policy.storage === "sharded"
}

export function isShardedFixedWindow(windowMs: number, scope?: string): boolean {
  if (!isPositiveFiniteNumber(windowMs)) return false
  const known = getKnownRateLimitPolicy(scope)
  if (known) {
    if (known.policy.storage !== "sharded") return false
    return windowMs <= resolveRateLimitMaxWindowMs(known.name)
  }
  return windowMs <= SHARDED_WINDOW_MAX_MS
}

function hashShardInput(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  hash ^= hash >>> 16
  hash = Math.imul(hash, 0x85ebca6b)
  hash ^= hash >>> 13
  hash = Math.imul(hash, 0xc2b2ae35)
  hash ^= hash >>> 16
  return hash >>> 0
}

export function resolveRateLimitShardName(scope: string, key: string, shardSalt = ""): string {
  const framed = shardSalt.length > 0
    ? `${shardSalt.length}:${shardSalt}:${scope.length}:${scope}:${key}`
    : `${scope.length}:${scope}:${key}`
  const shardIndex = hashShardInput(framed) % RATE_LIMIT_SHARD_COUNT
  return `${SHARD_PREFIX}${shardIndex}`
}

function toRetryAfterSec(expiryMs: number, now: number): number {
  return Math.max(1, Math.ceil((expiryMs - now) / 1000))
}

export class ShardedFixedWindowStore {
  private readonly scopes = new Map<string, ScopeBucket>()
  private readonly maxKeysPerScope: number
  private readonly maxScopes: number
  private earliestScopeExpiryMs = Number.POSITIVE_INFINITY

  constructor(options?: { maxKeysPerScope?: number; maxScopes?: number }) {
    this.maxKeysPerScope = options?.maxKeysPerScope ?? MAX_KEYS_PER_SCOPE_PER_SHARD
    this.maxScopes = options?.maxScopes ?? MAX_SCOPES_PER_SHARD
  }

  private sweepScope(bucket: ScopeBucket, now: number): void {
    let earliest = Number.POSITIVE_INFINITY
    let latest = 0
    for (const [entryKey, entry] of bucket.entries) {
      if (now >= entry.windowEnd) {
        bucket.entries.delete(entryKey)
        bucket.singleHitKeys.delete(entryKey)
        bucket.belowMaxKeys.delete(entryKey)
        continue
      }
      if (entry.windowEnd < earliest) earliest = entry.windowEnd
      if (entry.windowEnd > latest) latest = entry.windowEnd
    }
    bucket.earliestExpiryMs = earliest
    bucket.earliestExpiryDirty = false
    bucket.latestExpiryMs = latest
    bucket.lastSweepAt = now
  }

  private evictOldestSingleHit(bucket: ScopeBucket, scope: string, max: number): boolean {
    let victimKey = EVICT_OLDEST_ON_FULL_SCOPES.has(scope)
      ? bucket.entries.keys().next().value
      : max > 1
        ? bucket.singleHitKeys.values().next().value
        : undefined
    if (victimKey === undefined && max > 1) {
      for (const candidate of bucket.belowMaxKeys) {
        const entry = bucket.entries.get(candidate)
        if (!entry || entry.count >= max) {
          bucket.belowMaxKeys.delete(candidate)
          continue
        }
        victimKey = candidate
        break
      }
    }
    if (victimKey === undefined) {
      if (bucket.earliestExpiryDirty) {
        let earliest = Number.POSITIVE_INFINITY
        for (const entry of bucket.entries.values()) {
          if (entry.windowEnd < earliest) earliest = entry.windowEnd
        }
        bucket.earliestExpiryMs = earliest
        bucket.earliestExpiryDirty = false
      }
      return false
    }
    bucket.singleHitKeys.delete(victimKey)
    bucket.belowMaxKeys.delete(victimKey)
    const evicted = bucket.entries.get(victimKey)
    bucket.entries.delete(victimKey)
    if (evicted && evicted.windowEnd <= bucket.earliestExpiryMs) {
      bucket.earliestExpiryDirty = true
    }
    return true
  }

  private pruneExpiredScopes(now: number): void {
    let earliestScopeExpiry = Number.POSITIVE_INFINITY
    for (const [scopeName, bucket] of this.scopes) {
      if (now >= bucket.earliestExpiryMs) {
        this.sweepScope(bucket, now)
      }
      if (bucket.entries.size === 0) {
        this.scopes.delete(scopeName)
        continue
      }
      if (bucket.latestExpiryMs < earliestScopeExpiry) {
        earliestScopeExpiry = bucket.latestExpiryMs
      }
    }
    this.earliestScopeExpiryMs = earliestScopeExpiry
  }

  private getOrCreateScope(scope: string, now: number): ScopeBucket | null {
    const existing = this.scopes.get(scope)
    if (existing) return existing

    if (this.scopes.size >= this.maxScopes) {
      if (now < this.earliestScopeExpiryMs) {
        return null
      }
      this.pruneExpiredScopes(now)
      if (this.scopes.size >= this.maxScopes) {
        return null
      }
    }

    const bucket: ScopeBucket = {
      entries: new Map(),
      singleHitKeys: new Set(),
      belowMaxKeys: new Set(),
      earliestExpiryMs: Number.POSITIVE_INFINITY,
      earliestExpiryDirty: false,
      latestExpiryMs: 0,
      lastSweepAt: now,
    }
    this.scopes.set(scope, bucket)
    return bucket
  }

  check(
    scope: string,
    key: string,
    windowMs: number,
    max: number,
    now: number = Date.now(),
  ): RateLimitResult {
    const bucket = this.getOrCreateScope(scope, now)
    if (!bucket) {
      return {
        allowed: false,
        retryAfterSec: toRetryAfterSec(this.earliestScopeExpiryMs, now),
      }
    }

    const existing = bucket.entries.get(key)
    if (existing) {
      if (now - existing.windowStart >= windowMs) {
        const windowEnd = now + windowMs
        if (EVICT_OLDEST_ON_FULL_SCOPES.has(scope)) {
          bucket.entries.delete(key)
          bucket.entries.set(key, { count: 1, windowStart: now, windowEnd })
        } else {
          existing.count = 1
          existing.windowStart = now
          existing.windowEnd = windowEnd
        }
        bucket.belowMaxKeys.delete(key)
        bucket.singleHitKeys.delete(key)
        bucket.singleHitKeys.add(key)
        if (bucket.entries.size === 1) {
          bucket.earliestExpiryMs = windowEnd
          bucket.earliestExpiryDirty = false
          bucket.latestExpiryMs = windowEnd
          if (windowEnd < this.earliestScopeExpiryMs) {
            this.earliestScopeExpiryMs = windowEnd
          }
        } else {
          if (windowEnd < bucket.earliestExpiryMs) bucket.earliestExpiryMs = windowEnd
          if (windowEnd > bucket.latestExpiryMs) bucket.latestExpiryMs = windowEnd
        }
        return { allowed: true }
      }

      const prevEnd = existing.windowEnd
      const clampedEnd = Math.min(prevEnd, existing.windowStart + windowMs)
      if (clampedEnd < prevEnd) {
        existing.windowEnd = clampedEnd
        if (clampedEnd < bucket.earliestExpiryMs) {
          bucket.earliestExpiryMs = clampedEnd
        }
        if (bucket.entries.size === 1) {
          bucket.latestExpiryMs = clampedEnd
        }
        if (clampedEnd < this.earliestScopeExpiryMs) {
          this.earliestScopeExpiryMs = clampedEnd
        }
      }

      if (existing.count >= max) {
        return {
          allowed: false,
          retryAfterSec: toRetryAfterSec(existing.windowStart + windowMs, now),
        }
      }

      existing.count += 1
      if (existing.count === 2) {
        bucket.singleHitKeys.delete(key)
      }
      if (existing.count >= max) {
        bucket.belowMaxKeys.delete(key)
      } else if (existing.count >= 2) {
        bucket.belowMaxKeys.add(key)
      }
      return { allowed: true }
    }

    if (
      bucket.entries.size >= SWEEP_THRESHOLD
      && bucket.entries.size < this.maxKeysPerScope
      && now - bucket.lastSweepAt >= SWEEP_INTERVAL_MS
      && now >= bucket.earliestExpiryMs
    ) {
      this.sweepScope(bucket, now)
    }

    if (bucket.entries.size >= this.maxKeysPerScope) {
      if (now >= bucket.earliestExpiryMs) {
        this.sweepScope(bucket, now)
      }
      if (bucket.entries.size >= this.maxKeysPerScope) {
        if (!this.evictOldestSingleHit(bucket, scope, max)) {
          return {
            allowed: false,
            retryAfterSec: toRetryAfterSec(bucket.earliestExpiryMs, now),
          }
        }
      }
    }

    const windowEnd = now + windowMs
    const wasEmpty = bucket.entries.size === 0
    bucket.entries.set(key, { count: 1, windowStart: now, windowEnd })
    bucket.singleHitKeys.add(key)
    if (wasEmpty) {
      bucket.earliestExpiryMs = windowEnd
      bucket.latestExpiryMs = windowEnd
      if (windowEnd < this.earliestScopeExpiryMs) {
        this.earliestScopeExpiryMs = windowEnd
      }
    } else {
      if (windowEnd < bucket.earliestExpiryMs) bucket.earliestExpiryMs = windowEnd
      if (windowEnd > bucket.latestExpiryMs) bucket.latestExpiryMs = windowEnd
    }
    return { allowed: true }
  }
}
