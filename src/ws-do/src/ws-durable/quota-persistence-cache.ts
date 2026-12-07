import type { ProviderQuotaSnapshot } from "@alook/shared"

const MAX_QUOTA_COALESCE_TTL_MS = 60_000
const DEFAULT_MAX_QUOTA_CACHE_ENTRIES = 64

interface CachedQuotaEntry {
  fingerprint: string
  persistedAtMs: number
}

function buildQuotaPersistenceFingerprint(
  machineId: string,
  snapshot: ProviderQuotaSnapshot,
  quotaDay: string,
): string {
  const obs = snapshot.observation
  return JSON.stringify(
    obs.status === "available"
      ? [
          machineId,
          snapshot.agentBackendId,
          quotaDay,
          obs.sourceEpoch,
          obs.status,
          obs.planName ?? null,
          obs.freshForSeconds,
          obs.limits,
        ]
      : [
          machineId,
          snapshot.agentBackendId,
          quotaDay,
          obs.sourceEpoch,
          obs.status,
          obs.code,
          obs.retryable,
        ],
  )
}

function quotaCoalesceTtlMs(snapshot: ProviderQuotaSnapshot): number {
  if (snapshot.observation.status === "available") {
    return Math.max(
      0,
      Math.min(MAX_QUOTA_COALESCE_TTL_MS, Math.floor((snapshot.observation.freshForSeconds * 1_000) / 3)),
    )
  }
  return MAX_QUOTA_COALESCE_TTL_MS
}

export class QuotaPersistenceCache {
  private readonly entries = new Map<string, CachedQuotaEntry>()
  private readonly maxEntries: number

  constructor(options: { maxEntries?: number } = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_QUOTA_CACHE_ENTRIES
  }

  private key(machineId: string, agentBackendId: string): string {
    return `${machineId}\u0000${agentBackendId}`
  }

  shouldSkip(
    machineId: string,
    snapshot: ProviderQuotaSnapshot,
    quotaDay: string,
    nowMs = Date.now(),
  ): boolean {
    const ttlMs = quotaCoalesceTtlMs(snapshot)
    if (ttlMs <= 0) return false
    const entry = this.entries.get(this.key(machineId, snapshot.agentBackendId))
    if (!entry) return false
    if (nowMs < entry.persistedAtMs || nowMs - entry.persistedAtMs >= ttlMs) {
      return false
    }
    return entry.fingerprint === buildQuotaPersistenceFingerprint(machineId, snapshot, quotaDay)
  }

  record(
    machineId: string,
    snapshot: ProviderQuotaSnapshot,
    quotaDay: string,
    nowMs = Date.now(),
  ): void {
    const k = this.key(machineId, snapshot.agentBackendId)
    if (this.entries.has(k)) this.entries.delete(k)
    this.entries.set(k, {
      fingerprint: buildQuotaPersistenceFingerprint(machineId, snapshot, quotaDay),
      persistedAtMs: nowMs,
    })
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  clear(): void {
    this.entries.clear()
  }
}
