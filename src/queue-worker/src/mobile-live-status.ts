import {
  LIVE_STATUS_MAX_LIVE_BOTS,
  buildLiveStatusSnapshot,
  canonicalCommunityUserImage,
  createLogger,
  formatLiveStatusRowCopy,
  isValidLiveStatusDeepLink,
  mapWithConcurrency,
  type LiveStatusBotV1,
  type LiveStatusRowV1,
  type LiveStatusSnapshotV1,
  type MobileLiveStatusQueueTaskV1,
} from "@alook/shared"
import { recordWorkerAnalyticsEvent } from "@alook/shared/analytics"
import { decrypt } from "@alook/shared/crypto"
import { queries, type Database } from "@alook/shared/db"
import { QUEUE_ANALYTICS_DEFAULTS } from "./analytics"
import { sendApnsLiveActivityNotification } from "./providers/apns"
import {
  getPushProviderDiagnostic,
  type PushProvider,
  type PushProviderStage,
} from "./providers/diagnostics"
import { getFcmAccessToken, sendFcmLiveStatusNotification } from "./providers/fcm"

const log = createLogger({ service: "queue-worker-mobile-live-status" })

export const MOBILE_LIVE_STATUS_FANOUT_CONCURRENCY = 6
const OWNED_BOT_RUNTIME_TIMEOUT_MS = 2_000

export interface OwnedBotRuntimeSummary {
  online: boolean
  activityState: "idle" | "running"
  workingClones: number
  totalClones: number
}

export type MobileLiveStatusResult =
  | { outcome: "skip"; reason: "no_capable_devices" }
  | {
      outcome: "processed"
      phase: LiveStatusSnapshotV1["phase"]
      attempted: number
      sent: number
      skipped: number
      invalidated: number
    }

export type MobileLiveStatusDependencies = {
  listDevicesForUsers: typeof queries.communityPushDevice.listActivePushDevicesForUsers
  disableDevice: typeof queries.communityPushDevice.disablePushDevice
  clearLiveActivityPushToken: typeof queries.communityPushDevice.clearPushDeviceLiveActivityPushToken
  updateLiveActivityTokens: typeof queries.communityPushDevice.updatePushDeviceLiveActivityTokens
  listOwnedBots: typeof queries.communityBot.listBotsForOwner
  listVisibleAnchorScope: typeof queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser
  listOwnerBotTaskData: typeof queries.communityBotTask.listOwnerBotTaskData
  fetchOwnedBotRuntime: (
    env: Env,
    ownerUserId: string,
  ) => Promise<Record<string, OwnedBotRuntimeSummary>>
  decrypt: typeof decrypt
  getFcmAccessToken: typeof getFcmAccessToken
  sendApnsLiveActivity: typeof sendApnsLiveActivityNotification
  sendFcmLiveStatus: typeof sendFcmLiveStatusNotification
  nowMs?: () => number
}

function isRuntimeSummary(value: unknown): value is OwnedBotRuntimeSummary {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.online === "boolean"
    && (rec.activityState === "idle" || rec.activityState === "running")
    && typeof rec.workingClones === "number"
    && Number.isFinite(rec.workingClones)
    && typeof rec.totalClones === "number"
    && Number.isFinite(rec.totalClones)
  )
}

async function fetchOwnedBotRuntimeFromWsDo(
  env: Env,
  ownerUserId: string,
): Promise<Record<string, OwnedBotRuntimeSummary>> {
  const worker = env.WS_DO_WORKER
  if (!worker || typeof worker.fetch !== "function") {
    throw new Error("WS_DO_WORKER is not configured")
  }
  const token = env.ALOOK_INTERNAL_TOKEN?.trim()
  const signal = typeof AbortSignal?.timeout === "function"
    ? AbortSignal.timeout(OWNED_BOT_RUNTIME_TIMEOUT_MS)
    : undefined
  const response = await worker.fetch("http://internal/presence/owned-bot-runtime", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ ownerUserId }),
    ...(signal ? { signal } : {}),
  })
  if (!response.ok) {
    void response.body?.cancel?.().catch?.(() => {})
    throw new Error(`owned-bot-runtime fetch failed (${response.status})`)
  }
  const parsed = (await response.json()) as { bots?: unknown } | null
  if (!parsed || typeof parsed.bots !== "object" || parsed.bots === null || Array.isArray(parsed.bots)) {
    throw new Error("owned-bot-runtime returned malformed body")
  }
  const out: Record<string, OwnedBotRuntimeSummary> = {}
  for (const [botId, entry] of Object.entries(parsed.bots as Record<string, unknown>)) {
    if (isRuntimeSummary(entry)) out[botId] = entry
  }
  return out
}

