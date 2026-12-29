import { describe, expect, it, vi } from "vitest"
import type { MobilePushDismissQueueTaskV1 } from "@alook/shared"
import {
  coalesceMobilePushDismissTasks,
  createMobilePushDismissBatchContext,
  mobilePushDismissGroupKey,
  processMobilePushDismiss,
} from "./mobile-push-dismiss"
import { PushProviderError } from "./providers/diagnostics"

const baseEnv = {
  ENCRYPTION_KEY: "test-encryption-key",
  APNS_TEAM_ID: "team-1",
  APNS_KEY_ID: "key-1",
  APNS_PRIVATE_KEY: "apns-pem",
  APNS_TOPIC: "ai.alook.app",
  FCM_PROJECT_ID: "proj-1",
  FCM_CLIENT_EMAIL: "fcm@example.test",
  FCM_PRIVATE_KEY: "fcm-pem",
} as unknown as Env

const iosDevice = {
  id: "dev-ios",
  installationId: "inst-ios",
  platform: "ios" as const,
  providerEnvironment: "production" as const,
  providerTokenEncrypted: "enc-ios",
}

const androidDevice = {
  id: "dev-android",
  installationId: "inst-android",
  platform: "android" as const,
  providerEnvironment: "production" as const,
  providerTokenEncrypted: "enc-android",
}

