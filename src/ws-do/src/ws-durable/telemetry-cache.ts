import type { AgentActivityState, AgentModelReport, DailyUsageSnapshot, HostAgentCloneSnapshot, WorkThreadDailyUsageSnapshot } from "@alook/shared"
import type { queries } from "@alook/shared/db"
import { getUnexpiredEntry, setBoundedMapEntry, type TtlEntry } from "./bounded-map"

const DEFAULT_READ_CACHE_TTL_MS = 30_000
const DEFAULT_MAX_ENTRIES = 256
export const CLONE_FINGERPRINT_TTL_MS = 90_000

type BotBindingResult = NonNullable<Awaited<ReturnType<typeof queries.communityBot.getBotBinding>>>
type BotBindingWithOwnerResult = NonNullable<
  Awaited<ReturnType<typeof queries.communityBot.getBotBindingWithOwner>>
>
type BotProfileResult = Awaited<ReturnType<typeof queries.communityUserProfile.getProfile>>

interface CachedModelObservation {
  machineId: string
  backendId: string
  runtimeConfigRevision: number
  model: string
  observedAtIso: string
}

function buildUsageFingerprint(snapshot: Pick<DailyUsageSnapshot, "metrics" | "breakdowns">): string {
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

function buildCloneFingerprint(clones: readonly HostAgentCloneSnapshot[]): string {
  if (clones.length === 0) return "[]"
  return JSON.stringify(
    clones.map((clone) => [
      clone.handle.toLowerCase(),
      clone.purpose,
      clone.status,
      clone.createdAt,
      clone.workingSince ?? null,
      clone.model ?? null,
    ]),
  )
}

export class MachineTelemetryCache {
  private readonly modelObservations = new Map<string, CachedModelObservation>()
  private readonly usageFingerprints = new Map<string, string>()
  private readonly usagePrunedDay = new Map<string, string>()
  private readonly workThreadUsageFingerprints = new Map<string, string>()
  private readonly workThreadUsagePrunedDay = new Map<string, string>()
  private readonly machineTimeZones = new Map<string, string>()
  private readonly botBindings = new Map<string, TtlEntry<BotBindingResult>>()
  private readonly botBindingsWithOwner = new Map<string, TtlEntry<BotBindingWithOwnerResult>>()
  private readonly botProfiles = new Map<string, TtlEntry<BotProfileResult>>()
  private readonly cloneFingerprints = new Map<string, TtlEntry<string>>()
  private readonly activityStates = new Map<string, AgentActivityState | null>()
  private readonly readTtlMs: number
  private readonly cloneTtlMs: number
  private readonly maxEntries: number

  constructor(options: { readTtlMs?: number; cloneTtlMs?: number; maxEntries?: number } = {}) {
    this.readTtlMs = options.readTtlMs ?? DEFAULT_READ_CACHE_TTL_MS
    this.cloneTtlMs = options.cloneTtlMs ?? CLONE_FINGERPRINT_TTL_MS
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

  recordModelObservation(machineId: string, report: AgentModelReport): boolean {
    const previous = this.modelObservations.get(report.agentId)
    if (this.shouldSkipModelObservation(machineId, report)) return false
    const observedAtIso = new Date(report.observedAt).toISOString()
    setBoundedMapEntry(
      this.modelObservations,
      report.agentId,
      {
        machineId,
        backendId: report.backendId,
        runtimeConfigRevision: report.runtimeConfigRevision,
        model: report.model,
        observedAtIso,
      },
      this.maxEntries,
    )
    return previous?.machineId !== machineId || previous.backendId !== report.backendId
      || previous.runtimeConfigRevision !== report.runtimeConfigRevision || previous.model !== report.model
  }

  shouldSkipUsage(machineId: string, snapshot: DailyUsageSnapshot): boolean {
    const key = `${machineId}\u0000${snapshot.botId}\u0000${snapshot.day}`
    return this.usageFingerprints.get(key) === buildUsageFingerprint(snapshot)
  }

  recordUsage(machineId: string, snapshot: DailyUsageSnapshot): void {
    const key = `${machineId}\u0000${snapshot.botId}\u0000${snapshot.day}`
    setBoundedMapEntry(this.usageFingerprints, key, buildUsageFingerprint(snapshot), this.maxEntries)
  }

  shouldSkipUsagePrune(machineId: string, botId: string, oldestDay: string): boolean {
    const key = `${machineId}\u0000${botId}`
    const cached = this.usagePrunedDay.get(key)
    return cached !== undefined && cached >= oldestDay
  }

  recordUsagePrune(machineId: string, botId: string, oldestDay: string): void {
    const key = `${machineId}\u0000${botId}`
    setBoundedMapEntry(this.usagePrunedDay, key, oldestDay, this.maxEntries)
  }

  shouldSkipWorkThreadUsage(machineId: string, snapshot: WorkThreadDailyUsageSnapshot): boolean {
    const key = `${machineId}\u0000${snapshot.day}`
    return this.workThreadUsageFingerprints.get(key) === buildUsageFingerprint(snapshot)
  }

  recordWorkThreadUsage(machineId: string, snapshot: WorkThreadDailyUsageSnapshot): void {
    const key = `${machineId}\u0000${snapshot.day}`
    setBoundedMapEntry(this.workThreadUsageFingerprints, key, buildUsageFingerprint(snapshot), this.maxEntries)
  }

  shouldSkipWorkThreadUsagePrune(ownerUserId: string, oldestDay: string): boolean {
    const cached = this.workThreadUsagePrunedDay.get(ownerUserId)
    return cached !== undefined && cached >= oldestDay
  }

  recordWorkThreadUsagePrune(ownerUserId: string, oldestDay: string): void {
    setBoundedMapEntry(this.workThreadUsagePrunedDay, ownerUserId, oldestDay, this.maxEntries)
  }

  getMachineTimeZone(machineId: string): string | undefined {
    return this.machineTimeZones.get(machineId)
  }

  getBotBinding(machineId: string, agentId: string, nowMs = Date.now()): BotBindingResult | undefined {
    const entry = getUnexpiredEntry(this.botBindings, `${machineId}\u0000${agentId}`, nowMs)
    return entry.hit ? entry.value : undefined
  }

  setBotBinding(machineId: string, agentId: string, value: BotBindingResult, nowMs = Date.now()): void {
    setBoundedMapEntry(this.botBindings, `${machineId}\u0000${agentId}`, { value, expiresAt: nowMs + this.readTtlMs }, this.maxEntries)
    if (value.machineTimeZone) {
      setBoundedMapEntry(this.machineTimeZones, machineId, value.machineTimeZone, this.maxEntries)
    }
  }

  updateMachineTimeZone(machineId: string, timeZone: string): void {
    setBoundedMapEntry(this.machineTimeZones, machineId, timeZone, this.maxEntries)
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
    const entry = getUnexpiredEntry(this.botBindingsWithOwner, `${machineId}\u0000${agentId}`, nowMs)
    return entry.hit ? entry.value : undefined
  }

  setBotBindingWithOwner(
    machineId: string,
    agentId: string,
    value: BotBindingWithOwnerResult,
    nowMs = Date.now(),
  ): void {
    setBoundedMapEntry(this.botBindingsWithOwner, `${machineId}\u0000${agentId}`, { value, expiresAt: nowMs + this.readTtlMs }, this.maxEntries)
  }

  getBotProfile(agentId: string, nowMs = Date.now()): { hit: true; value: BotProfileResult } | { hit: false } {
    return getUnexpiredEntry(this.botProfiles, agentId, nowMs)
  }

  setBotProfile(agentId: string, value: BotProfileResult, nowMs = Date.now()): void {
    setBoundedMapEntry(this.botProfiles, agentId, { value, expiresAt: nowMs + this.readTtlMs }, this.maxEntries)
  }

  updateBotProfileStatus(agentId: string, statusEmoji: string | null, statusText: string | null, nowMs = Date.now()): void {
    const existing = this.botProfiles.get(agentId)?.value
    const updated: BotProfileResult = existing
      ? { ...existing, statusEmoji, statusText }
      : { userId: agentId, aboutMe: "", bannerColor: null, statusEmoji, statusText }
    this.setBotProfile(agentId, updated, nowMs)
  }

  shouldSkipClones(
    machineId: string,
    agentId: string,
    clones: readonly HostAgentCloneSnapshot[],
    nowMs = Date.now(),
  ): boolean {
    const key = `${machineId}\u0000${agentId}`
    const cached = getUnexpiredEntry(this.cloneFingerprints, key, nowMs)
    if (!cached.hit) return false
    return cached.value === buildCloneFingerprint(clones)
  }

  recordClones(
    machineId: string,
    agentId: string,
    clones: readonly HostAgentCloneSnapshot[],
    nowMs = Date.now(),
  ): void {
    const key = `${machineId}\u0000${agentId}`
    const expiresAt = clones.length > 0 ? nowMs + this.cloneTtlMs : Number.POSITIVE_INFINITY
    setBoundedMapEntry(
      this.cloneFingerprints,
      key,
      { value: buildCloneFingerprint(clones), expiresAt },
      this.maxEntries,
    )
  }

  clearClonesForMachine(machineId: string): void {
    const prefix = `${machineId}\u0000`
    for (const key of this.cloneFingerprints.keys()) {
      if (key.startsWith(prefix)) this.cloneFingerprints.delete(key)
    }
  }

  shouldSkipActivityState(
    machineId: string,
    agentId: string,
    state: AgentActivityState | null,
  ): boolean {
    const key = `${machineId}\u0000${agentId}`
    if (!this.activityStates.has(key)) return false
    return this.activityStates.get(key) === state
  }

  recordActivityState(
    machineId: string,
    agentId: string,
    state: AgentActivityState | null,
  ): void {
    const key = `${machineId}\u0000${agentId}`
    setBoundedMapEntry(this.activityStates, key, state, this.maxEntries)
  }

  clearActivityForMachine(machineId: string): string[] {
    const prefix = `${machineId}\u0000`
    const cleared: string[] = []
    for (const key of this.activityStates.keys()) {
      if (key.startsWith(prefix)) {
        this.activityStates.delete(key)
        cleared.push(key.slice(prefix.length))
      }
    }
    return cleared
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
    for (const key of this.cloneFingerprints.keys()) {
      if (key.endsWith(suffix)) this.cloneFingerprints.delete(key)
    }
    for (const key of this.activityStates.keys()) {
      if (key.endsWith(suffix)) this.activityStates.delete(key)
    }
  }

  clear(): void {
    this.modelObservations.clear()
    this.usageFingerprints.clear()
    this.usagePrunedDay.clear()
    this.workThreadUsageFingerprints.clear()
    this.workThreadUsagePrunedDay.clear()
    this.machineTimeZones.clear()
    this.botBindings.clear()
    this.botBindingsWithOwner.clear()
    this.botProfiles.clear()
    this.cloneFingerprints.clear()
    this.activityStates.clear()
  }
}
