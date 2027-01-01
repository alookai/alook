import {
  createLogger,
  mapWithConcurrency,
  MOBILE_PUSH_DESKTOP_DEFER_SECONDS,
  type MobilePushQueueTaskV1,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { decrypt } from "@alook/shared/crypto"
import { isOwnerSecurityInventoryProtected } from "@alook/shared/owner-auth"
import {
  createPushMetricRecorder,
  getApnsConfig,
  getFcmProjectConfig,
  getFcmTokenConfig,
  getWsDoInternal,
  postWsDoInternal,
  requiredEnv,
} from "./mobile-push-shared"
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
const MOBILE_PUSH_FANOUT_CONCURRENCY = 6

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
  resolveEligibility: (...args) =>
    queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(...args),
  getTarget: (...args) => queries.communityNotificationTarget.getPushNotificationTarget(...args),
  listDevicesForUsers: (...args) => queries.communityPushDevice.listActivePushDevicesForUsers(...args),
  disableDevice: (...args) => queries.communityPushDevice.disablePushDevice(...args),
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

async function fetchOwnerProtectionEnabled(
  env: Env | undefined,
  userId: string,
): Promise<boolean> {
  const worker = env?.WS_DO_WORKER
  if (!worker || typeof worker.fetch !== "function") return false
  try {
    const response = await getWsDoInternal(
      worker,
      env.ALOOK_INTERNAL_TOKEN,
      `/user/${encodeURIComponent(userId)}/owner-security/inventory`,
      DESKTOP_ACTIVE_CHECK_TIMEOUT_MS,
    )
    if (!response.ok) {
      log.warn("mobile_push_owner_protection_check_failed", { reason: "non_ok", httpStatus: response.status })
      void response.body?.cancel?.().catch?.(() => {})
      return true
    }
    const body: unknown = await response.json()
    return isOwnerSecurityInventoryProtected(body)
  } catch (error) {
    log.warn("mobile_push_owner_protection_check_failed", {
      reason: "fetch_error",
      errorName: error instanceof Error ? error.name : "unknown",
    })
    return true
  }
}

async function fetchDesktopActiveUsers(
  env: Env | undefined,
  userIds: readonly string[],
): Promise<Set<string>> {
  const worker = env?.WS_DO_WORKER
  if (!worker || typeof worker.fetch !== "function" || userIds.length === 0) return new Set()
  try {
    const response = await postWsDoInternal(
      worker,
      env.ALOOK_INTERNAL_TOKEN,
      "/presence/desktop-active",
      { ids: userIds },
      DESKTOP_ACTIVE_CHECK_TIMEOUT_MS,
    )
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

function memoizeOnce<V>(load: () => Promise<V>): () => Promise<V> {
  let promise: Promise<V> | null = null
  return () => {
    if (!promise) promise = load()
    return promise
  }
}

const MAX_DESKTOP_ACTIVE_IDS = 200

function isEligiblePushState(state: {
  isReadable: boolean
  isUnread: boolean
  currentLevel: Parameters<typeof queries.communityNotificationSetting.policyAllows>[0]
  hasAttention: boolean
} | undefined): boolean {
  return Boolean(
    state
    && state.isReadable
    && state.isUnread
    && queries.communityNotificationSetting.policyAllows(state.currentLevel, state.hasAttention),
  )
}

function filterMatchingDevices<T extends { installationId: string }>(
  devices: readonly T[],
  installationId: string | undefined,
): T[] {
  return installationId ? devices.filter((device) => device.installationId === installationId) : [...devices]
}

function collectEligibleUserIds(
  eligibilityMaps: Iterable<Map<string, Parameters<typeof isEligiblePushState>[0]>>,
): string[] {
  const eligible = new Set<string>()
  for (const map of eligibilityMaps) {
    for (const [uid, state] of map) {
      if (isEligiblePushState(state)) eligible.add(uid)
    }
  }
  return [...eligible]
}

function warnBatchFallback(stage: "eligibility" | "devices" | "targets", error: unknown): null {
  log.warn("mobile_push_batch_fallback", {
    stage,
    errorName: error instanceof Error ? error.name : "unknown",
  })
  return null
}

function userIdsWithActiveDevices(
  devicesByUser: Map<string, ReadonlyArray<unknown>>,
): string[] {
  const ids: string[] = []
  for (const [uid, userDevices] of devicesByUser) {
    if (userDevices.length > 0) ids.push(uid)
  }
  return ids
}

async function fetchDesktopActiveUsersChunked(
  env: Env | undefined,
  userIds: readonly string[],
): Promise<Set<string>> {
  if (userIds.length <= MAX_DESKTOP_ACTIVE_IDS) return fetchDesktopActiveUsers(env, userIds)
  const active = new Set<string>()
  for (let offset = 0; offset < userIds.length; offset += MAX_DESKTOP_ACTIVE_IDS) {
    for (const uid of await fetchDesktopActiveUsers(env, userIds.slice(offset, offset + MAX_DESKTOP_ACTIVE_IDS))) {
      active.add(uid)
    }
  }
  return active
}

const MOBILE_PUSH_QUEUE_SEND_BATCH_LIMIT = 100

interface QueuedMobilePushDispatch {
  body: MobilePushQueueTaskV1
  delaySeconds?: number
}

function flushQueuedMobilePushChunks(
  env: Env,
  items: readonly QueuedMobilePushDispatch[],
): Promise<void>[] {
  const promises: Promise<void>[] = []
  for (let offset = 0; offset < items.length; offset += MOBILE_PUSH_QUEUE_SEND_BATCH_LIMIT) {
    const chunk = items.slice(offset, offset + MOBILE_PUSH_QUEUE_SEND_BATCH_LIMIT)
    const p = Promise.resolve().then(() => env.TASK_QUEUE.sendBatch(chunk)).then(() => undefined)
    p.catch(() => {})
    promises.push(p)
  }
  return promises
}

export function createMobilePushBatchContext(
  db: Database,
  tasks: readonly MobilePushQueueTaskV1[],
  dependencies: Pick<MobilePushDependencies, "resolveEligibility" | "listDevicesForUsers" | "getTarget"> = defaultDependencies,
  env?: Env,
) {
  const byMessage = new Map<string, { userIds: Set<string>; tasks: MobilePushQueueTaskV1[] }>()
  for (const task of tasks) {
    let group = byMessage.get(task.messageId)
    if (!group) {
      group = { userIds: new Set<string>(), tasks: [] }
      byMessage.set(task.messageId, group)
    }
    group.userIds.add(task.userId)
    group.tasks.push(task)
  }

  const canBatchAcrossMessages =
    byMessage.size > 1
    && dependencies.resolveEligibility === defaultDependencies.resolveEligibility
    && dependencies.getTarget === defaultDependencies.getTarget

  const loadAllEligibility = memoizeOnce(() =>
    queries.communityNotificationEligibility
      .resolveNotificationEligibilityBatch(
        db,
        [...byMessage.entries()].map(([messageId, group]) => ({
          messageId,
          userIds: [...group.userIds],
        })),
      )
      .catch((error) => warnBatchFallback("eligibility", error)),
  )
  const loadEligibility = memoizeAsync(async (messageId) => {
    if (canBatchAcrossMessages) {
      const batched = await loadAllEligibility()
      if (batched) return batched.get(messageId) ?? new Map()
    }
    return dependencies.resolveEligibility(db, [...(byMessage.get(messageId)?.userIds ?? [])], messageId)
  })

  const emptyDevicesMap = () =>
    new Map<string, Awaited<ReturnType<typeof queries.communityPushDevice.listActivePushDevices>>>()

  const loadAllDevices = memoizeOnce(async () => {
    const batchedEligibility = await loadAllEligibility()
    if (!batchedEligibility) return null
    const eligibleUserIds = collectEligibleUserIds(batchedEligibility.values())
    if (eligibleUserIds.length === 0) return emptyDevicesMap()
    return dependencies.listDevicesForUsers(db, eligibleUserIds)
      .catch((error) => warnBatchFallback("devices", error))
  })
  const loadDevices = memoizeAsync(async (messageId) => {
    if (canBatchAcrossMessages) {
      const batched = await loadAllDevices()
      if (batched) return batched
    }
    const eligibleUserIds = collectEligibleUserIds([await loadEligibility(messageId)])
    return eligibleUserIds.length === 0 ? emptyDevicesMap() : dependencies.listDevicesForUsers(db, eligibleUserIds)
  })

  const loadAllDesktopActive = memoizeOnce(async () => {
    const batchedDevices = await loadAllDevices()
    return batchedDevices ? fetchDesktopActiveUsersChunked(env, userIdsWithActiveDevices(batchedDevices)) : null
  })
  const loadDesktopActive = memoizeAsync(async (messageId) => {
    if (canBatchAcrossMessages) {
      const batched = await loadAllDesktopActive()
      if (batched) return batched
    }
    return fetchDesktopActiveUsersChunked(env, userIdsWithActiveDevices(await loadDevices(messageId)))
  })

  const loadAllTargets = memoizeOnce(async () => {
    const [batchedEligibility, batchedDevices, batchedDesktopActive] = await Promise.all([
      loadAllEligibility(),
      loadAllDevices(),
      loadAllDesktopActive(),
    ])
    if (!batchedEligibility || !batchedDevices || !batchedDesktopActive) return null
    const neededMessageIds: string[] = []
    for (const [messageId, group] of byMessage) {
      const eligibilityMap = batchedEligibility.get(messageId)
      if (!eligibilityMap) continue
      const needsTarget = group.tasks.some((task) => {
        if (!isEligiblePushState(eligibilityMap.get(task.userId)) || batchedDesktopActive.has(task.userId)) return false
        const matching = filterMatchingDevices(batchedDevices.get(task.userId) ?? [], task.installationId)
        return matching.length > 0 && (Boolean(task.installationId) || matching.length === 1)
      })
      if (needsTarget) neededMessageIds.push(messageId)
    }
    return queries.communityNotificationTarget.getPushNotificationTargetsByIds(db, neededMessageIds)
      .catch((error) => warnBatchFallback("targets", error))
  })
  const loadTarget = memoizeAsync(async (messageId) => {
    if (canBatchAcrossMessages) {
      const batched = await loadAllTargets()
      if (batched?.has(messageId)) return batched.get(messageId) ?? null
    }
    return dependencies.getTarget(db, messageId)
  })
  const loadCopy = memoizeAsync(async (messageId): Promise<PushNotificationCopy | null> => {
    const target = await loadTarget(messageId)
    return target ? buildPushNotificationCopy(target) : null
  })

  const canCoalesceQueueRequeues =
    tasks.length > 1 && Boolean(env?.TASK_QUEUE && typeof env.TASK_QUEUE.sendBatch === "function")

  const flushCoalescedRequeues = memoizeOnce(async (): Promise<Map<MobilePushQueueTaskV1, Promise<void>> | null> => {
    if (!canCoalesceQueueRequeues || !env?.TASK_QUEUE) return null
    type ResolvedGroup = {
      activeTasks: Array<{
        task: MobilePushQueueTaskV1
        devices: Awaited<ReturnType<typeof queries.communityPushDevice.listActivePushDevices>>
      }>
      desktopActive: Set<string>
    }
    let groupResults: Array<ResolvedGroup | null>
    if (canBatchAcrossMessages) {
      const [batchedEligibility, batchedDevices, batchedDesktopActive] = await Promise.all([
        loadAllEligibility(),
        loadAllDevices(),
        loadAllDesktopActive(),
      ])
      if (!batchedEligibility || !batchedDevices || !batchedDesktopActive) return null
      const activeTasks: ResolvedGroup["activeTasks"] = []
      for (const [messageId, group] of byMessage) {
        const eligibilityMap = batchedEligibility.get(messageId)
        if (!eligibilityMap) continue
        for (const task of group.tasks) {
          if (!isEligiblePushState(eligibilityMap.get(task.userId))) continue
          const devices = filterMatchingDevices(batchedDevices.get(task.userId) ?? [], task.installationId)
          if (devices.length > 0) activeTasks.push({ task, devices })
        }
      }
      groupResults = [{ activeTasks, desktopActive: batchedDesktopActive }]
    } else {
      groupResults = await Promise.all(
        [...byMessage.entries()].map(async ([messageId, group]) => {
          try {
            const eligibilityMap = await loadEligibility(messageId)
            const eligibleTasks = group.tasks.filter((task) => isEligiblePushState(eligibilityMap.get(task.userId)))
            if (eligibleTasks.length === 0) return null
            const devicesMap = await loadDevices(messageId)
            const activeTasks = eligibleTasks.flatMap((task) => {
              const devices = filterMatchingDevices(devicesMap.get(task.userId) ?? [], task.installationId)
              return devices.length > 0 ? [{ task, devices }] : []
            })
            if (activeTasks.length === 0) return null
            const desktopActive = await loadDesktopActive(messageId)
            return { activeTasks, desktopActive }
          } catch {
            return null
          }
        }),
      )
    }

    const queuedMessages: QueuedMobilePushDispatch[] = []
    const taskChunkIndices = new Map<MobilePushQueueTaskV1, number[]>()
    const appendTaskChunkIndex = (task: MobilePushQueueTaskV1, chunkIndex: number): void => {
      let indices = taskChunkIndices.get(task)
      if (!indices) {
        indices = [chunkIndex]
        taskChunkIndices.set(task, indices)
      } else if (indices[indices.length - 1] !== chunkIndex) {
        indices.push(chunkIndex)
      }
    }
    for (const resolved of groupResults) {
      if (!resolved) continue
      const { activeTasks, desktopActive } = resolved
      for (const { task, devices } of activeTasks) {
        if (desktopActive.has(task.userId)) {
          if (task.deferredAfterDesktopActive) continue
          const chunkIndex = Math.floor(queuedMessages.length / MOBILE_PUSH_QUEUE_SEND_BATCH_LIMIT)
          queuedMessages.push({
            body: { ...task, deferredAfterDesktopActive: true },
            delaySeconds: MOBILE_PUSH_DESKTOP_DEFER_SECONDS,
          })
          appendTaskChunkIndex(task, chunkIndex)
        } else if (!task.installationId && devices.length > 1) {
          for (const device of devices) {
            const chunkIndex = Math.floor(queuedMessages.length / MOBILE_PUSH_QUEUE_SEND_BATCH_LIMIT)
            queuedMessages.push({
              body: { ...task, installationId: device.installationId },
            })
            appendTaskChunkIndex(task, chunkIndex)
          }
        }
      }
    }

    if (queuedMessages.length === 0) return new Map()
    const chunkPromises = flushQueuedMobilePushChunks(env, queuedMessages)
    const outcomeByTask = new Map<MobilePushQueueTaskV1, Promise<void>>()
    for (const [task, indices] of taskChunkIndices) {
      const taskPromise = indices.length === 1
        ? chunkPromises[indices[0]!]!
        : Promise.all(indices.map((index) => chunkPromises[index]!)).then(() => undefined)
      taskPromise.catch(() => {})
      outcomeByTask.set(task, taskPromise)
    }
    return outcomeByTask
  })

  const loadOwnerProtectionEnabled = memoizeAsync((userId: string) => fetchOwnerProtectionEnabled(env, userId))

  return {
    getEligibility: async (messageId: string, userId: string) => (await loadEligibility(messageId)).get(userId),
    getActiveDevices: async (messageId: string, userId: string) => (await loadDevices(messageId)).get(userId) ?? [],
    isDesktopActive: async (messageId: string, userId: string) => (await loadDesktopActive(messageId)).has(userId),
    isOwnerProtectionEnabled: (userId: string) => loadOwnerProtectionEnabled(userId),
    getTarget: (messageId: string) => loadTarget(messageId),
    getNotificationCopy: (messageId: string) => loadCopy(messageId),
    enqueueRequeue: async (
      task: MobilePushQueueTaskV1,
      fallbackMessages: readonly QueuedMobilePushDispatch[],
      targetEnv: Env,
    ): Promise<void> => {
      if (canCoalesceQueueRequeues) {
        const coalesced = await flushCoalescedRequeues()
        const taskPromise = coalesced?.get(task)
        if (taskPromise) {
          await taskPromise
          return
        }
      }
      for (let offset = 0; offset < fallbackMessages.length; offset += MOBILE_PUSH_QUEUE_SEND_BATCH_LIMIT) {
        await targetEnv.TASK_QUEUE.sendBatch(
          fallbackMessages.slice(offset, offset + MOBILE_PUSH_QUEUE_SEND_BATCH_LIMIT),
        )
      }
    },
  }
}

export type MobilePushBatchContext = ReturnType<typeof createMobilePushBatchContext>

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
  const devices = filterMatchingDevices(activeDevices, task.installationId)
  if (devices.length === 0) return { outcome: "skip", reason: "no_active_devices" }

  if (await ctx.isDesktopActive(task.messageId, task.userId)) {
    if (task.deferredAfterDesktopActive) {
      return { outcome: "skip", reason: "desktop_active" }
    }
    if (env.TASK_QUEUE && typeof env.TASK_QUEUE.sendBatch === "function") {
      await ctx.enqueueRequeue(
        task,
        [{
          body: { ...task, deferredAfterDesktopActive: true },
          delaySeconds: MOBILE_PUSH_DESKTOP_DEFER_SECONDS,
        }],
        env,
      )
      return {
        outcome: "deferred",
        reason: "desktop_active",
        delaySeconds: MOBILE_PUSH_DESKTOP_DEFER_SECONDS,
      }
    }
  }

  if (!task.installationId && devices.length > 1) {
    await ctx.enqueueRequeue(
      task,
      devices.map((device) => ({
        body: { ...task, installationId: device.installationId },
      })),
      env,
    )
    return { outcome: "queued", devices: devices.length }
  }

  const target = await ctx.getTarget(task.messageId)
  if (!target) return { outcome: "skip", reason: "message_missing" }

  const androidDirectReplyDevices = devices.filter(
    (device) =>
      device.platform === "android"
      && queries.communityPushDevice.hasPushDeviceCapability(
        device.capabilities,
        queries.communityPushDevice.PUSH_CAPABILITY_DIRECT_REPLY_ANDROID,
      ),
  )
  const allSupportSignedDirectReply =
    Boolean(target.directReplySignTarget)
    && androidDirectReplyDevices.length > 0
    && androidDirectReplyDevices.every((device) =>
      queries.communityPushDevice.hasPushDeviceCapability(
        device.capabilities,
        queries.communityPushDevice.PUSH_CAPABILITY_DIRECT_REPLY_SIGNED_ANDROID,
      ),
    )
  const ownerProtectedBotDirectReply =
    Boolean(target.canDirectReply)
    && target.directReplyProtectedOwnerId === task.userId
    && androidDirectReplyDevices.length > 0
    && (await ctx.isOwnerProtectionEnabled(task.userId))
  const disableDirectReply = ownerProtectedBotDirectReply && !allSupportSignedDirectReply
  const requiresOwnerSig = ownerProtectedBotDirectReply && allSupportSignedDirectReply

  const payload = dependencies.buildPayload === defaultDependencies.buildPayload
    ? await buildPushNotificationPayload(
        target,
        task.userId,
        (await ctx.getNotificationCopy(task.messageId)) ?? undefined,
        {
          mediaSigningSecret: env.MEDIA_SIGNING_SECRET,
          publicUrl: env.ALOOK_PUBLIC_URL,
          ...(disableDirectReply ? { disableDirectReply: true } : {}),
          ...(requiresOwnerSig ? { requiresOwnerSig: true } : {}),
        },
      )
    : await dependencies.buildPayload(target, task.userId)
  const metrics = createPushMetricRecorder(env.ANALYTICS, "push.deliver", task.userId,
    { createdAt: target.createdAt, deferred: task.deferredAfterDesktopActive })
  const results = await mapWithConcurrency(devices, MOBILE_PUSH_FANOUT_CONCURRENCY, async (device) => {
    const startedAt = Date.now()
    const provider: PushProvider = device.platform === "ios" ? "apns" : "fcm"
    let stage: PushProviderStage = "decrypt"
    try {
      const providerToken = dependencies.decrypt(
        device.providerTokenEncrypted,
        requiredEnv(env.ENCRYPTION_KEY, "ENCRYPTION_KEY"),
      )
      stage = "credential_fingerprint"
      const richIos = queries.communityPushDevice.hasPushDeviceCapability(
        device.capabilities,
        queries.communityPushDevice.PUSH_CAPABILITY_RICH_IOS,
      )
      const directReplyAndroid = queries.communityPushDevice.hasPushDeviceCapability(
        device.capabilities,
        queries.communityPushDevice.PUSH_CAPABILITY_DIRECT_REPLY_ANDROID,
      )
      const providerResult = device.platform === "ios"
        ? await dependencies.sendApns({
            providerToken,
            providerEnvironment: device.providerEnvironment,
            payload,
            ...(richIos ? { rich: true } : {}),
            config: getApnsConfig(env),
          })
        : await (async () => {
            const config = getFcmProjectConfig(env)
            const accessToken = await dependencies.getFcmAccessToken(getFcmTokenConfig(env))
            return dependencies.sendFcm({
              providerToken,
              accessToken,
              payload,
              ...(directReplyAndroid ? { directReply: true } : {}),
              config,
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
      metrics.recordOutcome(provider, device.platform, providerResult.outcome, durationMs)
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
      metrics.recordError(provider, device.platform, durationMs, diagnostic.stage)
      log.warn("mobile_push_device_failed", {
        messageId: task.messageId,
        deviceId: device.id,
        ...diagnostic,
        durationMs,
      })
      throw error
    }
  })

  return {
    outcome: "processed",
    attempted: devices.length,
    sent: results.filter((outcome) => outcome === "sent").length,
    invalidated: results.filter((outcome) => outcome === "invalid-token").length,
  }
}
