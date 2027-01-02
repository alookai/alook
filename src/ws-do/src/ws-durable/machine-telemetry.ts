import {
  AgentModelReportSchema,
  BotContextUsageSchema,
  DAILY_TOKEN_USAGE_WINDOW_DAYS,
  DailyTurnEndSummaryListSchema,
  DailyUsageSnapshotSchema,
  HostAgentCloneSnapshotSchema,
  HostBotAuditEventFrameSchema,
  MAX_AGENT_CLONE_SNAPSHOTS,
  MachineTelemetryMessageSchema,
  ProviderQuotaSnapshotSchema,
  RUNNING_PRESETS,
  WS_EVENTS,
  calendarDayKeyDaysAgo,
  dayKeyInTimeZone,
  isBotActivityStatus,
  pickBotActivityPreset,
  utcDayKey,
  utcDayKeyDaysAgo,
  type AgentActivityMessage,
  type BotCloneSummary,
  type BotContextUsage,
  type HostAgentCloneSnapshot,
  type OwnedBotRuntimeState,
  type ProviderQuotaSnapshot,
} from "@alook/shared"
import { createDb, queries, withD1Retry } from "@alook/shared/db"
import { flushDaemonAnalyticsEvents, readMachineSocketAnalyticsDefaults } from "./analytics"
import { setBoundedMapEntry } from "./bounded-map"
import { handleFrameForBoundBot } from "./bound-bot-frame"
import { deliverBotErrorDmAlert, deliverBotMemoryUpdateDmMessage, recordBotHealthyActivity } from "./bot-error-alert"
import {
  hydrateMachinePendingSync,
  persistMachinePendingSync,
  resolvePendingStaleClearMode,
  safeSendWebSocket,
  setPendingStaleClearOverride,
  setPendingStatusUpdate,
  upgradePendingStaleClearForBot,
  type CommunityMachineIdentity,
  type PendingBotStatusUpdate,
  type WsDurableContext,
} from "./internal"
import { scheduleHeartbeatAlarm } from "./machine-lifecycle"
import { reconcileWakeTypingOnActivity } from "./machine-wake-typing"
import { notifyUserOwnedBotRuntime } from "./owned-bot-runtime"
import { notifyUserDO } from "./presence-typing"
import { broadcastBotStatusUpdate } from "./ws-actor-egress"
import {
  prepareActivityProfileUpsert,
  prepareQuotaReplace,
  prepareTurnEndReasonsUpsert,
  prepareUsagePrune,
  prepareMachineTimeZoneUpdate,
  prepareUsageUpsert,
} from "./provider-telemetry-persistence"
import { hydrateTelemetryDedupe, persistTelemetryDedupe } from "./telemetry-cache"

const IDLE_RESET_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000
const TOKEN_USAGE_RECOVERY_DAYS = 2
const TOKEN_USAGE_RETENTION_DAYS = DAILY_TOKEN_USAGE_WINDOW_DAYS + TOKEN_USAGE_RECOVERY_DAYS

const cloneIdEncoder = new TextEncoder()

async function opaqueCloneId(agentId: string, handle: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    cloneIdEncoder.encode(`${agentId}\u0000${handle.toLowerCase()}`),
  )
  const bytes = new Uint8Array(digest).subarray(0, 8)
  let hex = ""
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0")
  }
  return `c_${hex}`
}

async function sanitizeCloneSnapshots(
  agentId: string,
  clones: readonly HostAgentCloneSnapshot[],
): Promise<BotCloneSummary[]> {
  return Promise.all(
    clones.map(async (clone) => ({
      id: clone.channelId?.trim() || (await opaqueCloneId(agentId, clone.handle)),
      purpose: clone.purpose,
      status: clone.status,
      createdAt: clone.createdAt,
      ...(clone.workingSince !== undefined ? { workingSince: clone.workingSince } : {}),
      ...(clone.backend !== undefined ? { backend: clone.backend } : {}),
      ...(clone.model !== undefined ? { model: clone.model } : {}),
    })),
  )
}

interface ValidUsageCalendar {
  timeZone: string
  day: string
}

const USAGE_DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/
const MAX_CACHED_CALENDAR_DAY_ENTRIES = 16
const allowedUsageDaysCache = new Map<string, ReadonlySet<string>>()
const usagePruneOldestDayCache = new Map<string, string>()

function getAllowedUsageDaysSet(anchorDay: string): ReadonlySet<string> {
  const cached = allowedUsageDaysCache.get(anchorDay)
  if (cached) return cached
  const days = new Set<string>()
  for (let offset = 0; offset < DAILY_TOKEN_USAGE_WINDOW_DAYS; offset += 1) {
    days.add(calendarDayKeyDaysAgo(anchorDay, offset))
  }
  setBoundedMapEntry(allowedUsageDaysCache, anchorDay, days, MAX_CACHED_CALENDAR_DAY_ENTRIES)
  return days
}

