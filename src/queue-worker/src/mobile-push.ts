import { createLogger, type MobilePushQueueTaskV1 } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { decrypt } from "@alook/shared/crypto"
import { buildPushNotificationPayload } from "./notification-payload"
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

type MobilePushSkipReason =
  | "message_missing"
  | "forbidden"
  | "already_read"
  | "muted"
  | "mention_only"
  | "no_active_devices"

export type MobilePushResult =
  | { outcome: "skip"; reason: MobilePushSkipReason }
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
  listDevices: typeof queries.communityPushDevice.listActivePushDevices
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
  listDevices: queries.communityPushDevice.listActivePushDevices,
  disableDevice: queries.communityPushDevice.disablePushDevice,
  decrypt,
  buildPayload: buildPushNotificationPayload,
  getFcmAccessToken,
  sendApns: sendApnsNotification,
  sendFcm: sendFcmNotification,
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is not configured`)
  return value
}

export async function processMobilePush(
  db: Database,
  env: Env,
  task: MobilePushQueueTaskV1,
  dependencies: MobilePushDependencies = defaultDependencies,
): Promise<MobilePushResult> {
  const eligibility = await dependencies.resolveEligibility(
    db,
    [task.userId],
    task.messageId,
  )
  const state = eligibility.get(task.userId)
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

  const activeDevices = await dependencies.listDevices(db, task.userId)
  const devices = activeDevices.filter((device) => !task.installationId || device.installationId === task.installationId)
  if (devices.length === 0) return { outcome: "skip", reason: "no_active_devices" }

  if (!task.installationId) {
    for (let offset = 0; offset < devices.length; offset += 100) {
      await env.TASK_QUEUE.sendBatch(devices.slice(offset, offset + 100).map((device) => ({
        body: { ...task, installationId: device.installationId },
      })))
    }
    return { outcome: "queued", devices: devices.length }
  }

  const target = await dependencies.getTarget(db, task.messageId)
  if (!target) return { outcome: "skip", reason: "message_missing" }

  const payload = await dependencies.buildPayload(target, task.userId)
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
      log.info("mobile_push_device_complete", {
        kind: task.kind,
        messageId: task.messageId,
        userId: task.userId,
        deviceId: device.id,
        platform: device.platform,
        outcome: providerResult.outcome,
        durationMs: Date.now() - startedAt,
      })
      return providerResult.outcome
    } catch (error) {
      const diagnostic = getPushProviderDiagnostic(error, provider, stage)
      log.warn("mobile_push_device_failed", {
        messageId: task.messageId,
        deviceId: device.id,
        ...diagnostic,
        durationMs: Date.now() - startedAt,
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