const defaultDependencies: MobileLiveStatusDependencies = {
  listDevicesForUsers: (...args) => queries.communityPushDevice.listActivePushDevicesForUsers(...args),
  disableDevice: (...args) => queries.communityPushDevice.disablePushDevice(...args),
  clearLiveActivityPushToken: (...args) =>
    queries.communityPushDevice.clearPushDeviceLiveActivityPushToken(...args),
  updateLiveActivityTokens: (...args) =>
    queries.communityPushDevice.updatePushDeviceLiveActivityTokens(...args),
  listOwnedBots: (...args) => queries.communityBot.listBotsForOwner(...args),
  listVisibleAnchorScope: (...args) =>
    queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser(...args),
  listOwnerBotTaskData: (...args) => queries.communityBotTask.listOwnerBotTaskData(...args),
  fetchOwnedBotRuntime: fetchOwnedBotRuntimeFromWsDo,
  decrypt,
  getFcmAccessToken,
  sendApnsLiveActivity: sendApnsLiveActivityNotification,
  sendFcmLiveStatus: sendFcmLiveStatusNotification,
}

export function coalesceMobileLiveStatusTasks(
  tasks: readonly MobileLiveStatusQueueTaskV1[],
): Map<string, MobileLiveStatusQueueTaskV1> {
  const merged = new Map<string, MobileLiveStatusQueueTaskV1>()
  for (const task of tasks) {
    const prev = merged.get(task.viewerUserId)
    if (!prev) {
      merged.set(task.viewerUserId, { ...task })
      continue
    }
    const urgency =
      prev.urgency === "immediate" || task.urgency === "immediate"
        ? "immediate"
        : (prev.urgency ?? task.urgency)
    const excludeInstallationId =
      prev.excludeInstallationId !== undefined && prev.excludeInstallationId === task.excludeInstallationId
        ? prev.excludeInstallationId
        : undefined
    merged.set(task.viewerUserId, {
      version: 1,
      kind: "mobile-live-status",
      viewerUserId: prev.viewerUserId,
      revision: Math.max(prev.revision, task.revision),
      issuedAtMs: Math.max(prev.issuedAtMs, task.issuedAtMs),
      ...(urgency ? { urgency } : {}),
      ...(excludeInstallationId ? { excludeInstallationId } : {}),
    })
  }
  return merged
}

export function createMobileLiveStatusBatchContext(
  db: Database,
  tasks: readonly MobileLiveStatusQueueTaskV1[],
  dependencies: Pick<MobileLiveStatusDependencies, "listDevicesForUsers"> = defaultDependencies,
) {
  const coalescedByViewer = coalesceMobileLiveStatusTasks(tasks)
  const viewerIds = [...coalescedByViewer.keys()]
  let devicesPromise: ReturnType<typeof dependencies.listDevicesForUsers> | null = null
  const inFlightByViewer = new Map<string, Promise<MobileLiveStatusResult>>()

  const loadDevices = () => {
    if (!devicesPromise) {
      devicesPromise = viewerIds.length === 0
        ? Promise.resolve(new Map())
        : dependencies.listDevicesForUsers(db, viewerIds)
    }
    return devicesPromise
  }

  return {
    resolveTask: (task: MobileLiveStatusQueueTaskV1) => coalescedByViewer.get(task.viewerUserId) ?? task,
    getActiveDevices: async (viewerUserId: string) => (await loadDevices()).get(viewerUserId) ?? [],
    runOnce: (
      viewerUserId: string,
      execute: () => Promise<MobileLiveStatusResult>,
    ): Promise<MobileLiveStatusResult> => {
      let pending = inFlightByViewer.get(viewerUserId)
      if (!pending) {
        pending = execute()
        inFlightByViewer.set(viewerUserId, pending)
      }
      return pending
    },
  }
}