function getUsagePruneOldestDay(anchorDay: string): string {
  const cached = usagePruneOldestDayCache.get(anchorDay)
  if (cached) return cached
  const oldestDay = calendarDayKeyDaysAgo(anchorDay, TOKEN_USAGE_RETENTION_DAYS - 1)
  setBoundedMapEntry(usagePruneOldestDayCache, anchorDay, oldestDay, MAX_CACHED_CALENDAR_DAY_ENTRIES)
  return oldestDay
}

function isLegalServerCalendarDay(now: Date, day: string): boolean {
  return (
    day === utcDayKey(now)
    || day === dayKeyInTimeZone(now, "Etc/GMT+12")
    || day === dayKeyInTimeZone(now, "Pacific/Kiritimati")
  )
}

function resolveUsageCalendar(
  now: Date,
  rawUsageTimeZone: unknown,
  rawUsageDay: unknown,
  allowCalendar: boolean,
  needAllowedDays: boolean,
): { validUsageCalendar?: ValidUsageCalendar; allowedUsageDays: ReadonlySet<string> | null } {
  const hasUsageCalendarMetadata = rawUsageTimeZone !== undefined || rawUsageDay !== undefined
  let validUsageCalendar: ValidUsageCalendar | undefined
  if (
    allowCalendar
    && typeof rawUsageTimeZone === "string"
    && rawUsageTimeZone.length >= 1
    && rawUsageTimeZone.length <= 128
    && typeof rawUsageDay === "string"
    && USAGE_DAY_KEY_RE.test(rawUsageDay)
  ) {
    try {
      const expectedDay = dayKeyInTimeZone(now, rawUsageTimeZone)
      const dayMatchesExpected =
        rawUsageDay === expectedDay
        || rawUsageDay === calendarDayKeyDaysAgo(expectedDay, 1)
        || rawUsageDay === calendarDayKeyDaysAgo(expectedDay, -1)
      if (dayMatchesExpected && isLegalServerCalendarDay(now, rawUsageDay)) {
        validUsageCalendar = { timeZone: rawUsageTimeZone, day: rawUsageDay }
      }
    } catch { }
  }
  if (!needAllowedDays) {
    return { validUsageCalendar, allowedUsageDays: null }
  }
  const allowedUsageDays = validUsageCalendar
    ? getAllowedUsageDaysSet(validUsageCalendar.day)
    : hasUsageCalendarMetadata
      ? null
      : getAllowedUsageDaysSet(utcDayKey(now))
  return { validUsageCalendar, allowedUsageDays }
}

/**
 * Telemetry handlers are deliberately independent first-match branches. Each
 * returns false only when its schema does not recognize the frame; once a
 * schema matches, binding mismatches and write failures consume the frame.
 * This keeps later schemas from observing a frame already owned by an earlier
 * protocol branch and preserves the original monolith's drop behavior.
 */

/**
 * Daemon activity is translated into the same status fields humans use, so
 * downstream consumers never branch on whether the user is a bot. Running
 * chooses one persisted preset per episode; repeated running frames reuse it.
 * The reporting machine must own the bot before any profile write occurs.
 * Empty status pairs remain writable, while a non-preset pair is treated as
 * a custom owner status. The resulting update uses the common presence
 * audience rather than a bot-specific delivery path.
 */
const MachineTelemetryBaseSchema = MachineTelemetryMessageSchema
  .omit({ usageTimeZone: true, usageDay: true, analyticsEvents: true })
  .loose()

const HostAgentCloneSnapshotListSchema = HostAgentCloneSnapshotSchema
  .array()
  .max(MAX_AGENT_CLONE_SNAPSHOTS)

const DailyUsageSnapshotListSchema = DailyUsageSnapshotSchema
  .array()
  .max(DAILY_TOKEN_USAGE_WINDOW_DAYS)

type AgentActivityBaseState = AgentActivityMessage["state"]

function isAgentActivityState(value: unknown): value is AgentActivityBaseState {
  return value === "idle" || value === "starting" || value === "running" || value === "stopping"
}

function parseAgentActivityBase(
  parsed: unknown,
): { agentId: string; state: AgentActivityBaseState; mainState?: AgentActivityBaseState } | null {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
  const raw = parsed as Record<string, unknown>
  if (raw.type !== "agent_activity" || typeof raw.agentId !== "string" || !isAgentActivityState(raw.state)) {
    return null
  }
  if (raw.mainState !== undefined && !isAgentActivityState(raw.mainState)) return null
  return {
    agentId: raw.agentId,
    state: raw.state,
    ...(raw.mainState !== undefined ? { mainState: raw.mainState } : {}),
  }
}

