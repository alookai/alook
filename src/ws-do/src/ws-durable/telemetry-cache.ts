import {
  canonicalizeDailyTurnEndReasons,
  type AgentModelReport,
  type BotContextUsage,
  type DailyTurnEndSummary,
  type DailyUsageSnapshot,
  type HostAgentCloneSnapshot,
  type OwnedBotRuntimeState,
} from "@alook/shared"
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

function buildTurnEndFingerprint(summary: Pick<DailyTurnEndSummary, "reasons">): string {
  return JSON.stringify(canonicalizeDailyTurnEndReasons(summary.reasons))
}

interface BotRuntimeCacheInput {
  online: boolean
  state: OwnedBotRuntimeState
  clones?: readonly HostAgentCloneSnapshot[]
  contextUsage?: BotContextUsage | null
}

interface CachedBotRuntimeFingerprint {
  online: boolean
  state: OwnedBotRuntimeState
  clonesFingerprint: string | null
  contextUsageFingerprint: string | null
}
function buildContextUsageFingerprint(usage: BotContextUsage | null): string {
  return usage === null ? "null" : `${usage.used}:${usage.limit ?? ""}`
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
      clone.backend ?? null,
      clone.model ?? null,
      clone.channelId?.trim() || null,
    ]),
  )
}

export class MachineTelemetryCache {
  private readonly modelObservations = new Map<string, CachedModelObservation>()
  private readonly usageFingerprints = new Map<string, string>()
  private readonly turnEndFingerprints = new Map<string, string>()
  private readonly usagePrunedDay = new Map<string, string>()
  private readonly machineTimeZones = new Map<string, string>()
  private readonly botBindings = new Map<string, TtlEntry<BotBindingResult>>()
  private readonly botBindingsWithOwner = new Map<string, TtlEntry<BotBindingWithOwnerResult>>()
  private readonly botProfiles = new Map<string, TtlEntry<BotProfileResult>>()
  private readonly botRuntimeFingerprints = new Map<string, TtlEntry<CachedBotRuntimeFingerprint>>()
  private readonly agentGenerations = new Map<string, number>()
  private readonly agentLifecycleGenerations = new Map<string, number>()
  private invalidationSeq = 0
  private clearSeq = 0
  private lifecycleClearSeq = 0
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

  shouldSkipTurnEnds(machineId: string, summary: DailyTurnEndSummary): boolean {
    const key = `${machineId}\u0000${summary.botId}\u0000${summary.day}`
    return this.turnEndFingerprints.get(key) === buildTurnEndFingerprint(summary)
  }

