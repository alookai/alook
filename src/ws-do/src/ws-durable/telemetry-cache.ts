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
import type { WsDurableContext } from "./internal"
import type { PersistedQuotaEntry } from "./quota-persistence-cache"

const DEFAULT_READ_CACHE_TTL_MS = 30_000
const DEFAULT_MAX_ENTRIES = 256
const TELEMETRY_DEDUPE_KEY = "telemetry_dedupe_v1"
const MAX_PERSISTED_DEDUPE_CHARS = 48_000
const PERSISTED_MAP_CAPS = { m: 64, p: 64, t: 128, u: 256 } as const
export const CLONE_FINGERPRINT_TTL_MS = 90_000
const BOT_AUDIT_COALESCE_WINDOW_MS = 60_000

type BotBindingResult = NonNullable<Awaited<ReturnType<typeof queries.communityBot.getBotBinding>>>
type BotBindingWithOwnerResult = NonNullable<
  Awaited<ReturnType<typeof queries.communityBot.getBotBindingWithOwner>>
>
type BotProfileResult = Awaited<ReturnType<typeof queries.communityUserProfile.getProfile>>

function buildModelFingerprint(machineId: string, report: AgentModelReport): string {
  return JSON.stringify([
    machineId, report.backendId, report.runtimeConfigRevision,
    report.model, report.source, report.provider ?? null, report.afterSetup ? 1 : 0,
  ])
}