export function notifyMachineQuotaUpdated(
  context: WsDurableContext,
  identity: CommunityMachineIdentity,
  observedAt: string,
  quota: ProviderQuotaSnapshot,
): Promise<void> {
  return notifyUserDO(context, identity.userId, {
    type: WS_EVENTS.MACHINE_QUOTA_UPDATED,
    machineId: identity.machineId,
    observedAt,
    quota,
  }).then(() => undefined).catch(() => {})
}

function validateUniqueBotDayEntries<T extends { botId: string; day: string }>(
  entries: readonly T[] | undefined,
  agentId: string,
  allowedUsageDays: ReadonlySet<string> | null,
): readonly T[] | undefined {
  if (entries === undefined || allowedUsageDays === null) return undefined
  if (entries.length === 1) {
    const only = entries[0]!
    return only.botId === agentId && allowedUsageDays.has(only.day) ? entries : undefined
  }
  if (entries.length > 1) {
    const seenDays = new Set<string>()
    for (const entry of entries) {
      if (entry.botId !== agentId || !allowedUsageDays.has(entry.day) || seenDays.has(entry.day)) {
        return undefined
      }
      seenDays.add(entry.day)
    }
  }
  return entries
}

export async function handleActivityFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
  activitySeq = 0,
): Promise<boolean> {
  const activityBase = parseAgentActivityBase(parsed)
  if (!activityBase) return false
  const startForceCloseGen = context.machineRuntimeSync?.forceCloseGen ?? 0
  const isStaleAfterOffline = (): boolean => {
    const sync = context.machineRuntimeSync
    return Boolean(sync && activitySeq > 0 && sync.latestOfflineSeq > activitySeq)
  }
  const isForceClosed = (): boolean => {
    const sync = context.machineRuntimeSync
    return Boolean(sync && sync.forceCloseGen !== startForceCloseGen)
  }
  if (isStaleAfterOffline() || isForceClosed()) return true

  const { agentId, state, mainState } = activityBase
  const raw = parsed as Record<string, unknown>
  const now = new Date()
  const { validUsageCalendar, allowedUsageDays } = resolveUsageCalendar(
    now,
    raw.usageTimeZone,
    raw.usageDay,
    true,
    raw.dailyUsage !== undefined || raw.dailyTurnEnds !== undefined,
  )
  const usageParse = raw.dailyUsage === undefined
    ? null
    : DailyUsageSnapshotListSchema.safeParse(raw.dailyUsage)
  const parsedUsage = usageParse?.success ? usageParse.data : undefined
  const validUsage = validateUniqueBotDayEntries(parsedUsage, agentId, allowedUsageDays)
  const turnEndsParse = raw.dailyTurnEnds === undefined
    ? null
    : DailyTurnEndSummaryListSchema.safeParse(raw.dailyTurnEnds)
  const parsedTurnEnds = turnEndsParse?.success ? turnEndsParse.data : undefined
  const validTurnEnds = validateUniqueBotDayEntries(parsedTurnEnds, agentId, allowedUsageDays)
  const quotaParse = raw.quota === undefined
    ? null
    : ProviderQuotaSnapshotSchema.safeParse(raw.quota)
  const validQuota = quotaParse?.success ? quotaParse.data : undefined
  const modelParse = raw.modelObservation === undefined
    ? null
    : AgentModelReportSchema.safeParse(raw.modelObservation)
  const observedModel = modelParse?.success && modelParse.data.agentId === agentId
    && Date.parse(modelParse.data.observedAt) <= now.getTime() + IDLE_RESET_MAX_FUTURE_SKEW_MS
    ? modelParse.data : undefined
  const clonesParse = raw.clones === undefined
    ? null
    : HostAgentCloneSnapshotListSchema.safeParse(raw.clones)
  const validClones = clonesParse?.success ? clonesParse.data : undefined
  let dbInstance: ReturnType<typeof createDb> | undefined
  const getDb = () => (dbInstance ??= createDb(context.env.DB))
  const frameNowMs = now.getTime()
  const startGen = context.telemetryCache?.getAgentGeneration(agentId)
  const startLifecycleGen = context.telemetryCache?.getAgentLifecycleGeneration(agentId)
  const isLifecycleInvalidated = (): boolean =>
    startLifecycleGen !== undefined
    && context.telemetryCache?.getAgentLifecycleGeneration(agentId) !== startLifecycleGen
  const isAborted = (): boolean =>
    isStaleAfterOffline() || isLifecycleInvalidated() || isForceClosed()
  if (
    validUsage !== undefined
    || validTurnEnds !== undefined
    || validQuota !== undefined
    || observedModel !== undefined
  ) {
    await hydrateTelemetryDedupe(context)
    if (isAborted()) return true
  }
  let boundActivityBinding: { isActive: boolean } | null = null
  let shouldClearPendingStatus = false
  let failedBroadcastStatus: PendingBotStatusUpdate | null = null
  await handleFrameForBoundBot(context, {
    frameType: "agent_activity",
    agentId,
    machineId: identity.machineId,
    resolveBinding: async () => {
      const cached = context.telemetryCache?.getBotBinding(identity.machineId, agentId, frameNowMs)
      if (cached) return cached
      const fetched = await withD1Retry(
        () => queries.communityBot.getBotBinding(getDb(), agentId),
        { route: "ws-do:agent-activity-binding" },
      )
      if (fetched && fetched.machineId === identity.machineId && !isAborted()) {
        context.telemetryCache?.setBotBinding(identity.machineId, agentId, fetched, frameNowMs, startGen)
      }
      return fetched
    },
    isMatch: (binding) => binding.machineId === identity.machineId,
    write: async (binding) => {
      if (isAborted()) return
      boundActivityBinding = { isActive: binding.isActive }
      const cachedProfile = context.telemetryCache?.getBotProfile(agentId, frameNowMs)
      const prior = cachedProfile?.hit
        ? cachedProfile.value
        : await withD1Retry(
            () => queries.communityUserProfile.getProfile(getDb(), agentId),
            { route: "ws-do:agent-activity-profile-read" },
          ).then((profile) => {
            if (!isAborted()) {
              context.telemetryCache?.setBotProfile(agentId, profile, frameNowMs, startGen)
            }
            return profile
          })
      if (isAborted()) return
      const priorEmoji = prior?.statusEmoji ? prior.statusEmoji : null
      // `status_text` defaults to "". Normalize it to null so an unset status
      // is writable and does not look like an owner-authored custom status.
      const priorText = prior?.statusText ? prior.statusText : null
      // This path owns only known activity pills. Any other persisted pair is
      // owner-authored and must survive activity heartbeats unchanged.
      const customStatus =
        (priorEmoji !== null || priorText !== null) &&
        !isBotActivityStatus(priorEmoji, priorText)
      // An in-flight heartbeat may arrive after deactivation. Preserve its
      // bounded usage/quota telemetry, but never let an inactive bot project a
      // new activity status to viewers.
      const profileWritable = binding.isActive && !customStatus
      const priorIsRunning =
        priorEmoji !== null &&
        RUNNING_PRESETS.some((preset) => preset.emoji === priorEmoji && preset.text === priorText)

      const preset = profileWritable
        ? (
        state === "running" && priorIsRunning
          ? { emoji: priorEmoji as string, text: priorText as string }
          : pickBotActivityPreset(state === "stopping" ? "idle" : state, Math.random())
        )
        : null
      const profileChanged = preset !== null
        && (preset.emoji !== priorEmoji || preset.text !== priorText)
      const quota = validQuota?.agentBackendId === binding.runtime ? validQuota : undefined
      const nowIso = now.toISOString()
      const nowMs = frameNowMs
      let quotaDay: string | undefined
      if (quota) {
        quotaDay = validUsageCalendar?.day ?? nowIso.slice(0, 10)
        if (!validUsageCalendar && binding.machineTimeZone) {
          try {
            quotaDay = dayKeyInTimeZone(now, binding.machineTimeZone)
          } catch { }
        }
      }
      const quotaToPersist = quota && quotaDay && !context.quotaPersistenceCache?.shouldSkip(
        identity.machineId,
        quota,
        quotaDay,
        nowMs,
      )
        ? { snapshot: quota, day: quotaDay }
        : undefined
      const timeZoneToPersist = validUsageCalendar
        && validUsageCalendar.timeZone !== binding.machineTimeZone
        ? validUsageCalendar.timeZone
        : undefined
      const usageToPersist = (validUsage ?? []).filter(
        (snapshot) => !context.telemetryCache?.shouldSkipUsage(identity.machineId, snapshot),
      )
      const turnEndsToPersist = (validTurnEnds ?? []).filter(
        (summary) => !context.telemetryCache?.shouldSkipTurnEnds(identity.machineId, summary),
      )
      const usagePruneOldestDay = validUsageCalendar
        ? getUsagePruneOldestDay(validUsageCalendar.day)
        : (validUsage && validUsage.length > 0) || (validTurnEnds && validTurnEnds.length > 0)
          ? utcDayKeyDaysAgo(now, TOKEN_USAGE_RETENTION_DAYS - 1)
          : undefined
      const pruneDayToPersist = usagePruneOldestDay
        && !context.telemetryCache?.shouldSkipUsagePrune(identity.machineId, agentId, usagePruneOldestDay)
        ? usagePruneOldestDay
        : undefined
      const statements: D1PreparedStatement[] = []
      const profileStatementIndex = profileChanged && preset ? statements.length : -1
      if (profileChanged && preset) {
        statements.push(prepareActivityProfileUpsert(
          context.env.DB,
          identity.machineId,
          agentId,
          preset.emoji,
          preset.text,
        ))
      }
      if (timeZoneToPersist) {
        statements.push(prepareMachineTimeZoneUpdate(
          context.env.DB,
          identity,
          timeZoneToPersist,
        ))
      }
      const remainingTurnEndsByDay = new Map(turnEndsToPersist.map((summary) => [summary.day, summary]))
      for (const snapshot of usageToPersist) {
        const matchedTurnEnd = remainingTurnEndsByDay.get(snapshot.day)
        if (matchedTurnEnd) remainingTurnEndsByDay.delete(snapshot.day)
        statements.push(
          prepareUsageUpsert(context.env.DB, identity.machineId, snapshot, nowIso, matchedTurnEnd?.reasons),
        )
      }
      for (const summary of remainingTurnEndsByDay.values()) {
        statements.push(prepareTurnEndReasonsUpsert(context.env.DB, identity.machineId, summary, nowIso))
      }
      if (pruneDayToPersist) {
        statements.push(prepareUsagePrune(
          context.env.DB,
          identity.machineId,
          agentId,
          pruneDayToPersist,
        ))
      }
      if (quotaToPersist) {
        statements.push(prepareQuotaReplace(
          context.env.DB,
          identity,
          quotaToPersist.snapshot,
          nowIso,
          quotaToPersist.day,
        ))
      }
      if (statements.length === 0) {
        shouldClearPendingStatus = customStatus
        return
      }
      const results = await withD1Retry(
        async () => {
          if (isAborted()) return []
          return context.env.DB.batch(statements)
        },
        { route: "ws-do:agent-activity-batch" },
      )
      if (isAborted()) return
      shouldClearPendingStatus = customStatus
      if (timeZoneToPersist) {
        context.telemetryCache?.updateMachineTimeZone(identity.machineId, timeZoneToPersist)
      }
      for (const snapshot of usageToPersist) {
        context.telemetryCache?.recordUsage(identity.machineId, snapshot)
      }
      for (const summary of turnEndsToPersist) {
        context.telemetryCache?.recordTurnEnds(identity.machineId, summary)
      }
      if (pruneDayToPersist) {
        context.telemetryCache?.recordUsagePrune(identity.machineId, agentId, pruneDayToPersist)
      }
      if (quotaToPersist) {
        context.quotaPersistenceCache?.record(
          identity.machineId,
          quotaToPersist.snapshot,
          quotaToPersist.day,
          nowMs,
        )
        await notifyMachineQuotaUpdated(context, identity, nowIso, quotaToPersist.snapshot)
      }
      if (
        usageToPersist.length > 0
        || turnEndsToPersist.length > 0
        || pruneDayToPersist !== undefined
        || quotaToPersist !== undefined
      ) {
        await persistTelemetryDedupe(context, startForceCloseGen)
      }
      if (
        profileStatementIndex >= 0
        && preset
        && (results[profileStatementIndex]?.meta.changes ?? 0) > 0
        && !isAborted()
      ) {
        context.telemetryCache?.updateBotProfileStatus(agentId, preset.emoji, preset.text, nowMs)
        const statusPayload: PendingBotStatusUpdate = {
          statusEmoji: preset.emoji,
          statusText: preset.text,
        }
        let broadcastOk = false
        try {
          broadcastOk = await broadcastBotStatusUpdate(
            context,
            agentId,
            statusPayload,
            identity.userId,
          )
        } catch {
          broadcastOk = false
        }
        shouldClearPendingStatus = broadcastOk
        if (!broadcastOk) failedBroadcastStatus = statusPayload
      }
    },
  })
  if ((boundActivityBinding as { isActive: boolean } | null)?.isActive && !isAborted()) {
    if (shouldClearPendingStatus || failedBroadcastStatus !== null) {
      try {
        await hydrateMachinePendingSync(context)
        const sync = context.machineRuntimeSync
        if (!isAborted() && sync) {
          let changed = false
          if (failedBroadcastStatus !== null) {
            setPendingStatusUpdate(sync, agentId, failedBroadcastStatus)
            changed = true
          } else {
            const removedCleared = sync.pendingClearedStatusBotIds.delete(agentId)
            const removedStatus = sync.pendingStatusUpdates.delete(agentId)
            changed = removedCleared || removedStatus
          }
          if (changed) await persistMachinePendingSync(context)
        }
      } catch (err) {
        context.log.warn("activity_pending_clear_sync_failed", {
          agentId,
          machineId: identity.machineId,
          err: String(err),
        })
      }
    }
    const mainActivityState = mainState ?? state
    const runtimeState: OwnedBotRuntimeState =
      mainActivityState === "starting" || mainActivityState === "running"
        ? "working"
        : "idle"
    const effectiveClones = validClones
    const effectiveContextUsage: BotContextUsage | null | undefined = !Object.hasOwn(raw, "contextUsage")
      ? undefined
      : raw.contextUsage === null
        ? null
        : BotContextUsageSchema.safeParse(raw.contextUsage).data
    const runtimeInput = {
      online: true,
      state: runtimeState,
      ...(effectiveClones !== undefined ? { clones: effectiveClones } : {}),
      ...(effectiveContextUsage !== undefined ? { contextUsage: effectiveContextUsage } : {}),
    }
    let runtimeDelivered = true
    if (!context.telemetryCache?.shouldSkipBotRuntime(identity.machineId, agentId, runtimeInput, frameNowMs)) {
      runtimeDelivered = false
      try {
        const sanitizedClones = effectiveClones !== undefined
          ? (effectiveClones.length > 0 ? await sanitizeCloneSnapshots(agentId, effectiveClones) : [])
          : undefined
        if (isAborted()) return true
        const delivered = await notifyUserOwnedBotRuntime(context, identity.userId, {
          op: "upsert_bot",
          botId: agentId,
          machineId: identity.machineId,
          online: true,
          state: runtimeState,
          ...(sanitizedClones !== undefined ? { clones: sanitizedClones } : {}),
          ...(effectiveContextUsage !== undefined ? { contextUsage: effectiveContextUsage } : {}),
        })
        runtimeDelivered = delivered
        if (delivered && !isAborted()) {
          context.telemetryCache?.recordBotRuntime(identity.machineId, agentId, runtimeInput, frameNowMs)
        }
      } catch (err) {
        context.log.warn("agent runtime owner notify failed", { agentId, err: String(err) })
      }
    }
    const sync = context.machineRuntimeSync
    if (!isAborted() && sync) {
      if (runtimeDelivered) {
        if (!sync.pendingSyncHydrated || resolvePendingStaleClearMode(sync, agentId) !== null) {
          try {
            await hydrateMachinePendingSync(context)
            if (!isAborted() && setPendingStaleClearOverride(sync, agentId, null)) {
              await persistMachinePendingSync(context)
            }
          } catch (err) {
            context.log.warn("activity_stale_clear_exempt_failed", { agentId, err: String(err) })
          }
        }
      } else {
        if (activitySeq > 0 && sync.latestActivitySeqByBotId.get(agentId) === activitySeq) {
          sync.latestActivitySeqByBotId.delete(agentId)
        }
        const hasWorkingClones = Boolean(effectiveClones?.some((c) => c.status === "working"))
        if ((state === "idle" || state === "stopping") && runtimeState === "idle" && !hasWorkingClones) {
          try {
            await hydrateMachinePendingSync(context)
            if (!isAborted()) {
              const wasPending = sync.pendingOwnedBotRuntimeSync
              sync.pendingOwnedBotRuntimeSync = true
              const upgraded = upgradePendingStaleClearForBot(sync, agentId, "idle_only")
              if (!upgraded) sync.pendingSyncMutationGen += 1
              if (!wasPending || upgraded) {
                await persistMachinePendingSync(context)
                if (!isAborted()) await scheduleHeartbeatAlarm(context)
              }
            }
          } catch (err) {
            context.log.warn("activity_stale_clear_upgrade_failed", { agentId, err: String(err) })
          }
        }
      }
    }
    if (!isAborted()) {
      await reconcileWakeTypingOnActivity(context, {
        agentId,
        aggregateState: state,
        mainWorking: runtimeState === "working",
        ...(validClones !== undefined ? { clones: validClones } : {}),
        nowMs: frameNowMs,
      })
    }
  }
  if (
    observedModel
    && !isAborted()
    && !context.telemetryCache?.shouldSkipModelObservation(identity.machineId, observedModel)
  ) {
    try {
      const outcome = await withD1Retry(
        () => queries.communityBot.recordBotModelObservation(
          getDb(),
          identity.userId,
          identity.machineId,
          observedModel,
        ),
        { route: "ws-do:agent-activity-model" },
      )
      const sameGen = startGen === undefined || context.telemetryCache?.getAgentGeneration(agentId) === startGen
      if (outcome !== "rejected" && !isAborted() && sameGen) {
        const changed = context.telemetryCache?.recordModelObservation(identity.machineId, observedModel) ?? true
        if (changed || outcome === "written") await persistTelemetryDedupe(context, startForceCloseGen)
        if (outcome === "written" && changed) {
          await notifyUserDO(context, identity.userId, {
            type: WS_EVENTS.BOT_MODEL_CHANGED,
            botId: agentId,
            runtimeConfigRevision: observedModel.runtimeConfigRevision,
          })
        }
      }
    } catch (err) { context.log.warn("agent model observation write failed", { agentId, err: String(err) }) }
  }
  return true
}

