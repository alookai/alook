import {
  createLogger,
  MOBILE_PUSH_DESKTOP_DEFER_SECONDS,
  type MobilePushQueueTaskV1,
} from "@alook/shared"
import { recordWorkerAnalyticsEvent } from "@alook/shared/analytics"
import { queries, type Database } from "@alook/shared/db"
import { decrypt } from "@alook/shared/crypto"
import { QUEUE_ANALYTICS_DEFAULTS } from "./analytics"
import {
  buildPushNotificationCopy,
  buildPushNotificationPayload,
  type PushNotificationCopy,
} from "./notification-payload"
import { sendApnsNotification } from "./providers/apns"
import {
  getFcmAccessToken,
  sendFcmNotification,
} from "./providers/fcm"
import {
  getPushProviderDiagnostic,
  type PushProvider,
  type PushProviderStage,
} from "./providers/diagnostics"

const log = createLogger({ service: "queue-worker-mobile-push" })
const DESKTOP_ACTIVE_CHECK_TIMEOUT_MS = 1_500

type MobilePushSkipReason =
  | "message_missing"
  | "forbidden"
  | "already_read"
  | "muted"
  | "mention_only"
  | "no_active_devices"
  | "desktop_active"

export type MobilePushResult =
  | { outcome: "skip"; reason: MobilePushSkipReason }
  | { outcome: "deferred"; reason: "desktop_active"; delaySeconds: number }
  | { outcome: "queued"; devices: number }
  | {
      outcome: "processed"
      attempted: number
      sent: number
      invalidated: number
    }

type MobilePushDependencies = {
  resolveEligibility: typeof queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers
  getTarget: typeof queries.communityNotificationTarget.getPushNotificationTarget
  listDevicesForUsers: typeof queries.communityPushDevice.listActivePushDevicesForUsers
  disableDevice: typeof queries.communityPushDevice.disablePushDevice
  decrypt: typeof decrypt
  buildPayload: typeof buildPushNotificationPayload
  getFcmAccessToken: typeof getFcmAccessToken
  sendApns: typeof sendApnsNotification
  sendFcm: typeof sendFcmNotification
}

const defaultDependencies: MobilePushDependencies = {
  resolveEligibility:
    queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers,
  getTarget: queries.communityNotificationTarget.getPushNotificationTarget,
  listDevicesForUsers: queries.communityPushDevice.listActivePushDevicesForUsers,
  disableDevice: queries.communityPushDevice.disablePushDevice,
  decrypt,
  buildPayload: buildPushNotificationPayload,
  getFcmAccessToken,
  sendApns: sendApnsNotification,
  sendFcm: sendFcmNotification,
}

function memoizeAsync<V>(load: (key: string) => Promise<V>): (key: string) => Promise<V> {
  const cache = new Map<string, Promise<V>>()
  return (key: string) => {
    let promise = cache.get(key)
    if (!promise) { promise = load(key); cache.set(key, promise) }
    return promise
  }
}

async function fetchDesktopActiveUsers(
  env: Env | undefined,
  userIds: readonly string[],
): Promise<Set<string>> {
  const worker = env?.WS_DO_WORKER
  if (!worker || typeof worker.fetch !== "function" || userIds.length === 0) return new Set()
  const token = env.ALOOK_INTERNAL_TOKEN?.trim()
  const signal = typeof AbortSignal?.timeout === "function"
    ? AbortSignal.timeout(DESKTOP_ACTIVE_CHECK_TIMEOUT_MS)
    : undefined
  try {
    const response = await worker.fetch("http://internal/presence/desktop-active", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ ids: userIds }),
      ...(signal ? { signal } : {}),
    })
    if (!response.ok) {
      log.warn("mobile_push_desktop_active_check_failed", { reason: "non_ok", httpStatus: response.status, userCount: userIds.length })
      void response.body?.cancel?.().catch?.(() => {})
      return new Set()
    }
    const ids = ((await response.json()) as { activeUserIds?: unknown } | null)?.activeUserIds
    if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === "string")) {
      log.warn("mobile_push_desktop_active_check_failed", { reason: "malformed_response", userCount: userIds.length })
      return new Set()
    }
    return new Set(ids)
  } catch (error) {
    log.warn("mobile_push_desktop_active_check_failed", {
      reason: "fetch_error",
      errorName: error instanceof Error ? error.name : "unknown",
      userCount: userIds.length,
    })
    return new Set()
  }
}

