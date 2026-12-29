import { createLogger, type MobilePushDismissQueueTaskV1 } from "@alook/shared"
import { recordWorkerAnalyticsEvent } from "@alook/shared/analytics"
import { decrypt } from "@alook/shared/crypto"
import { queries, type Database } from "@alook/shared/db"
import { QUEUE_ANALYTICS_DEFAULTS } from "./analytics"
import { deriveDismissCollapseId, type PushDismissPayload } from "./notification-payload"
import { sendApnsDismissNotification } from "./providers/apns"
import { getPushProviderDiagnostic, type PushProvider, type PushProviderStage } from "./providers/diagnostics"
import { getFcmAccessToken, sendFcmDismissNotification } from "./providers/fcm"

const log = createLogger({ service: "queue-worker-mobile-push-dismiss" })

type MobilePushDismissResult =
  | { outcome: "skip"; reason: "no_active_devices" }
  | { outcome: "processed"; attempted: number; sent: number; invalidated: number }

type MobilePushDismissDependencies = {
  listDevicesForUsers: typeof queries.communityPushDevice.listActivePushDevicesForUsers
  disableDevice: typeof queries.communityPushDevice.disablePushDevice
  decrypt: typeof decrypt
  deriveCollapseId: typeof deriveDismissCollapseId
  getFcmAccessToken: typeof getFcmAccessToken
  sendApnsDismiss: typeof sendApnsDismissNotification
  sendFcmDismiss: typeof sendFcmDismissNotification
}

const defaultDependencies: MobilePushDismissDependencies = {
  listDevicesForUsers: (...args) => queries.communityPushDevice.listActivePushDevicesForUsers(...args),
  disableDevice: (...args) => queries.communityPushDevice.disablePushDevice(...args),
  decrypt,
  deriveCollapseId: deriveDismissCollapseId,
  getFcmAccessToken,
  sendApnsDismiss: sendApnsDismissNotification,
  sendFcmDismiss: sendFcmDismissNotification,
}

export function mobilePushDismissGroupKey(
  task: Pick<MobilePushDismissQueueTaskV1, "viewerUserId" | "targetId" | "scope">,
): string {
  return `${task.viewerUserId}\0${task.targetId ?? ""}\0${task.scope ?? ""}`
}

export function coalesceMobilePushDismissTasks(
  tasks: readonly MobilePushDismissQueueTaskV1[],
): Map<string, MobilePushDismissQueueTaskV1> {
  const merged = new Map<string, MobilePushDismissQueueTaskV1>()
  for (const task of tasks) {
    const key = mobilePushDismissGroupKey(task)
    const prev = merged.get(key)
    if (!prev) {
      merged.set(key, { ...task })
      continue
    }
    const readThroughSeq = prev.readThroughSeq !== undefined && task.readThroughSeq !== undefined
      ? Math.max(prev.readThroughSeq, task.readThroughSeq)
      : (prev.readThroughSeq ?? task.readThroughSeq)
    const excludeInstallationId =
      prev.excludeInstallationId !== undefined && prev.excludeInstallationId === task.excludeInstallationId
        ? prev.excludeInstallationId
        : undefined
    merged.set(key, {
      version: 1,
      kind: "mobile-push-dismiss",
      viewerUserId: prev.viewerUserId,
      ...(prev.targetId ? { targetId: prev.targetId } : {}),
      ...(prev.scope ? { scope: prev.scope } : {}),
      ...(readThroughSeq !== undefined ? { readThroughSeq } : {}),
      issuedAtMs: Math.max(prev.issuedAtMs, task.issuedAtMs),
      ...(excludeInstallationId ? { excludeInstallationId } : {}),
    })
  }
  return merged
}