export async function handleMachineTelemetryFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
  ws?: WebSocket,
): Promise<boolean> {
  const frameParse = MachineTelemetryBaseSchema.safeParse(parsed)
  if (!frameParse.success) return false

  const raw = parsed as Record<string, unknown>
  flushDaemonAnalyticsEvents(
    context.env,
    raw.analyticsEvents,
    readMachineSocketAnalyticsDefaults(ws, identity),
  )
  return true
}

/**
 * Audit payload serialization happens before the shared bound-bot scaffold.
 * Serialization failures are not persistence loss and remain outside the
 * `ws_frame_dropped_write` SLO; binding failures do too. Only the insert path
 * uses the audit-write category, and successful rows notify the owner alone.
 * Insert, rolling prune, and the guarded Awake stamp stay atomic in the query
 * layer. Ordinary telemetry uses server time; idle reset uses its authenticated,
 * validated durable barrier time so delayed replay preserves product meaning.
 * A null insert produces no notification but still receives an idempotent ack.
 * This path must never use the general presence audience because per-bot
 * activity is private to the owner.
 * The stored payload remains a JSON string for the audit query while the
 * outbound payload retains the parsed object shape. sessionId and launchId
 * preserve null-vs-omitted normalization from the strict frame schema.
 */
type ParsedBotAuditEvent = ReturnType<typeof HostBotAuditEventFrameSchema.parse>["event"]

