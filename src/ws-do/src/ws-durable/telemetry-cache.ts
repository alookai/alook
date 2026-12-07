import type { AgentModelReport, DailyUsageSnapshot, queries } from "@alook/shared"

const DEFAULT_READ_CACHE_TTL_MS = 30_000
const DEFAULT_MAX_ENTRIES = 256

type BotBindingResult = NonNullable<Awaited<ReturnType<typeof queries.communityBot.getBotBinding>>>
type BotBindingWithOwnerResult = NonNullable<
  Awaited<ReturnType<typeof queries.communityBot.getBotBindingWithOwner>>
>
type BotProfileResult = Awaited<ReturnType<typeof queries.communityUserProfile.getProfile>>

interface TtlEntry<T> {
  value: T
  expiresAt: number
}

interface CachedModelObservation {
  machineId: string
  backendId: string
  runtimeConfigRevision: number
  observedAtIso: string
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function buildUsageFingerprint(snapshot: DailyUsageSnapshot): string {
  const breakdowns = snapshot.breakdowns && snapshot.breakdowns.length > 0
    ? snapshot.breakdowns
    : null
  return JSON.stringify([
    snapshot.metrics.input,
    snapshot.metrics.output,
    snapshot.metrics.cache,
    snapshot.metrics.activeMs ?? null,
    breakdowns,
  ])
}

export class MachineTelemetryCache {
  private readonly modelObservations = new Map<string, CachedModelObservation>()
  private readonly usageFingerprints = new Map<string, string>()
  private readonly usagePrunedDay = new Map<string, string>()
  private readonly botBindings = new Map<string, TtlEntry<BotBindingResult>>()
  private readonly botBindingsWithOwner = new Map<string, TtlEntry<BotBindingWithOwnerResult>>()
  private readonly botProfiles = new Map<string, TtlEntry<BotProfileResult>>()
  private readonly readTtlMs: number
  private readonly maxEntries: number

  constructor(options: { readTtlMs?: number; maxEntries?: number } = {}) {
    this.readTtlMs = options.readTtlMs ?? DEFAULT_READ_CACHE_TTL_MS
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  }

  shouldSkipModelObservation(machineId: string, report: AgentModelReport): boolean {
    const cached = this.modelObservations.get(report.agentId)
    if (!cached) return false
    const observedAtIso = new Date(report.observedAt).toISOString()
    return (
      cached.machineId === machineId
      && cached.backendId === report.backendId
      && cached.runtimeConfigRevision === report.runtimeConfigRevision
      && observedAtIso <= cached.observedAtIso
    )
  }

  recordModelObservation(machineId: string, report: AgentModelReport): void {
    const observedAtIso = new Date(report.observedAt).toISOString()
    setBounded(
      this.modelObservations,
      report.agentId,
      {
        machineId,
        backendId: report.backendId,
        runtimeConfigRevision: report.runtimeConfigRevision,
        observedAtIso,
      },
      this.maxEntries,
    )
  }

  shouldSkipUsage(machineId: string, snapshot: DailyUsageSnapshot): boolean {
    const key = `${machineId}\u0000${snapshot.botId}\u0000${snapshot.day}`
    return this.usageFingerprints.get(key) === buildUsageFingerprint(snapshot)
  }

  recordUsage(machineId: string, snapshot: DailyUsageSnapshot): void {
    const key = `${machineId}\u0000${snapshot.botId}\u0000${snapshot.day}`
    setBounded(this.usageFingerprints, key, buildUsageFingerprint(snapshot), this.maxEntries)
  }

  shouldSkipUsagePrune(machineId: string, botId: string, oldestDay: string): boolean {
    const key = `${machineId}\u0000${botId}`
    const cached = this.usagePrunedDay.get(key)
    return cached !== undefined && cached >= oldestDay
  }

