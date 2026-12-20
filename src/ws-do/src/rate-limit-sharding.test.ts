import { resolveRateLimitMaxWindowMs } from "@alook/shared"
import { describe, expect, it, vi } from "vitest"
import {
  isPositiveFiniteNumber,
  isShardedFixedWindow,
  MAX_KEYS_PER_SCOPE_PER_SHARD,
  MAX_SCOPES_PER_SHARD,
  RATE_LIMIT_SHARD_COUNT,
  resolveRateLimitShardName,
  SHARDED_WINDOW_MAX_MS,
  ShardedFixedWindowStore,
} from "./rate-limit-sharding"

describe("rate-limit sharding", () => {
  it("validates positive finite numbers and short fixed-window boundaries", () => {
    expect(isPositiveFiniteNumber(1)).toBe(true)
    expect(isPositiveFiniteNumber(0.5)).toBe(true)
    expect(isPositiveFiniteNumber(0)).toBe(false)
    expect(isPositiveFiniteNumber(-1)).toBe(false)
    expect(isPositiveFiniteNumber(Number.NaN)).toBe(false)
    expect(isPositiveFiniteNumber(Number.POSITIVE_INFINITY)).toBe(false)
    expect(isPositiveFiniteNumber("1000")).toBe(false)

    expect(isShardedFixedWindow(1)).toBe(true)
    expect(isShardedFixedWindow(10_000)).toBe(true)
    expect(isShardedFixedWindow(SHARDED_WINDOW_MAX_MS)).toBe(true)
    expect(isShardedFixedWindow(SHARDED_WINDOW_MAX_MS + 1)).toBe(false)
    expect(isShardedFixedWindow(3_600_000)).toBe(false)
    expect(isShardedFixedWindow(120_000, "webhook:ingest")).toBe(false)
    expect(isShardedFixedWindow(120_000, "auth:otpSend")).toBe(false)
    const coalesceMaxMs = resolveRateLimitMaxWindowMs("webhook:coalesce")
    expect(isShardedFixedWindow(120_000, "webhook:coalesce")).toBe(true)
    expect(isShardedFixedWindow(coalesceMaxMs, "webhook:coalesce")).toBe(true)
    expect(isShardedFixedWindow(coalesceMaxMs + 1, "webhook:coalesce")).toBe(false)
    expect(isShardedFixedWindow(3_600_000, "auth:otpSendDomain")).toBe(true)
    expect(isShardedFixedWindow(3_600_001, "auth:otpSendDomain")).toBe(false)
    expect(isShardedFixedWindow(600_000, "auth:otpSendIp")).toBe(true)
    expect(isShardedFixedWindow(900_000, "auth:otpVerifyIp")).toBe(true)
    expect(isShardedFixedWindow(600_000, "community:inviteJoinIp")).toBe(true)
    expect(isShardedFixedWindow(3_600_000, "newsletter:subscribe")).toBe(true)
    expect(isShardedFixedWindow(10_001, "community:msgSend")).toBe(false)
    expect(isShardedFixedWindow(30_000, "community:feedback")).toBe(false)
    expect(isShardedFixedWindow(3_600_000, "community:feedback")).toBe(false)
    expect(isShardedFixedWindow(0)).toBe(false)
    expect(isShardedFixedWindow(-10)).toBe(false)
  })

  it("maps keys deterministically into [0, 15] with balanced spread across sequential IDs", () => {
    const counts = new Array<number>(RATE_LIMIT_SHARD_COUNT).fill(0)
    for (let i = 0; i < 300; i += 1) {
      const key = `loadtest_user_${String(i).padStart(3, "0")}`
      const name = resolveRateLimitShardName("community:msgSend", key)
      expect(name).toBe(resolveRateLimitShardName("community:msgSend", key))
      const match = /^wnam-shard:(\d+)$/.exec(name)
      expect(match).not.toBeNull()
      const idx = Number(match![1])
      expect(idx).toBeGreaterThanOrEqual(0)
      expect(idx).toBeLessThan(RATE_LIMIT_SHARD_COUNT)
      counts[idx] += 1
    }
    expect(counts.every((count) => count >= 5 && count <= 40)).toBe(true)
  })

  it("isolates scopes and keys containing colons without delimiter collisions", () => {
    const store = new ShardedFixedWindowStore()
    expect(store.check("a:b", "c", 10_000, 1, 1_000)).toEqual({ allowed: true })
    expect(store.check("a:b", "c", 10_000, 1, 1_001)).toEqual({ allowed: false, retryAfterSec: 10 })
    expect(store.check("a", "b:c", 10_000, 1, 1_001)).toEqual({ allowed: true })
  })

  it("enforces exact fixed-window caps, rollover, and Retry-After semantics", () => {
    const store = new ShardedFixedWindowStore()
    expect(store.check("community:msgSend", "u1", 10_000, 2, 1_000)).toEqual({ allowed: true })
    expect(store.check("community:msgSend", "u1", 10_000, 2, 4_200)).toEqual({ allowed: true })
    expect(store.check("community:msgSend", "u1", 10_000, 2, 4_201)).toEqual({
      allowed: false,
      retryAfterSec: 7,
    })
    expect(store.check("community:msgSend", "u1", 10_000, 2, 10_999)).toEqual({
      allowed: false,
      retryAfterSec: 1,
    })
    expect(store.check("community:msgSend", "u1", 10_000, 2, 11_000)).toEqual({ allowed: true })
  })

  it("clamps windowEnd and updates earliestExpiryMs when windowMs shrinks mid-window", () => {
    const store = new ShardedFixedWindowStore({ maxKeysPerScope: 1 })
    expect(store.check("auth:otpSend", "u1", 60_000, 2, 1_000)).toEqual({ allowed: true })
    expect(store.check("auth:otpSend", "u1", 10_000, 2, 2_000)).toEqual({ allowed: true })
    expect(store.check("auth:otpSend", "u1", 10_000, 2, 2_500)).toEqual({
      allowed: false,
      retryAfterSec: 9,
    })
    expect(store.check("auth:otpSend", "u2", 10_000, 2, 2_500)).toEqual({
      allowed: false,
      retryAfterSec: 9,
    })
    expect(store.check("auth:otpSend", "u2", 10_000, 2, 11_000)).toEqual({ allowed: true })
  })

  it("evicts oldest 1-hit keys in O(1) without evicting count >= 2 victims or active rate-limited keys (RedTeam #8 / P1-5)", () => {
    const store = new ShardedFixedWindowStore({ maxKeysPerScope: 4 })
    // Victim at count = max - 1 (2 of 3) and active abuser at max (3 of 3)
    expect(store.check("community:publicPageOpen", "near_limit_victim", 60_000, 3, 10_000)).toEqual({ allowed: true })
    expect(store.check("community:publicPageOpen", "near_limit_victim", 60_000, 3, 10_001)).toEqual({ allowed: true })
    expect(store.check("community:publicPageOpen", "abuser", 60_000, 3, 10_002)).toEqual({ allowed: true })
    expect(store.check("community:publicPageOpen", "abuser", 60_000, 3, 10_003)).toEqual({ allowed: true })
    expect(store.check("community:publicPageOpen", "abuser", 60_000, 3, 10_004)).toEqual({ allowed: true })
    expect(store.check("community:publicPageOpen", "abuser", 60_000, 3, 10_005)).toEqual({
      allowed: false,
      retryAfterSec: 60,
    })

    // Attacker floods remaining slots with 1-hit synthetic keys
    const mapIterSpy = vi.spyOn(Map.prototype, Symbol.iterator)
    try {
      for (let i = 0; i < 20; i += 1) {
        expect(store.check("community:publicPageOpen", `flood_${i}`, 60_000, 3, 10_010 + i)).toEqual({
          allowed: true,
        })
      }
      // Strict O(1) eviction — never scans the Map!
      expect(mapIterSpy).not.toHaveBeenCalled()
    } finally {
      mapIterSpy.mockRestore()
    }

    // Legitimate unseen user evicts oldest 1-hit key and is allowed
    expect(store.check("community:publicPageOpen", "legit_user", 60_000, 3, 10_040)).toEqual({
      allowed: true,
    })
    // Victim at count = max - 1 was NEVER evicted/reset: 3rd hit succeeds, 4th hit is rate-limited!
    expect(store.check("community:publicPageOpen", "near_limit_victim", 60_000, 3, 10_041)).toEqual({
      allowed: true,
    })
    expect(store.check("community:publicPageOpen", "near_limit_victim", 60_000, 3, 10_042)).toEqual({
      allowed: false,
      retryAfterSec: 60,
    })
    // Active abuser remains blocked
    expect(store.check("community:publicPageOpen", "abuser", 60_000, 3, 10_043)).toEqual({
      allowed: false,
      retryAfterSec: 60,
    })
  })

  it("evaluates existing keys in place at cap and fast-rejects unseen keys in O(1) when all slots have count >= 2", () => {
    const store = new ShardedFixedWindowStore()
    for (let i = 0; i < MAX_KEYS_PER_SCOPE_PER_SHARD; i += 1) {
      expect(store.check("community:pageOpen", `ip_${i}`, 60_000, 2, 10_000)).toEqual({
        allowed: true,
      })
      expect(store.check("community:pageOpen", `ip_${i}`, 60_000, 2, 10_001)).toEqual({
        allowed: true,
      })
    }

    expect(store.check("community:pageOpen", "ip_0", 60_000, 2, 15_001)).toEqual({
      allowed: false,
      retryAfterSec: 55,
    })

    const mapIterSpy = vi.spyOn(Map.prototype, Symbol.iterator)
    try {
      expect(store.check("community:pageOpen", "unseen_0", 60_000, 2, 19_000)).toEqual({
        allowed: false,
        retryAfterSec: 51,
      })
      expect(store.check("community:pageOpen", "unseen_1", 60_000, 2, 20_000)).toEqual({
        allowed: false,
        retryAfterSec: 50,
      })
      expect(store.check("community:pageOpen", "unseen_2", 60_000, 2, 69_999)).toEqual({
        allowed: false,
        retryAfterSec: 1,
      })
      expect(mapIterSpy).not.toHaveBeenCalled()

      expect(store.check("community:msgSend", "user_1", 10_000, 30, 20_000)).toEqual({
        allowed: true,
      })

      expect(store.check("community:pageOpen", "unseen_3", 60_000, 2, 70_000)).toEqual({
        allowed: true,
      })
      expect(mapIterSpy).toHaveBeenCalledTimes(1)
    } finally {
      mapIterSpy.mockRestore()
    }
  })

  it("allows existing key rollover at cap without losing O(1) fast-reject on subsequent flood", () => {
    const store = new ShardedFixedWindowStore({ maxKeysPerScope: 2 })
    expect(store.check("scope", "k_short", 10_000, 1, 1_000)).toEqual({ allowed: true })
    expect(store.check("scope", "k_long", 60_000, 1, 1_000)).toEqual({ allowed: true })

    expect(store.check("scope", "k_short", 10_000, 1, 11_000)).toEqual({ allowed: true })
    expect(store.check("scope", "unseen_1", 10_000, 1, 11_500)).toEqual({
      allowed: false,
      retryAfterSec: 10,
    })

    const mapIterSpy = vi.spyOn(Map.prototype, Symbol.iterator)
    try {
      expect(store.check("scope", "unseen_2", 10_000, 1, 12_000)).toEqual({
        allowed: false,
        retryAfterSec: 9,
      })
      expect(mapIterSpy).not.toHaveBeenCalled()
    } finally {
      mapIterSpy.mockRestore()
    }
  })

  it("caps total scopes fail-closed in O(1) and prunes expired scopes once elapsed", () => {
    const store = new ShardedFixedWindowStore()
    for (let i = 0; i < MAX_SCOPES_PER_SHARD; i += 1) {
      expect(store.check(`scope_${i}`, "k1", 10_000, 2, 5_000)).toEqual({ allowed: true })
    }

    const mapIterSpy = vi.spyOn(Map.prototype, Symbol.iterator)
    try {
      expect(store.check("scope_overflow_1", "k1", 10_000, 2, 8_000)).toEqual({
        allowed: false,
        retryAfterSec: 7,
      })
      expect(store.check("scope_overflow_2", "k1", 10_000, 2, 14_999)).toEqual({
        allowed: false,
        retryAfterSec: 1,
      })
      expect(mapIterSpy).not.toHaveBeenCalled()

      expect(store.check("scope_overflow_3", "k1", 10_000, 2, 15_000)).toEqual({
        allowed: true,
      })
      expect(mapIterSpy).toHaveBeenCalled()
    } finally {
      mapIterSpy.mockRestore()
    }
  })

  it("enforces max=1 cooldown for webhook:coalesce and evicts oldest entries in O(1) at shard capacity", () => {
    const store = new ShardedFixedWindowStore({ maxKeysPerScope: 3 })

    // Leading edge passes, duplicate within windowSec is suppressed with retryAfterSec
    expect(store.check("webhook:coalesce", "wh_1:k1", 45_000, 1, 10_000)).toEqual({ allowed: true })
    expect(store.check("webhook:coalesce", "wh_1:k1", 45_000, 1, 20_000)).toEqual({
      allowed: false,
      retryAfterSec: 35,
    })
    // Distinct key passes immediately
    expect(store.check("webhook:coalesce", "wh_1:k2", 45_000, 1, 20_100)).toEqual({ allowed: true })
    expect(store.check("webhook:coalesce", "wh_1:k3", 45_000, 1, 20_200)).toEqual({ allowed: true })

    // Adversarial random keyPath flood evicts oldest entry in O(1) without scanning Map or rejecting unseen keys
    const mapIterSpy = vi.spyOn(Map.prototype, Symbol.iterator)
    try {
      for (let i = 0; i < 10; i += 1) {
        expect(store.check("webhook:coalesce", `wh_1:rand_${i}`, 45_000, 1, 21_000 + i)).toEqual({
          allowed: true,
        })
      }
      expect(mapIterSpy).not.toHaveBeenCalled()
    } finally {
      mapIterSpy.mockRestore()
    }

    // Most recent keys remain active and enforce cooldown
    expect(store.check("webhook:coalesce", "wh_1:rand_9", 45_000, 1, 25_000)).toEqual({
      allowed: false,
      retryAfterSec: 42,
    })
    // Window expiry allows the key again
    expect(store.check("webhook:coalesce", "wh_1:rand_9", 45_000, 1, 66_009)).toEqual({
      allowed: true,
    })
  })

  it("breaks 2-hit shard pinning in O(1) while preserving locked-out abusers and supports keyed shard salting", () => {
    const store = new ShardedFixedWindowStore({ maxKeysPerScope: 4 })
    for (let i = 0; i < 5; i += 1) {
      expect(store.check("auth:otpSendIp", "locked_abuser", 60_000, 5, 10_000 + i)).toEqual({ allowed: true })
    }
    expect(store.check("auth:otpSendIp", "locked_abuser", 60_000, 5, 10_005)).toEqual({
      allowed: false,
      retryAfterSec: 60,
    })
    for (let i = 0; i < 3; i += 1) {
      expect(store.check("auth:otpSendIp", `two_hit_${i}`, 60_000, 5, 10_010 + i)).toEqual({ allowed: true })
      expect(store.check("auth:otpSendIp", `two_hit_${i}`, 60_000, 5, 10_020 + i)).toEqual({ allowed: true })
    }

    const mapIterSpy = vi.spyOn(Map.prototype, Symbol.iterator)
    try {
      expect(store.check("auth:otpSendIp", "brand_new_user", 60_000, 5, 10_030)).toEqual({ allowed: true })
      expect(mapIterSpy).not.toHaveBeenCalled()
    } finally {
      mapIterSpy.mockRestore()
    }
    expect(store.check("auth:otpSendIp", "locked_abuser", 60_000, 5, 10_031)).toEqual({
      allowed: false,
      retryAfterSec: 60,
    })

    const shardsA = Array.from({ length: 32 }, (_, i) => resolveRateLimitShardName("auth:otpSendIp", `k_${i}`, "salt-a"))
    const shardsB = Array.from({ length: 32 }, (_, i) => resolveRateLimitShardName("auth:otpSendIp", `k_${i}`, "salt-b"))
    const unsalted = Array.from({ length: 32 }, (_, i) => resolveRateLimitShardName("auth:otpSendIp", `k_${i}`))
    expect(shardsA).not.toEqual(shardsB)
    expect(shardsA).not.toEqual(unsalted)
  })
})