export type MobileLiveStatusBatchContext = ReturnType<typeof createMobileLiveStatusBatchContext>

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is not configured`)
  return value
}

function isLiveStatusCapableDevice(
  device: queries.communityPushDevice.ActivePushDevice,
): boolean {
  if (device.platform === "ios") {
    return (
      queries.communityPushDevice.hasPushDeviceCapability(
        device.capabilities,
        queries.communityPushDevice.PUSH_CAPABILITY_LIVE_ACTIVITY_IOS,
      )
      && Boolean(device.liveActivityPushTokenEncrypted || device.liveActivityStartTokenEncrypted)
    )
  }
  return queries.communityPushDevice.hasPushDeviceCapability(
    device.capabilities,
    queries.communityPushDevice.PUSH_CAPABILITY_LIVE_UPDATES_ANDROID,
  )
}

function parseTimestampMs(raw: string | null | undefined, fallbackMs: number): number {
  if (!raw) return fallbackMs
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallbackMs
}

function buildTaskDeepLink(input: {
  serverId: string | null
  channelId: string
  messageSeq: number
}): string {
  const seqSuffix =
    typeof input.messageSeq === "number" && Number.isSafeInteger(input.messageSeq) && input.messageSeq > 0
      ? `?seq=${input.messageSeq}`
      : ""
  const candidate = input.serverId
    ? `/c/channels/${input.serverId}/${input.channelId}${seqSuffix}`
    : `/c/me/${input.channelId}${seqSuffix}`
  return isValidLiveStatusDeepLink(candidate) ? candidate : "/c/me/bots"
}

type TaskBucket = {
  messageId: string
  serverId: string | null
  channelId: string
  messageSeq: number
  botNames: string[]
  hasNeedsYou: boolean
  hasBlocked: boolean
  hasRunning: boolean
  updatedAtMs: number
  latestNeedsYouNote: { note: string; updatedAtMs: number } | null
  latestBlockedNote: { note: string; updatedAtMs: number } | null
  latestRunningNote: { note: string; updatedAtMs: number } | null
}

function pickNewerNote(
  current: { note: string; updatedAtMs: number } | null,
  rawNote: string | null | undefined,
  updatedAtMs: number,
): { note: string; updatedAtMs: number } | null {
  const trimmed = rawNote?.trim()
  if (!trimmed) return current
  if (!current || updatedAtMs >= current.updatedAtMs) {
    return { note: trimmed, updatedAtMs }
  }
  return current
}

async function projectViewerLiveStatusSnapshot(
  db: Database,
  env: Env,
  task: MobileLiveStatusQueueTaskV1,
  dependencies: MobileLiveStatusDependencies,
  nowMs: number,
): Promise<LiveStatusSnapshotV1> {
  const [ownedBots, anchorScope] = await Promise.all([
    dependencies.listOwnedBots(db, task.viewerUserId),
    dependencies.listVisibleAnchorScope(db, task.viewerUserId),
  ])

  if (ownedBots.length === 0) {
    return buildLiveStatusSnapshot({
      revision: task.revision,
      updatedAtMs: nowMs,
      liveCount: 0,
      activeTasksCount: 0,
      needsYouCount: 0,
    })
  }

  const ownedBotIds = new Set(ownedBots.map((bot) => bot.id))
  const ownedBotNameById = new Map(ownedBots.map((bot) => [bot.id, bot.name]))
  const [runtimeBots, taskData] = await Promise.all([
    dependencies.fetchOwnedBotRuntime(env, task.viewerUserId),
    anchorScope.anchorChannelIds.length > 0
      ? dependencies.listOwnerBotTaskData(db, {
          ownerUserId: task.viewerUserId,
          botIds: [...ownedBotIds],
          visibleAnchorChannelIds: anchorScope.anchorChannelIds,
          doneSinceIso: new Date(nowMs).toISOString(),
          maxDone: 1,
        })
      : Promise.resolve({ activeMarks: [], recentDoneEvents: [] }),
  ])

  // Project live bots matching active-sessions-model.ts semantics.
  let liveCount = 0
  const liveCandidates: Array<{
    bot: LiveStatusBotV1
    sessions: number
    workingClones: number
    isWorking: boolean
  }> = []
  for (const bot of ownedBots) {
    const rt = runtimeBots[bot.id]
    if (!rt?.online) continue
    const isWorking = rt.activityState === "running"
    const workingClones = Math.max(0, Math.floor(rt.workingClones))
    const sessions = workingClones + (isWorking ? 1 : 0)
    if (sessions <= 0) continue
    liveCount += sessions
    const avatarUrl = canonicalCommunityUserImage(bot.id, bot.image, bot.avatarVersion)
    liveCandidates.push({
      bot: {
        id: bot.id,
        name: bot.name,
        ...(avatarUrl ? { avatarUrl } : {}),
      },
      sessions,
      workingClones,
      isWorking,
    })
  }
  liveCandidates.sort(
    (a, b) =>
      b.sessions - a.sessions
      || b.workingClones - a.workingClones
      || Number(b.isWorking) - Number(a.isWorking)
      || a.bot.name.localeCompare(b.bot.name),
  )
  const liveBots = liveCandidates.slice(0, LIVE_STATUS_MAX_LIVE_BOTS).map((entry) => entry.bot)

  // Fail-closed Hide My Bots visibility filter identical to GET /api/community/bots/tasks.
  const buckets = new Map<string, TaskBucket>()
  for (const mark of taskData.activeMarks) {
    if (!ownedBotIds.has(mark.botId)) continue
    const blockedByIds = mark.blocked !== 0
      ? queries.communityMessageMark.parseBlockedByIds(mark.blockedBy)
      : []
    const isNeedsYou = mark.blocked !== 0 && blockedByIds.includes(task.viewerUserId)
    if (mark.messageAuthorIsVisibleBot && !isNeedsYou) continue

    const isBlocked = mark.blocked !== 0
    const isHold = !isBlocked && Boolean(mark.hold)
    const markUpdatedAtMs = parseTimestampMs(mark.updatedAt ?? mark.createdAt, nowMs)
    let bucket = buckets.get(mark.messageId)
    if (!bucket) {
      bucket = {
        messageId: mark.messageId,
        serverId: mark.serverId,
        channelId: mark.channelId,
        messageSeq: mark.messageSeq,
        botNames: [],
        hasNeedsYou: false,
        hasBlocked: false,
        hasRunning: false,
        updatedAtMs: markUpdatedAtMs,
        latestNeedsYouNote: null,
        latestBlockedNote: null,
        latestRunningNote: null,
      }
      buckets.set(mark.messageId, bucket)
    }
    const botName = ownedBotNameById.get(mark.botId)
    if (botName) bucket.botNames.push(botName)
    if (markUpdatedAtMs > bucket.updatedAtMs) bucket.updatedAtMs = markUpdatedAtMs
    if (isNeedsYou) {
      bucket.hasNeedsYou = true
      bucket.latestNeedsYouNote = pickNewerNote(bucket.latestNeedsYouNote, mark.note, markUpdatedAtMs)
    } else if (isBlocked) {
      bucket.hasBlocked = true
      bucket.latestBlockedNote = pickNewerNote(bucket.latestBlockedNote, mark.note, markUpdatedAtMs)
    } else if (!isHold) {
      bucket.hasRunning = true
      bucket.latestRunningNote = pickNewerNote(bucket.latestRunningNote, mark.note, markUpdatedAtMs)
    }
  }

  let activeTasksCount = 0
  let needsYouCount = 0
  let blockedOtherCount = 0
  let holdTasksCount = 0
  const taskRows: LiveStatusRowV1[] = []

  for (const bucket of buckets.values()) {
    if (!bucket.hasNeedsYou && !bucket.hasBlocked && !bucket.hasRunning) {
      // Hold-only tasks are excluded from active counts and auto-dismiss.
      holdTasksCount += 1
      continue
    }
    const deepLink = buildTaskDeepLink(bucket)
    if (bucket.hasNeedsYou) {
      needsYouCount += 1
      const copy = formatLiveStatusRowCopy({
        kind: "needs_you",
        botNames: bucket.botNames,
        note: bucket.latestNeedsYouNote?.note,
      })
      taskRows.push({
        kind: "needs_you",
        title: copy.title,
        subtitle: copy.subtitle,
        deepLink,
        accent: "amber",
        updatedAtMs: bucket.updatedAtMs,
      })
    } else if (bucket.hasBlocked) {
      activeTasksCount += 1
      blockedOtherCount += 1
      const copy = formatLiveStatusRowCopy({
        kind: "blocked",
        botNames: bucket.botNames,
        note: bucket.latestBlockedNote?.note,
      })
      taskRows.push({
        kind: "task",
        title: copy.title,
        subtitle: copy.subtitle,
        deepLink,
        accent: "neutral",
        updatedAtMs: bucket.updatedAtMs,
      })
    } else {
      activeTasksCount += 1
      const copy = formatLiveStatusRowCopy({
        kind: "running",
        botNames: bucket.botNames,
        note: bucket.latestRunningNote?.note,
      })
      taskRows.push({
        kind: "task",
        title: copy.title,
        subtitle: copy.subtitle,
        deepLink,
        accent: "green",
        updatedAtMs: bucket.updatedAtMs,
      })
    }
  }

  taskRows.sort((a, b) => {
    const rankDiff = (a.kind === "needs_you" ? 0 : 1) - (b.kind === "needs_you" ? 0 : 1)
    return rankDiff || b.updatedAtMs - a.updatedAtMs
  })

  const hasTasks = activeTasksCount > 0 || needsYouCount > 0
  const items: LiveStatusRowV1[] = hasTasks
    ? taskRows
    : liveCandidates.map((entry) => {
        const copy = formatLiveStatusRowCopy({
          kind: "live_bot",
          botNames: [entry.bot.name],
          activeSessions: entry.sessions,
        })
        return {
          kind: "live_bot" as const,
          title: copy.title,
          subtitle: copy.subtitle,
          deepLink: "/c/me/bots",
          accent: "green" as const,
          updatedAtMs: nowMs,
        }
      })

  return buildLiveStatusSnapshot({
    revision: task.revision,
    updatedAtMs: nowMs,
    liveCount,
    activeTasksCount,
    needsYouCount,
    blockedOtherCount,
    holdTasksCount,
    liveBots,
    items,
  })
}

type DeviceDeliveryOutcome = "sent" | "skipped" | "invalid-token" | "invalid-payload"

export async function processMobileLiveStatusTask(
  db: Database,
  env: Env,
  rawTask: MobileLiveStatusQueueTaskV1,
  dependencies: MobileLiveStatusDependencies = defaultDependencies,
  batchContext?: MobileLiveStatusBatchContext,
): Promise<MobileLiveStatusResult> {
  const ctx = batchContext ?? createMobileLiveStatusBatchContext(db, [rawTask], dependencies)
  const task = ctx.resolveTask(rawTask)

  return ctx.runOnce(task.viewerUserId, async () => {
    const activeDevices = await ctx.getActiveDevices(task.viewerUserId)
    const eligibleDevices = task.excludeInstallationId
      ? activeDevices.filter((device) => device.installationId !== task.excludeInstallationId)
      : activeDevices
    const capableDevices = eligibleDevices.filter(isLiveStatusCapableDevice)
    if (capableDevices.length === 0) {
      return { outcome: "skip", reason: "no_capable_devices" }
    }

    const nowMs = (dependencies.nowMs ?? Date.now)()
    const nowSec = Math.floor(nowMs / 1000)
    const nowIso = new Date(nowMs).toISOString()
    const snapshot = await projectViewerLiveStatusSnapshot(db, env, task, dependencies, nowMs)

    let fcmAccessTokenPromise: Promise<string> | null = null
    const getSharedFcmAccessToken = () => {
      if (!fcmAccessTokenPromise) {
        fcmAccessTokenPromise = dependencies.getFcmAccessToken({
          clientEmail: required(env.FCM_CLIENT_EMAIL, "FCM_CLIENT_EMAIL"),
          privateKey: required(env.FCM_PRIVATE_KEY, "FCM_PRIVATE_KEY"),
        })
      }
      return fcmAccessTokenPromise
    }

    const recordMetric = (
      provider: PushProvider,
      platform: string,
      outcome: "ok" | "error",
      durationMs: number,
      errorCode?: string,
    ) => {
      recordWorkerAnalyticsEvent(
        env.ANALYTICS,
        {
          kind: "operation",
          name: "push.live_status",
          actorId: task.viewerUserId,
          surface: provider,
          target: platform,
          outcome,
          ...(errorCode ? { errorCode } : {}),
          durationMs,
        },
        QUEUE_ANALYTICS_DEFAULTS,
      )
    }

    const highUrgency =
      snapshot.phase === "ended"
      || snapshot.needsYouCount > 0
      || task.urgency === "immediate"

    const outcomes = await mapWithConcurrency<
      queries.communityPushDevice.ActivePushDevice,
      DeviceDeliveryOutcome
    >(capableDevices, MOBILE_LIVE_STATUS_FANOUT_CONCURRENCY, async (device) => {
      const startedAt = Date.now()
      const provider: PushProvider = device.platform === "ios" ? "apns" : "fcm"
      let stage: PushProviderStage = "decrypt"

      try {
        if (device.platform === "ios") {
          const hasPushToken = Boolean(device.liveActivityPushTokenEncrypted)
          const hasStartToken = Boolean(device.liveActivityStartTokenEncrypted)
          if (snapshot.phase === "ended" && !hasPushToken) {
            return "skipped"
          }
          const event = snapshot.phase === "ended"
            ? "end"
            : hasPushToken
              ? "update"
              : "start"
          const encryptedToken = event === "start"
            ? device.liveActivityStartTokenEncrypted
            : device.liveActivityPushTokenEncrypted
          if (!encryptedToken || (event === "start" && !hasStartToken)) {
            return "skipped"
          }
          const providerToken = dependencies.decrypt(
            encryptedToken,
            required(env.ENCRYPTION_KEY, "ENCRYPTION_KEY"),
          )
          stage = "credential_fingerprint"
          const priority = event === "start" || highUrgency ? "10" : "5"
          const providerResult = await dependencies.sendApnsLiveActivity({
            providerToken,
            providerEnvironment: device.providerEnvironment,
            event,
            priority,
            snapshot,
            nowSec,
            config: {
              teamId: required(env.APNS_TEAM_ID, "APNS_TEAM_ID"),
              keyId: required(env.APNS_KEY_ID, "APNS_KEY_ID"),
              privateKey: required(env.APNS_PRIVATE_KEY, "APNS_PRIVATE_KEY"),
              topic: required(env.APNS_TOPIC, "APNS_TOPIC"),
            },
          })

          // Clear ONLY the ended/invalidated Live Activity token column; preserve alert token.
          if (event === "end") {
            if (providerResult.outcome === "sent" || providerResult.outcome === "invalid-token") {
              await dependencies.clearLiveActivityPushToken(db, {
                userId: task.viewerUserId,
                installationId: device.installationId,
                now: nowIso,
              })
            }
          } else if (providerResult.outcome === "invalid-token") {
            if (event === "update") {
              await dependencies.clearLiveActivityPushToken(db, {
                userId: task.viewerUserId,
                installationId: device.installationId,
                now: nowIso,
              })
            } else {
              await dependencies.updateLiveActivityTokens(db, {
                userId: task.viewerUserId,
                installationId: device.installationId,
                startTokenEncrypted: null,
                now: nowIso,
              })
            }
          }

          recordMetric(
            provider,
            device.platform,
            providerResult.outcome === "sent" ? "ok" : "error",
            Date.now() - startedAt,
            providerResult.outcome !== "sent"
              ? providerResult.outcome.replace(/-/g, "_")
              : undefined,
          )
          return providerResult.outcome
        }

        const providerToken = dependencies.decrypt(
          device.providerTokenEncrypted,
          required(env.ENCRYPTION_KEY, "ENCRYPTION_KEY"),
        )
        stage = "credential_fingerprint"
        const accessToken = await getSharedFcmAccessToken()
        const providerResult = await dependencies.sendFcmLiveStatus({
          providerToken,
          accessToken,
          snapshot,
          highPriority: highUrgency,
          config: { projectId: required(env.FCM_PROJECT_ID, "FCM_PROJECT_ID") },
        })

        if (providerResult.outcome === "invalid-token") {
          await dependencies.disableDevice(db, {
            userId: task.viewerUserId,
            installationId: device.installationId,
            now: nowIso,
          })
        } else if (providerResult.outcome === "invalid-payload") {
          log.warn("mobile_live_status_device_rejected", {
            viewerUserId: task.viewerUserId,
            revision: task.revision,
            deviceId: device.id,
            provider,
            durationMs: Date.now() - startedAt,
          })
        }
        recordMetric(
          provider,
          device.platform,
          providerResult.outcome === "sent" ? "ok" : "error",
          Date.now() - startedAt,
          providerResult.outcome !== "sent"
            ? providerResult.outcome.replace(/-/g, "_")
            : undefined,
        )
        return providerResult.outcome
      } catch (error) {
        const durationMs = Date.now() - startedAt
        const diagnostic = getPushProviderDiagnostic(error, provider, stage)
        recordMetric(provider, device.platform, "error", durationMs, diagnostic.stage)
        log.warn("mobile_live_status_device_failed", {
          viewerUserId: task.viewerUserId,
          revision: task.revision,
          deviceId: device.id,
          ...diagnostic,
          durationMs,
        })
        throw error
      }
    })

    const skipped = outcomes.filter((o) => o === "skipped").length
    return {
      outcome: "processed",
      phase: snapshot.phase,
      attempted: outcomes.length - skipped,
      sent: outcomes.filter((o) => o === "sent").length,
      skipped,
      invalidated: outcomes.filter((o) => o === "invalid-token").length,
    }
  })
}