function botAuditCoalesceKey(event: ParsedBotAuditEvent): string | null {
  if (event.kind === "tool_call") {
    const name = event.payload.name.trim().toLowerCase()
    return name ? `tool_call:${name}` : null
  }
  if (event.kind === "cli_invocation") {
    const subcommand = event.payload.subcommand.trim()
    const propertyType = event.payload.propertyType?.trim() ?? ""
    return subcommand ? `cli_invocation:${subcommand}:${propertyType}` : null
  }
  return null
}

export async function handleAuditFrame(
  context: WsDurableContext,
  ws: WebSocket,
  parsed: unknown,
  identity: CommunityMachineIdentity,
): Promise<boolean> {
  const auditParse = HostBotAuditEventFrameSchema.safeParse(parsed)
  if (!auditParse.success) return false

  const frame = auditParse.data
  const isIdleReset =
    frame.event.kind === "session_reset" &&
    frame.event.payload.trigger === "idle_timeout"
  if (
    isIdleReset
    && Date.parse(frame.occurredAt!) > Date.now() + IDLE_RESET_MAX_FUTURE_SKEW_MS
  ) {
    context.log.warn("ws_frame_dropped", {
      category: "ws_frame_dropped",
      frame_type: "bot_audit_event",
      phase: "future_occurred_at",
      agentId: frame.agentId,
      machineId: identity.machineId,
    })
    return true
  }
  let payload: string
  try {
    payload = JSON.stringify(frame.event.payload)
  } catch (err) {
    context.log.warn("ws_frame_dropped", {
      category: "ws_frame_dropped",
      frame_type: "bot_audit_event",
      phase: "serialize",
      agentId: frame.agentId,
      machineId: identity.machineId,
      err: err instanceof Error ? err : new Error(String(err)),
    })
    return true
  }
  const startForceCloseGen = context.machineRuntimeSync?.forceCloseGen ?? 0
  const startGen = context.telemetryCache?.getAgentGeneration(frame.agentId)
  const startLifecycleGen = context.telemetryCache?.getAgentLifecycleGeneration(frame.agentId)
  const isAborted = (): boolean => {
    const sync = context.machineRuntimeSync
    if (sync && sync.forceCloseGen !== startForceCloseGen) return true
    if (
      startLifecycleGen !== undefined
      && context.telemetryCache?.getAgentLifecycleGeneration(frame.agentId) !== startLifecycleGen
    ) {
      return true
    }
    return false
  }
  if (isAborted()) return true
  const db = createDb(context.env.DB)
  const auditNowMs = Date.now()
  await handleFrameForBoundBot(context, {
    frameType: "bot_audit_event",
    agentId: frame.agentId,
    machineId: identity.machineId,
    writeCategory: "ws_frame_dropped_write",
    resolveBinding: async () => {
      if (isAborted()) return null
      const cached = context.telemetryCache?.getBotBindingWithOwner(identity.machineId, frame.agentId, auditNowMs)
      if (cached) return cached
      const fetched = await withD1Retry(
        () => queries.communityBot.getBotBindingWithOwner(db, frame.agentId),
        { route: "ws-do:bot-audit-binding" },
      )
      if (fetched && fetched.machineId === identity.machineId && !isAborted()) {
        context.telemetryCache?.setBotBindingWithOwner(
          identity.machineId,
          frame.agentId,
          fetched,
          auditNowMs,
          startGen,
        )
      }
      return fetched
    },
    isMatch: (binding) => binding.machineId === identity.machineId && !isAborted(),
    write: async (binding) => {
      if (isAborted()) return
      if (frame.event.kind === "memory_updated") {
        const outcome = await deliverBotMemoryUpdateDmMessage(context, db, {
          ownerUserId: binding.ownerUserId,
          botId: frame.agentId,
          botName: binding.name,
          botDiscriminator: binding.discriminator,
          eventId: frame.eventId ?? null,
          payload: frame.event.payload,
          occurredAt: frame.occurredAt ?? null,
        })
        if (outcome !== "failed" && frame.eventId && !isAborted()) {
          safeSendWebSocket(ws, JSON.stringify({ type: "bot_audit_event_ack", eventId: frame.eventId }))
        }
        return
      }
      const coalesceKey = botAuditCoalesceKey(frame.event)
      if (
        coalesceKey
        && context.telemetryCache?.shouldCoalesceBotAuditEvent(
          frame.agentId,
          coalesceKey,
          auditNowMs,
        )
      ) {
        await recordBotHealthyActivity(context, frame.agentId)
        if (frame.eventId && !isAborted()) {
          safeSendWebSocket(ws, JSON.stringify({ type: "bot_audit_event_ack", eventId: frame.eventId }))
        }
        return
      }
      const createdAt = isIdleReset
        ? new Date(Date.parse(frame.occurredAt!)).toISOString()
        : new Date().toISOString()
      const extraStatements = isIdleReset
        ? [queries.communityBot.touchBotRefreshContextForAuditEventStatement(
          db,
          frame.agentId,
          frame.eventId!,
          createdAt,
        )]
        : []
      const inserted = await queries.communityBotAuditLog.insertBotActivityEventAndPrune(
        db,
        {
          ...(frame.eventId ? { id: frame.eventId } : {}),
          botId: frame.agentId,
          sessionId: frame.sessionId ?? null,
          launchId: frame.launchId ?? null,
          kind: frame.event.kind,
          payload,
          ...(isIdleReset ? { createdAt } : {}),
        },
        extraStatements,
      )
      if (isAborted()) return
      if (inserted) {
        if (coalesceKey) {
          context.telemetryCache?.recordBotAuditEvent(frame.agentId, coalesceKey, auditNowMs)
        }
        await notifyUserDO(context, binding.ownerUserId, {
          type: WS_EVENTS.BOT_AUDIT_EVENT,
          botId: frame.agentId,
          id: inserted.id,
          kind: frame.event.kind,
          payload: frame.event.payload,
          sessionId: frame.sessionId ?? null,
          launchId: frame.launchId ?? null,
          createdAt: inserted.createdAt,
        }).catch(() => { })
        if (isAborted()) return
        if (frame.event.kind === "tool_call" || frame.event.kind === "cli_invocation") {
          await recordBotHealthyActivity(context, frame.agentId)
        } else if (frame.event.kind === "error") {
          await deliverBotErrorDmAlert(context, db, {
            ownerUserId: binding.ownerUserId,
            botId: frame.agentId,
            botName: binding.name,
            botDiscriminator: binding.discriminator,
            eventId: inserted.id,
            scope: frame.event.payload.scope,
            code: frame.event.payload.code,
            message: frame.event.payload.message,
            model: frame.event.payload.model,
            occurredAt: inserted.createdAt,
          })
        }
      }
      if (frame.eventId && !isAborted()) {
        safeSendWebSocket(ws, JSON.stringify({ type: "bot_audit_event_ack", eventId: frame.eventId }))
      }
    },
  })
  return true
}