describe("mobile-push-dismiss coalescing and delivery", () => {
  it("coalesces tasks by viewer/target/scope with monotonic seq and safe excludeInstallationId merging", () => {
    const tasks: MobilePushDismissQueueTaskV1[] = [
      {
        version: 1,
        kind: "mobile-push-dismiss",
        viewerUserId: "u1",
        targetId: "c1",
        readThroughSeq: 10,
        issuedAtMs: 100,
        excludeInstallationId: "inst-ios",
      },
      {
        version: 1,
        kind: "mobile-push-dismiss",
        viewerUserId: "u1",
        targetId: "c1",
        readThroughSeq: 18,
        issuedAtMs: 250,
        excludeInstallationId: "inst-ios",
      },
      {
        version: 1,
        kind: "mobile-push-dismiss",
        viewerUserId: "u1",
        targetId: "c2",
        readThroughSeq: 5,
        issuedAtMs: 120,
        excludeInstallationId: "inst-ios",
      },
      {
        version: 1,
        kind: "mobile-push-dismiss",
        viewerUserId: "u1",
        targetId: "c2",
        readThroughSeq: 9,
        issuedAtMs: 130,
        excludeInstallationId: "inst-android",
      },
      {
        version: 1,
        kind: "mobile-push-dismiss",
        viewerUserId: "u1",
        scope: "dm",
        issuedAtMs: 300,
      },
      {
        version: 1,
        kind: "mobile-push-dismiss",
        viewerUserId: "u1",
        scope: "dm",
        issuedAtMs: 200,
        excludeInstallationId: "inst-ios",
      },
    ]

    const coalesced = coalesceMobilePushDismissTasks(tasks)
    expect(coalesced.size).toBe(3)
    expect(coalesced.get(mobilePushDismissGroupKey({ viewerUserId: "u1", targetId: "c1" }))).toEqual({
      version: 1,
      kind: "mobile-push-dismiss",
      viewerUserId: "u1",
      targetId: "c1",
      readThroughSeq: 18,
      issuedAtMs: 250,
      excludeInstallationId: "inst-ios",
    })
    expect(coalesced.get(mobilePushDismissGroupKey({ viewerUserId: "u1", targetId: "c2" }))).toEqual({
      version: 1,
      kind: "mobile-push-dismiss",
      viewerUserId: "u1",
      targetId: "c2",
      readThroughSeq: 9,
      issuedAtMs: 130,
    })
    expect(coalesced.get(mobilePushDismissGroupKey({ viewerUserId: "u1", scope: "dm" }))).toEqual({
      version: 1,
      kind: "mobile-push-dismiss",
      viewerUserId: "u1",
      scope: "dm",
      issuedAtMs: 300,
    })
  })

  it("skips fan-out when user has zero active devices or only the excluded installation", async () => {
    const sendApnsDismiss = vi.fn()
    const sendFcmDismiss = vi.fn()
    const task: MobilePushDismissQueueTaskV1 = {
      version: 1,
      kind: "mobile-push-dismiss",
      viewerUserId: "u1",
      targetId: "c1",
      readThroughSeq: 7,
      issuedAtMs: 500,
      excludeInstallationId: "inst-ios",
    }

    const noDevices = await processMobilePushDismiss({} as never, baseEnv, task, {
      listDevicesForUsers: vi.fn(async () => new Map()),
      disableDevice: vi.fn(),
      decrypt: vi.fn(),
      deriveCollapseId: vi.fn(async () => "dismiss-1"),
      getFcmAccessToken: vi.fn(),
      sendApnsDismiss,
      sendFcmDismiss,
    })
    expect(noDevices).toEqual({ outcome: "skip", reason: "no_active_devices" })

    const onlyExcluded = await processMobilePushDismiss({} as never, baseEnv, task, {
      listDevicesForUsers: vi.fn(async () => new Map([["u1", [iosDevice]]])),
      disableDevice: vi.fn(),
      decrypt: vi.fn(),
      deriveCollapseId: vi.fn(async () => "dismiss-1"),
      getFcmAccessToken: vi.fn(),
      sendApnsDismiss,
      sendFcmDismiss,
    })
    expect(onlyExcluded).toEqual({ outcome: "skip", reason: "no_active_devices" })
    expect(sendApnsDismiss).not.toHaveBeenCalled()
    expect(sendFcmDismiss).not.toHaveBeenCalled()
  })

  it("coalesces batch execution to one D1 query and one provider fan-out, disabling invalid tokens", async () => {
    const t1: MobilePushDismissQueueTaskV1 = {
      version: 1,
      kind: "mobile-push-dismiss",
      viewerUserId: "u1",
      targetId: "c1",
      readThroughSeq: 10,
      issuedAtMs: 1_000,
    }
    const t2: MobilePushDismissQueueTaskV1 = {
      version: 1,
      kind: "mobile-push-dismiss",
      viewerUserId: "u1",
      targetId: "c1",
      readThroughSeq: 14,
      issuedAtMs: 1_200,
    }
    const listDevicesForUsers = vi.fn(async () => new Map([["u1", [iosDevice, androidDevice]]]))
    const disableDevice = vi.fn(async () => true)
    const sendApnsDismiss = vi.fn(async (_input: unknown) => ({ outcome: "invalid-token" as const }))
    const sendFcmDismiss = vi.fn(async (_input: { payload: { readThroughSeq?: number } }) => ({
      outcome: "sent" as const,
    }))
    const deps = {
      listDevicesForUsers,
      disableDevice,
      decrypt: vi.fn((enc: string) => `dec:${enc}`),
      deriveCollapseId: vi.fn(async () => "dismiss-abc"),
      getFcmAccessToken: vi.fn(async () => "fcm-access"),
      sendApnsDismiss,
      sendFcmDismiss,
    }
    const batchCtx = createMobilePushDismissBatchContext({} as never, [t1, t2], deps)
    const [r1, r2] = await Promise.all([
      processMobilePushDismiss({} as never, baseEnv, t1, deps, batchCtx),
      processMobilePushDismiss({} as never, baseEnv, t2, deps, batchCtx),
    ])

    expect(r1).toEqual({ outcome: "processed", attempted: 2, sent: 1, invalidated: 1 })
    expect(r2).toEqual(r1)
    expect(listDevicesForUsers).toHaveBeenCalledTimes(1)
    expect(sendApnsDismiss).toHaveBeenCalledTimes(1)
    expect(sendFcmDismiss).toHaveBeenCalledTimes(1)
    expect(sendFcmDismiss.mock.calls[0]?.[0].payload.readThroughSeq).toBe(14)
    expect(disableDevice).toHaveBeenCalledWith({}, expect.objectContaining({
      userId: "u1",
      installationId: "inst-ios",
    }))
  })

  it("handles invalid-payload non-fatally and propagates transient provider errors for retry", async () => {
    const task: MobilePushDismissQueueTaskV1 = {
      version: 1,
      kind: "mobile-push-dismiss",
      viewerUserId: "u1",
      scope: "server",
      issuedAtMs: 2_000,
    }
    const invalidPayloadResult = await processMobilePushDismiss({} as never, baseEnv, task, {
      listDevicesForUsers: vi.fn(async () => new Map([["u1", [androidDevice]]])),
      disableDevice: vi.fn(),
      decrypt: vi.fn(() => "dec-android"),
      deriveCollapseId: vi.fn(async () => "dismiss-srv"),
      getFcmAccessToken: vi.fn(async () => "fcm-access"),
      sendApnsDismiss: vi.fn(),
      sendFcmDismiss: vi.fn(async () => ({ outcome: "invalid-payload" as const })),
    })
    expect(invalidPayloadResult).toEqual({ outcome: "processed", attempted: 1, sent: 0, invalidated: 0 })

    await expect(processMobilePushDismiss({} as never, baseEnv, task, {
      listDevicesForUsers: vi.fn(async () => new Map([["u1", [iosDevice]]])),
      disableDevice: vi.fn(),
      decrypt: vi.fn(() => "dec-ios"),
      deriveCollapseId: vi.fn(async () => "dismiss-srv"),
      getFcmAccessToken: vi.fn(),
      sendApnsDismiss: vi.fn(async () => {
        throw new PushProviderError("apns", "provider_send", 503, "ServiceUnavailable")
      }),
      sendFcmDismiss: vi.fn(),
    })).rejects.toMatchObject({ provider: "apns", status: 503 })
  })
})
