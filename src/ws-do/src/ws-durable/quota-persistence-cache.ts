import {
  providerQuotaFingerprint,
  shouldSkipQuotaRefresh,
  type ProviderQuotaSnapshot,
} from "@alook/shared"
import { setBoundedMapEntry } from "./bounded-map"

const DEFAULT_MAX_QUOTA_CACHE_ENTRIES = 64

export type PersistedQuotaEntry = [string, number, number | null]

interface CachedQuotaEntry {
  fingerprint: string
  persistedAtMs: number
  expiresAtMs: number | null
}

function scopedQuotaFingerprint(
  machineId: string,
  snapshot: ProviderQuotaSnapshot,
  quotaDay: string,
): string {
  const fp = providerQuotaFingerprint(snapshot.observation)
  return `${machineId}\u0000${snapshot.agentBackendId}\u0000${quotaDay}\u0000${fp}`
}

export class QuotaPersistenceCache {
  private readonly entries = new Map<string, CachedQuotaEntry>()
  private readonly maxEntries: number
  private cleared = false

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
    return shouldSkipQuotaRefresh(
      this.entries.get(this.key(machineId, snapshot.agentBackendId)),
      scopedQuotaFingerprint(machineId, snapshot, quotaDay),
      snapshot.observation,
      nowMs,
    )
  }

  record(
    machineId: string,
    snapshot: ProviderQuotaSnapshot,
    quotaDay: string,
    nowMs = Date.now(),
  ): void {
    const obs = snapshot.observation
    setBoundedMapEntry(
      this.entries,
      this.key(machineId, snapshot.agentBackendId),
      {
        fingerprint: scopedQuotaFingerprint(machineId, snapshot, quotaDay),
        persistedAtMs: nowMs,
        expiresAtMs: obs.status === "available" ? nowMs + obs.freshForSeconds * 1_000 : null,
      },
      this.maxEntries,
    )
  }

  exportPersistedEntries(): Array<[string, PersistedQuotaEntry]> {
    return [...this.entries.entries()].map(([key, e]) => [key, [e.fingerprint, e.persistedAtMs, e.expiresAtMs]])
  }

  hydratePersistedEntries(raw: Record<string, PersistedQuotaEntry>): void {
    if (this.cleared) return
    for (const [key, tuple] of Object.entries(raw)) {
      if (this.entries.has(key) || !Array.isArray(tuple)) continue
      const [fingerprint, persistedAtMs, expiresAtMs] = tuple
      if (typeof fingerprint !== "string" || typeof persistedAtMs !== "number") continue
      setBoundedMapEntry(
        this.entries,
        key,
        { fingerprint, persistedAtMs, expiresAtMs: typeof expiresAtMs === "number" ? expiresAtMs : null },
        this.maxEntries,
      )
    }
  }

  clear(): void {
    this.cleared = true
    this.entries.clear()
  }
}