export function createMobilePushBatchContext(
  db: Database,
  tasks: readonly MobilePushQueueTaskV1[],
  dependencies: Pick<MobilePushDependencies, "resolveEligibility" | "listDevicesForUsers" | "getTarget"> = defaultDependencies,
  env?: Env,
) {
  const userIdsByMessage = new Map<string, Set<string>>()
  for (const task of tasks) {
    let set = userIdsByMessage.get(task.messageId)
    if (!set) { set = new Set<string>(); userIdsByMessage.set(task.messageId, set) }
    set.add(task.userId)
  }
  const loadEligibility = memoizeAsync((messageId) =>
    dependencies.resolveEligibility(db, [...(userIdsByMessage.get(messageId) ?? [])], messageId),
  )
  const loadDevices = memoizeAsync(async (messageId) => {
    const eligibilityMap = await loadEligibility(messageId)
    const eligibleUserIds: string[] = []
    for (const [uid, state] of eligibilityMap) {
      if (state.isReadable && state.isUnread && queries.communityNotificationSetting.policyAllows(state.currentLevel, state.hasAttention)) {
        eligibleUserIds.push(uid)
      }
    }
    return eligibleUserIds.length === 0
      ? new Map<string, Awaited<ReturnType<typeof queries.communityPushDevice.listActivePushDevices>>>()
      : dependencies.listDevicesForUsers(db, eligibleUserIds)
  })
  const loadDesktopActive = memoizeAsync(async (messageId) => {
    const devicesByUser = await loadDevices(messageId)
    const userIdsWithDevices = [...devicesByUser.entries()]
      .filter(([, userDevices]) => userDevices.length > 0)
      .map(([uid]) => uid)
    return fetchDesktopActiveUsers(env, userIdsWithDevices)
  })
  const loadTarget = memoizeAsync((messageId) => dependencies.getTarget(db, messageId))
  const loadCopy = memoizeAsync(async (messageId): Promise<PushNotificationCopy | null> => {
    const target = await loadTarget(messageId)
    return target ? buildPushNotificationCopy(target) : null
  })

  return {
    getEligibility: async (messageId: string, userId: string) => (await loadEligibility(messageId)).get(userId),
    getActiveDevices: async (messageId: string, userId: string) => (await loadDevices(messageId)).get(userId) ?? [],
    isDesktopActive: async (messageId: string, userId: string) => (await loadDesktopActive(messageId)).has(userId),
    getTarget: (messageId: string) => loadTarget(messageId),
    getNotificationCopy: (messageId: string) => loadCopy(messageId),
  }
}