  recordUsagePrune(machineId: string, botId: string, oldestDay: string): void {
    const key = `${machineId}\u0000${botId}`
    setBounded(this.usagePrunedDay, key, oldestDay, this.maxEntries)
  }

  getBotBinding(machineId: string, agentId: string, nowMs = Date.now()): BotBindingResult | undefined {
    const key = `${machineId}\u0000${agentId}`
    const entry = this.botBindings.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= nowMs) {
      this.botBindings.delete(key)
      return undefined
    }
    return entry.value
  }

  setBotBinding(machineId: string, agentId: string, value: BotBindingResult, nowMs = Date.now()): void {
    const key = `${machineId}\u0000${agentId}`
    setBounded(this.botBindings, key, { value, expiresAt: nowMs + this.readTtlMs }, this.maxEntries)
  }

  updateMachineTimeZone(machineId: string, timeZone: string): void {
    const prefix = `${machineId}\u0000`
    for (const [key, entry] of this.botBindings) {
      if (key.startsWith(prefix)) {
        entry.value = { ...entry.value, machineTimeZone: timeZone }
      }
    }
  }

  getBotBindingWithOwner(
    machineId: string,
    agentId: string,
    nowMs = Date.now(),
  ): BotBindingWithOwnerResult | undefined {
    const key = `${machineId}\u0000${agentId}`
    const entry = this.botBindingsWithOwner.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= nowMs) {
      this.botBindingsWithOwner.delete(key)
      return undefined
    }
    return entry.value
  }

  setBotBindingWithOwner(
    machineId: string,
    agentId: string,
    value: BotBindingWithOwnerResult,
    nowMs = Date.now(),
  ): void {
    const key = `${machineId}\u0000${agentId}`
    setBounded(this.botBindingsWithOwner, key, { value, expiresAt: nowMs + this.readTtlMs }, this.maxEntries)
  }

  getBotProfile(agentId: string, nowMs = Date.now()): { hit: true; value: BotProfileResult } | { hit: false } {
    const entry = this.botProfiles.get(agentId)
    if (!entry) return { hit: false }
    if (entry.expiresAt <= nowMs) {
      this.botProfiles.delete(agentId)
      return { hit: false }
    }
    return { hit: true, value: entry.value }
  }

  setBotProfile(agentId: string, value: BotProfileResult, nowMs = Date.now()): void {
    setBounded(this.botProfiles, agentId, { value, expiresAt: nowMs + this.readTtlMs }, this.maxEntries)
  }

  updateBotProfileStatus(agentId: string, statusEmoji: string | null, statusText: string | null, nowMs = Date.now()): void {
    const existing = this.botProfiles.get(agentId)?.value
    const updated: BotProfileResult = existing
      ? { ...existing, statusEmoji, statusText }
      : { userId: agentId, aboutMe: "", bannerColor: null, statusEmoji, statusText }
    this.setBotProfile(agentId, updated, nowMs)
  }

  invalidateAgent(agentId: string): void {
    this.modelObservations.delete(agentId)
    this.botProfiles.delete(agentId)
    const suffix = `\u0000${agentId}`
    const mid = `\u0000${agentId}\u0000`
    for (const key of this.botBindings.keys()) {
      if (key.endsWith(suffix)) this.botBindings.delete(key)
    }
    for (const key of this.botBindingsWithOwner.keys()) {
      if (key.endsWith(suffix)) this.botBindingsWithOwner.delete(key)
    }
    for (const key of this.usagePrunedDay.keys()) {
      if (key.endsWith(suffix)) this.usagePrunedDay.delete(key)
    }
    for (const key of this.usageFingerprints.keys()) {
      if (key.includes(mid)) this.usageFingerprints.delete(key)
    }
  }

  clear(): void {
    this.modelObservations.clear()
    this.usageFingerprints.clear()
    this.usagePrunedDay.clear()
    this.botBindings.clear()
    this.botBindingsWithOwner.clear()
    this.botProfiles.clear()
  }
}