  recordTurnEnds(machineId: string, summary: DailyTurnEndSummary): void {
    const key = `${machineId}\u0000${summary.botId}\u0000${summary.day}`
    setBoundedMapEntry(this.turnEndFingerprints, key, buildTurnEndFingerprint(summary), this.maxEntries)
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

  getMachineTimeZone(machineId: string): string | undefined {
    return this.machineTimeZones.get(machineId)
  }

  getAgentGeneration(agentId: string): number {
    return Math.max(this.clearSeq, this.agentGenerations.get(agentId) ?? 0)
  }

  getLifecycleSeq(): number {
    return this.invalidationSeq
  }

  getAgentLifecycleGeneration(agentId: string): number {
    return Math.max(this.lifecycleClearSeq, this.agentLifecycleGenerations.get(agentId) ?? 0)
  }

  getBotBinding(machineId: string, agentId: string, nowMs = Date.now()): BotBindingResult | undefined {
    const entry = getUnexpiredEntry(this.botBindings, `${machineId}\u0000${agentId}`, nowMs)
    return entry.hit ? entry.value : undefined
  }

  setBotBinding(
    machineId: string,
    agentId: string,
    value: BotBindingResult,
    nowMs = Date.now(),
    expectedGeneration?: number,
  ): void {
    if (expectedGeneration !== undefined && this.getAgentGeneration(agentId) !== expectedGeneration) return
    setBoundedMapEntry(
      this.botBindings,
      `${machineId}\u0000${agentId}`,
      { value, expiresAt: nowMs + this.readTtlMs },
      this.maxEntries,
    )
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
    expectedGeneration?: number,
  ): void {
    if (expectedGeneration !== undefined && this.getAgentGeneration(agentId) !== expectedGeneration) return
    setBoundedMapEntry(
      this.botBindingsWithOwner,
      `${machineId}\u0000${agentId}`,
      { value, expiresAt: nowMs + this.readTtlMs },
      this.maxEntries,
    )
  }

  getBotProfile(agentId: string, nowMs = Date.now()): { hit: true; value: BotProfileResult } | { hit: false } {
    return getUnexpiredEntry(this.botProfiles, agentId, nowMs)
  }

  setBotProfile(
    agentId: string,
    value: BotProfileResult,
    nowMs = Date.now(),
    expectedGeneration?: number,
  ): void {
    if (expectedGeneration !== undefined && this.getAgentGeneration(agentId) !== expectedGeneration) return
    setBoundedMapEntry(this.botProfiles, agentId, { value, expiresAt: nowMs + this.readTtlMs }, this.maxEntries)
  }

  updateBotProfileStatus(agentId: string, statusEmoji: string | null, statusText: string | null, nowMs = Date.now()): void {
    const existing = this.botProfiles.get(agentId)?.value
    const updated: BotProfileResult = existing
      ? { ...existing, statusEmoji, statusText }
      : { userId: agentId, aboutMe: "", bannerColor: null, statusEmoji, statusText, notifyBotMemoryUpdates: 1 }
    this.setBotProfile(agentId, updated, nowMs)
  }

  shouldSkipBotRuntime(
    machineId: string,
    agentId: string,
    input: BotRuntimeCacheInput,
    nowMs = Date.now(),
  ): boolean {
    const key = `${machineId}\u0000${agentId}`
    const cached = getUnexpiredEntry(this.botRuntimeFingerprints, key, nowMs)
    if (!cached.hit) return false
    const prior = cached.value
    if (prior.online !== input.online || prior.state !== input.state) return false
    if (input.clones !== undefined) {
      if (prior.clonesFingerprint === null || prior.clonesFingerprint !== buildCloneFingerprint(input.clones)) {
        return false
      }
    }
    if (input.contextUsage !== undefined) {
      const next = buildContextUsageFingerprint(input.contextUsage)
      if (prior.contextUsageFingerprint === null || prior.contextUsageFingerprint !== next) return false
    }
    return true
  }

  recordBotRuntime(
    machineId: string,
    agentId: string,
    input: BotRuntimeCacheInput,
    nowMs = Date.now(),
  ): void {
    const key = `${machineId}\u0000${agentId}`
    const prior = this.botRuntimeFingerprints.get(key)?.value
    const clonesFingerprint = !input.online || input.state === "offline"
      ? "[]"
      : input.clones !== undefined
        ? buildCloneFingerprint(input.clones)
        : (prior?.clonesFingerprint ?? null)
    const contextUsageFingerprint = !input.online || input.state === "offline"
      ? "null"
      : input.contextUsage !== undefined
        ? buildContextUsageFingerprint(input.contextUsage)
        : (prior?.contextUsageFingerprint ?? null)
    const isActive = input.online && (input.state === "working" || (clonesFingerprint !== null && clonesFingerprint !== "[]"))
    const expiresAt = isActive ? nowMs + this.cloneTtlMs : Number.POSITIVE_INFINITY
    setBoundedMapEntry(
      this.botRuntimeFingerprints,
      key,
      { value: { online: input.online, state: input.state, clonesFingerprint, contextUsageFingerprint }, expiresAt },
      this.maxEntries,
    )
  }

  clearBotRuntimeForMachine(machineId: string): void {
    const prefix = `${machineId}\u0000`
    for (const key of this.botRuntimeFingerprints.keys()) {
      if (key.startsWith(prefix)) this.botRuntimeFingerprints.delete(key)
    }
  }

  private bumpGeneration(map: Map<string, number>, agentId: string, nextSeq: number): boolean {
    if (map.size >= this.maxEntries && !map.has(agentId)) {
      map.clear()
      return true
    }
    map.set(agentId, nextSeq)
    return false
  }

  invalidateAgent(agentId: string, options?: { lifecycle?: boolean }): void {
    const nextSeq = ++this.invalidationSeq
    if (this.bumpGeneration(this.agentGenerations, agentId, nextSeq)) {
      this.clearSeq = nextSeq
    }
    if (options?.lifecycle && this.bumpGeneration(this.agentLifecycleGenerations, agentId, nextSeq)) {
      this.lifecycleClearSeq = nextSeq
    }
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
    for (const key of this.turnEndFingerprints.keys()) {
      if (key.includes(mid)) this.turnEndFingerprints.delete(key)
    }
    for (const key of this.botRuntimeFingerprints.keys()) {
      if (key.endsWith(suffix)) this.botRuntimeFingerprints.delete(key)
    }
  }

  clear(): void {
    const nextSeq = ++this.invalidationSeq
    this.clearSeq = nextSeq
    this.lifecycleClearSeq = nextSeq
    this.agentGenerations.clear()
    this.agentLifecycleGenerations.clear()
    this.modelObservations.clear()
    this.usageFingerprints.clear()
    this.turnEndFingerprints.clear()
    this.usagePrunedDay.clear()
    this.machineTimeZones.clear()
    this.botBindings.clear()
    this.botBindingsWithOwner.clear()
    this.botProfiles.clear()
    this.botRuntimeFingerprints.clear()
  }
}