export function createMobilePushDismissBatchContext(
  db: Database,
  tasks: readonly MobilePushDismissQueueTaskV1[],
  dependencies: Pick<MobilePushDismissDependencies, "listDevicesForUsers"> = defaultDependencies,
) {
  const coalescedByKey = coalesceMobilePushDismissTasks(tasks)
  const viewerIds = [...new Set([...coalescedByKey.values()].map((t) => t.viewerUserId))]
  let devicesPromise: ReturnType<typeof dependencies.listDevicesForUsers> | null = null
  const inFlightByKey = new Map<string, Promise<MobilePushDismissResult>>()
  const loadDevices = () => {
    if (!devicesPromise) {
      devicesPromise = viewerIds.length === 0
        ? Promise.resolve(new Map())
        : dependencies.listDevicesForUsers(db, viewerIds)
    }
    return devicesPromise
  }
  return {
    resolveTask: (task: MobilePushDismissQueueTaskV1) => coalescedByKey.get(mobilePushDismissGroupKey(task)) ?? task,
    getActiveDevices: async (viewerUserId: string) => (await loadDevices()).get(viewerUserId) ?? [],
    runOnce: (key: string, execute: () => Promise<MobilePushDismissResult>): Promise<MobilePushDismissResult> => {
      let pending = inFlightByKey.get(key)
      if (!pending) {
        pending = execute()
        inFlightByKey.set(key, pending)
      }
      return pending
    },
  }
}

export type MobilePushDismissBatchContext = ReturnType<typeof createMobilePushDismissBatchContext>

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is not configured`)
  return value
}

export async function processMobilePushDismiss(
  db: Database,
  env: Env,
  rawTask: MobilePushDismissQueueTaskV1,
  dependencies: MobilePushDismissDependencies = defaultDependencies,
  batchContext?: MobilePushDismissBatchContext,
): Promise<MobilePushDismissResult> {
  const ctx = batchContext ?? createMobilePushDismissBatchContext(db, [rawTask], dependencies)
  const task = ctx.resolveTask(rawTask)

  return ctx.runOnce(mobilePushDismissGroupKey(task), async () => {
    const activeDevices = await ctx.getActiveDevices(task.viewerUserId)
    const devices = task.excludeInstallationId
      ? activeDevices.filter((device) => device.installationId !== task.excludeInstallationId)
      : activeDevices
    if (devices.length === 0) return { outcome: "skip", reason: "no_active_devices" }

    const payload: PushDismissPayload = {
      viewerUserId: task.viewerUserId,
      ...(task.targetId ? { targetId: task.targetId } : {}),
      ...(task.scope ? { scope: task.scope } : {}),
      ...(task.readThroughSeq !== undefined ? { readThroughSeq: task.readThroughSeq } : {}),
      issuedAtMs: task.issuedAtMs,
    }
    const collapseId = await dependencies.deriveCollapseId(payload)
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
          name: "push.dismiss",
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
          ? await dependencies.sendApnsDismiss({
              providerToken,
              providerEnvironment: device.providerEnvironment,
              collapseId,
              payload,
              config: {
                teamId: required(env.APNS_TEAM_ID, "APNS_TEAM_ID"),
                keyId: required(env.APNS_KEY_ID, "APNS_KEY_ID"),
                privateKey: required(env.APNS_PRIVATE_KEY, "APNS_PRIVATE_KEY"),
                topic: required(env.APNS_TOPIC, "APNS_TOPIC"),
              },
            })
          : await dependencies.sendFcmDismiss({
              providerToken,
              accessToken: await dependencies.getFcmAccessToken({
                clientEmail: required(env.FCM_CLIENT_EMAIL, "FCM_CLIENT_EMAIL"),
                privateKey: required(env.FCM_PRIVATE_KEY, "FCM_PRIVATE_KEY"),
              }),
              collapseId,
              payload,
              config: { projectId: required(env.FCM_PROJECT_ID, "FCM_PROJECT_ID") },
            })

        if (providerResult.outcome === "invalid-token") {
          await dependencies.disableDevice(db, {
            userId: task.viewerUserId,
            installationId: device.installationId,
            now: new Date().toISOString(),
          })
        } else if (providerResult.outcome === "invalid-payload") {
          log.warn("mobile_push_dismiss_device_rejected", {
            viewerUserId: task.viewerUserId,
            targetId: task.targetId ?? null,
            scope: task.scope ?? null,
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
          providerResult.outcome !== "sent" ? providerResult.outcome.replace(/-/g, "_") : undefined,
        )
        return providerResult.outcome
      } catch (error) {
        const durationMs = Date.now() - startedAt
        const diagnostic = getPushProviderDiagnostic(error, provider, stage)
        recordMetric(provider, device.platform, "error", durationMs, diagnostic.stage)
        log.warn("mobile_push_dismiss_device_failed", {
          viewerUserId: task.viewerUserId,
          targetId: task.targetId ?? null,
          scope: task.scope ?? null,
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
  })
}