function buildUsageFingerprint(snapshot: Pick<DailyUsageSnapshot, "metrics" | "breakdowns">): string {
  const breakdowns = snapshot.breakdowns?.length
    ? snapshot.breakdowns.map(({ backendId, model, metrics: m }) => [
        backendId, model, m.input, m.output, m.cache, m.cacheRead ?? null, m.cacheWrite ?? null, m.activeMs ?? null,
      ])
    : null
  return JSON.stringify([
    snapshot.metrics.input, snapshot.metrics.output, snapshot.metrics.cache,
    snapshot.metrics.activeMs ?? null, breakdowns,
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
  private readonly modelObservations = new Map<string, string>()
  private readonly usageFingerprints = new Map<string, string>()
  private readonly turnEndFingerprints = new Map<string, string>()
  private readonly usagePrunedDay = new Map<string, string>()
  private readonly machineTimeZones = new Map<string, string>()
  private readonly botBindings = new Map<string, TtlEntry<BotBindingResult>>()
  private readonly botBindingsWithOwner = new Map<string, TtlEntry<BotBindingWithOwnerResult>>()
  private readonly botProfiles = new Map<string, TtlEntry<BotProfileResult>>()
  private readonly botRuntimeFingerprints = new Map<string, TtlEntry<CachedBotRuntimeFingerprint>>()
  private readonly botAuditEventCooldowns = new Map<string, number>()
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
    return this.modelObservations.get(report.agentId) === buildModelFingerprint(machineId, report)
  }

  recordModelObservation(machineId: string, report: AgentModelReport): boolean {
    const next = buildModelFingerprint(machineId, report)
    if (this.modelObservations.get(report.agentId) === next) return false
    setBoundedMapEntry(this.modelObservations, report.agentId, next, this.maxEntries)
    return true
  }

  exportPersistedDedupe(): Record<"m" | "p" | "t" | "u", Array<[string, string]>> {
    return {
      m: [...this.modelObservations.entries()].slice(-PERSISTED_MAP_CAPS.m),
      p: [...this.usagePrunedDay.entries()].slice(-PERSISTED_MAP_CAPS.p),
      t: [...this.turnEndFingerprints.entries()].slice(-PERSISTED_MAP_CAPS.t),
      u: [...this.usageFingerprints.entries()].slice(-PERSISTED_MAP_CAPS.u),
    }
  }

  hydratePersistedDedupe(data: Partial<Record<"m" | "p" | "t" | "u", Record<string, string>>>): void {
    if (this.clearSeq > 0) return
    const buckets: Array<[Record<string, string> | undefined, Map<string, string>, boolean]> = [
      [data.m, this.modelObservations, true],
      [data.p, this.usagePrunedDay, false],
      [data.t, this.turnEndFingerprints, false],
      [data.u, this.usageFingerprints, false],
    ]
    for (const [source, target, directKey] of buckets) {
      for (const [key, value] of Object.entries(source ?? {})) {
        const agentId = directKey ? key : key.split("\u0000")[1]
        if (typeof value !== "string" || !agentId || this.getAgentGeneration(agentId) > 0 || target.has(key)) continue
        setBoundedMapEntry(target, key, value, this.maxEntries)
      }
    }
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

  shouldCoalesceBotAuditEvent(agentId: string, eventKey: string, nowMs = Date.now()): boolean {
    const recordedAt = this.botAuditEventCooldowns.get(`${agentId}\u0000${eventKey}`)
    return recordedAt !== undefined && nowMs >= recordedAt && nowMs - recordedAt < BOT_AUDIT_COALESCE_WINDOW_MS
  }

  recordBotAuditEvent(agentId: string, eventKey: string, nowMs = Date.now()): void {
    setBoundedMapEntry(this.botAuditEventCooldowns, `${agentId}\u0000${eventKey}`, nowMs, this.maxEntries)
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
    const agentPrefix = `${agentId}\u0000`
    for (const key of this.botAuditEventCooldowns.keys()) {
      if (key.startsWith(agentPrefix)) this.botAuditEventCooldowns.delete(key)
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
    this.botAuditEventCooldowns.clear()
  }
}

interface PersistedTelemetryDedupeV1 {
  v: 1
  q?: Record<string, PersistedQuotaEntry>
  m?: Record<string, string>
  p?: Record<string, string>
  t?: Record<string, string>
  u?: Record<string, string>
}

interface DedupeStorageState {
  hydrated: boolean
  persisted: boolean
  inFlightWrites: number
  clearGen: number
  hydrating: Promise<void> | null
  writeQueue: Promise<void>
}

const dedupeStates = new WeakMap<DurableObjectState, DedupeStorageState>()
const getDedupeState = (ctx: DurableObjectState): DedupeStorageState => {
  let state = dedupeStates.get(ctx)
  if (!state) {
    state = {
      hydrated: false, persisted: false, inFlightWrites: 0,
      clearGen: 0, hydrating: null, writeQueue: Promise.resolve(),
    }
    dedupeStates.set(ctx, state)
  }
  return state
}
const enqueueDedupeWrite = (state: DedupeStorageState, task: () => Promise<void>): Promise<void> => {
  const run = state.writeQueue.catch(() => {}).then(task)
  state.writeQueue = run.then(() => {}, () => {})
  return run
}
const isDedupeFenced = (ctx: WsDurableContext, state: DedupeStorageState, clearGen: number, fcGen: number): boolean =>
  state.clearGen !== clearGen || (ctx.machineRuntimeSync?.forceCloseGen ?? 0) !== fcGen

function buildDedupePayload(context: WsDurableContext): PersistedTelemetryDedupeV1 | null {
  let usedChars = 16
  let hasEntries = false
  const payload: PersistedTelemetryDedupeV1 = { v: 1 }
  const pack = <V>(
    entries: Array<[string, V]> | undefined,
    costOf: (v: V) => number,
  ): Record<string, V> | undefined => {
    if (!entries?.length) return undefined
    const chosen: Array<[string, V]> = []
    for (let i = entries.length - 1; i >= 0; i--) {
      const [k, v] = entries[i]!
      const cost = k.length + costOf(v) + 12
      if (usedChars + cost > MAX_PERSISTED_DEDUPE_CHARS) continue
      usedChars += cost
      chosen.push([k, v])
    }
    if (chosen.length === 0) return undefined
    hasEntries = true
    return Object.fromEntries(chosen.reverse())
  }
  const q = pack(context.quotaPersistenceCache?.exportPersistedEntries(), (e) => e[0].length + 36)
  if (q) payload.q = q
  const t = context.telemetryCache?.exportPersistedDedupe()
  for (const f of ["m", "p", "t", "u"] as const) {
    const packed = pack(t?.[f], (v) => v.length)
    if (packed) payload[f] = packed
  }
  return hasEntries ? payload : null
}

function enqueueDedupeSnapshotWrite(
  context: WsDurableContext,
  onlyIfPersisted: boolean,
  expectedFcGen?: number,
): Promise<void> {
  if ((!context.telemetryCache && !context.quotaPersistenceCache) || typeof context.ctx.storage?.put !== "function") {
    return Promise.resolve()
  }
  const state = getDedupeState(context.ctx)
  if (onlyIfPersisted && state.hydrated && !state.persisted && state.inFlightWrites === 0) return Promise.resolve()
  const clearGen = state.clearGen
  const fcGen = expectedFcGen ?? (context.machineRuntimeSync?.forceCloseGen ?? 0)
  state.inFlightWrites += 1
  return enqueueDedupeWrite(state, async () => {
    try {
      if (isDedupeFenced(context, state, clearGen, fcGen)) return
      if (!state.hydrated) {
        await hydrateTelemetryDedupe(context)
        if (isDedupeFenced(context, state, clearGen, fcGen) || !state.hydrated) return
      }
      if (onlyIfPersisted && !state.persisted) return
      const payload = buildDedupePayload(context)
      if (!payload) {
        if (state.persisted && typeof context.ctx.storage?.delete === "function") {
          await context.ctx.storage.delete(TELEMETRY_DEDUPE_KEY)
          if (!isDedupeFenced(context, state, clearGen, fcGen)) state.persisted = false
        }
        return
      }
      await context.ctx.storage.put(TELEMETRY_DEDUPE_KEY, payload)
      if (!isDedupeFenced(context, state, clearGen, fcGen)) state.persisted = true
    } catch (err) { context.log.warn("telemetry_dedupe_persist_failed", { err: String(err) }) }
    finally { state.inFlightWrites -= 1 }
  })
}

export async function hydrateTelemetryDedupe(context: WsDurableContext): Promise<void> {
  if (!context.telemetryCache && !context.quotaPersistenceCache) return
  const state = getDedupeState(context.ctx)
  if (state.hydrated || typeof context.ctx.storage?.get !== "function") {
    state.hydrated = true
    return
  }
  if (!state.hydrating) {
    const clearGen = state.clearGen
    const fcGen = context.machineRuntimeSync?.forceCloseGen ?? 0
    const task = Promise.resolve(context.ctx.storage.get<PersistedTelemetryDedupeV1>(TELEMETRY_DEDUPE_KEY))
      .then((raw) => {
        if (isDedupeFenced(context, state, clearGen, fcGen) || state.hydrated) return
        state.hydrated = true
        if (!raw || typeof raw !== "object" || raw.v !== 1) return
        state.persisted = true
        context.telemetryCache?.hydratePersistedDedupe(raw)
        if (raw.q) context.quotaPersistenceCache?.hydratePersistedEntries(raw.q)
      })
      .catch((err) => { context.log.warn("telemetry_dedupe_hydrate_failed", { err: String(err) }) })
    state.hydrating = task
    try { await task } finally { if (state.hydrating === task) state.hydrating = null }
    return
  }
  await state.hydrating
}

export const persistTelemetryDedupe = (context: WsDurableContext, expectedForceCloseGen?: number): Promise<void> =>
  enqueueDedupeSnapshotWrite(context, false, expectedForceCloseGen)

export function clearPersistedTelemetryDedupe(context: WsDurableContext): Promise<void> {
  const state = getDedupeState(context.ctx)
  const needsDelete = !state.hydrated || state.persisted || state.inFlightWrites > 0
  const clearGen = ++state.clearGen
  state.hydrated = true
  state.hydrating = null
  if (!needsDelete || typeof context.ctx.storage?.delete !== "function") {
    state.persisted = false
    return Promise.resolve()
  }
  state.persisted = true
  return enqueueDedupeWrite(state, async () => {
    if (state.clearGen !== clearGen) return
    try {
      await context.ctx.storage.delete(TELEMETRY_DEDUPE_KEY)
      if (state.clearGen === clearGen) state.persisted = false
    } catch (err) { context.log.warn("telemetry_dedupe_clear_failed", { err: String(err) }) }
  })
}

export function invalidatePersistedAgentDedupe(
  context: WsDurableContext,
  agentId: string,
  options?: { lifecycle?: boolean },
): Promise<void> {
  context.telemetryCache?.invalidateAgent(agentId, options)
  return enqueueDedupeSnapshotWrite(context, true)
}