export type MobilePushBatchContext = ReturnType<typeof createMobilePushBatchContext>

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is not configured`)
  return value
}

export async function processMobilePush(
  db: Database,
  env: Env,
  task: MobilePushQueueTaskV1,
  dependencies: MobilePushDependencies = defaultDependencies,
  batchContext?: MobilePushBatchContext,
): Promise<MobilePushResult> {
  const ctx = batchContext ?? createMobilePushBatchContext(db, [task], dependencies, env)
  const state = await ctx.getEligibility(task.messageId, task.userId)
  if (!state) return { outcome: "skip", reason: "message_missing" }
  if (!state.isReadable) return { outcome: "skip", reason: "forbidden" }
  if (!state.isUnread) return { outcome: "skip", reason: "already_read" }
  if (!queries.communityNotificationSetting.policyAllows(
    state.currentLevel,
    state.hasAttention,
  )) {
    return {
      outcome: "skip",
      reason: state.currentLevel === "nothing" ? "muted" : "mention_only",
    }
  }

  const activeDevices = await ctx.getActiveDevices(task.messageId, task.userId)
  const devices = activeDevices.filter((device) => !task.installationId || device.installationId === task.installationId)
  if (devices.length === 0) return { outcome: "skip", reason: "no_active_devices" }

  if (await ctx.isDesktopActive(task.messageId, task.userId)) {
    if (task.deferredAfterDesktopActive) {
      return { outcome: "skip", reason: "desktop_active" }
    }
    if (env.TASK_QUEUE && typeof env.TASK_QUEUE.sendBatch === "function") {
      await env.TASK_QUEUE.sendBatch([{
        body: { ...task, deferredAfterDesktopActive: true },
        delaySeconds: MOBILE_PUSH_DESKTOP_DEFER_SECONDS,
      }])
      return {
        outcome: "deferred",
        reason: "desktop_active",
        delaySeconds: MOBILE_PUSH_DESKTOP_DEFER_SECONDS,
      }
    }
  }

  if (!task.installationId && devices.length > 1) {
    for (let offset = 0; offset < devices.length; offset += 100) {
      await env.TASK_QUEUE.sendBatch(devices.slice(offset, offset + 100).map((device) => ({
        body: { ...task, installationId: device.installationId },
      })))
    }
    return { outcome: "queued", devices: devices.length }
  }

  const target = await ctx.getTarget(task.messageId)
  if (!target) return { outcome: "skip", reason: "message_missing" }

  const payload = dependencies.buildPayload === defaultDependencies.buildPayload
    ? await buildPushNotificationPayload(target, task.userId, (await ctx.getNotificationCopy(task.messageId)) ?? undefined)
    : await dependencies.buildPayload(target, task.userId)
  const results = await Promise.all(devices.map(async (device) => {
    const startedAt = Date.now()
    const provider: PushProvider = device.platform === "ios" ? "apns" : "fcm"
    let stage: PushProviderStage = "decrypt"
    try {
      const providerToken = dependencies.decrypt(
        device.providerTokenEncrypted,
        required(env.ENCRYPTION_KEY, "ENCRYPTION_KEY"),
      )
      stage = "credential_fingerprint"
      const providerResult = device.platform === "ios"
        ? await dependencies.sendApns({
            providerToken,
            providerEnvironment: device.providerEnvironment,
            payload,
            config: {
              teamId: required(env.APNS_TEAM_ID, "APNS_TEAM_ID"),
              keyId: required(env.APNS_KEY_ID, "APNS_KEY_ID"),
              privateKey: required(env.APNS_PRIVATE_KEY, "APNS_PRIVATE_KEY"),
              topic: required(env.APNS_TOPIC, "APNS_TOPIC"),
            },
          })
        : await (async () => {
            const projectId = required(env.FCM_PROJECT_ID, "FCM_PROJECT_ID")
            const accessToken = await dependencies.getFcmAccessToken({
              clientEmail: required(env.FCM_CLIENT_EMAIL, "FCM_CLIENT_EMAIL"),
              privateKey: required(env.FCM_PRIVATE_KEY, "FCM_PRIVATE_KEY"),
            })
            return dependencies.sendFcm({
              providerToken,
              accessToken,
              payload,
              config: { projectId },
            })
          })()

      if (providerResult.outcome === "invalid-token") {
        await dependencies.disableDevice(db, {
          userId: task.userId,
          installationId: device.installationId,
          now: new Date().toISOString(),
        })
      } else if (providerResult.outcome === "invalid-payload") {
        log.warn("mobile_push_device_rejected", {
          messageId: task.messageId,
          deviceId: device.id,
          provider,
          stage: "provider_send",
          httpStatus: 400,
          durationMs: Date.now() - startedAt,
        })
      }
      const durationMs = Date.now() - startedAt
      recordWorkerAnalyticsEvent(
        env.ANALYTICS,
        {
          kind: "operation",
          name: "push.deliver",
          actorId: task.userId,
          surface: provider,
          target: device.platform,
          outcome: providerResult.outcome === "sent" ? "ok" : "error",
          ...(providerResult.outcome !== "sent"
            ? { errorCode: providerResult.outcome.replace(/-/g, "_") }
            : {}),
          durationMs,
        },
        QUEUE_ANALYTICS_DEFAULTS,
      )
      log.info("mobile_push_device_complete", {
        kind: task.kind,
        messageId: task.messageId,
        userId: task.userId,
        deviceId: device.id,
        platform: device.platform,
        outcome: providerResult.outcome,
        durationMs,
      })
      return providerResult.outcome
    } catch (error) {
      const durationMs = Date.now() - startedAt
      const diagnostic = getPushProviderDiagnostic(error, provider, stage)
      recordWorkerAnalyticsEvent(
        env.ANALYTICS,
        {
          kind: "operation",
          name: "push.deliver",
          actorId: task.userId,
          surface: provider,
          target: device.platform,
          outcome: "error",
          errorCode: diagnostic.stage,
          durationMs,
        },
        QUEUE_ANALYTICS_DEFAULTS,
      )
      log.warn("mobile_push_device_failed", {
        messageId: task.messageId,
        deviceId: device.id,
        ...diagnostic,
        durationMs,
      })
      throw error
    }
  }))

  return {
    outcome: "processed",
    attempted: devices.length,
    sent: results.filter((outcome) => outcome === "sent").length,
    invalidated: results.filter((outcome) => outcome === "invalid-token").length,
  }
}
