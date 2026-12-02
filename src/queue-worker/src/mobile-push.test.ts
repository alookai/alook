import { beforeEach, describe, expect, it, vi } from "vitest"

const { mockLogInfo, mockLogWarn } = vi.hoisted(() => ({
  mockLogInfo: vi.fn(),
  mockLogWarn: vi.fn(),
}))
vi.mock("@ameyateams/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ameyateams/shared")>()
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: mockLogInfo,
      warn: mockLogWarn,
      error: vi.fn(),
      child() { return this },
    }),
  }
})

import { processMobilePush } from "./mobile-push"
import { createFcmAccessTokenProvider } from "./providers/fcm"
import type { PushProviderResult } from "./providers/token-encoding"
import {
  PushProviderError,
  type PushProviderStage,
} from "./providers/diagnostics"

const task = {
  version: 1 as const,
  kind: "mobile-push" as const,
  messageId: "message-1",
  userId: "user-1",
  installationId: "installation-ios",
}

type Eligibility = {
  currentLevel: "all" | "mentions" | "nothing"
  hasAttention: boolean
  isUnread: boolean
  isReadable: boolean
}

const eligible: Eligibility = {
  currentLevel: "all" as const,
  hasAttention: false,
  isUnread: true,
  isReadable: true,
}

const target = {
  messageId: "message-1",
  channelId: "channel-1",
  authorName: "Alice",
  content: "private message body",
  conversationKind: "dm" as const,
  serverName: null,
  channelName: null,
  parentChannelName: null,
  attachments: [],
}

function dependencies() {
  return {
    resolveEligibility: vi.fn(async (): Promise<Map<string, Eligibility>> => (
      new Map([[task.userId, eligible]])
    )),
    getTarget: vi.fn(async () => target),
    listDevices: vi.fn(async () => [
      {
        id: "device-ios",
        installationId: "installation-ios",
        platform: "ios" as const,
        providerEnvironment: "sandbox" as const,
        providerTokenEncrypted: "ciphertext-ios",
      },
      {
        id: "device-android",
        installationId: "installation-android",
        platform: "android" as const,
        providerEnvironment: "production" as const,
        providerTokenEncrypted: "ciphertext-android",
      },
    ]),
    disableDevice: vi.fn(async () => true),
    decrypt: vi.fn((value: string) => `plain-${value}`),
    buildPayload: vi.fn(async () => ({
      notificationId: "notification-1",
      title: "Alice",
      body: "private message body",
      route: {
        notificationId: "notification-1",
        messageId: "message-1",
        targetId: "channel-1",
        viewerUserId: "user-1",
      },
    })),
    getFcmAccessToken: vi.fn(async () => "access-token"),
    sendApns: vi.fn(async (): Promise<PushProviderResult> => ({ outcome: "sent" })),
    sendFcm: vi.fn(async (): Promise<PushProviderResult> => ({ outcome: "invalid-token" })),
  }
}

const env = {
  TASK_QUEUE: { sendBatch: vi.fn(async () => undefined) },
  ENCRYPTION_KEY: "encryption-key",
  APNS_TEAM_ID: "apns-team",
  APNS_KEY_ID: "apns-key",
  APNS_PRIVATE_KEY: "apns-private-key",
  APNS_TOPIC: "app.test",
  FCM_PROJECT_ID: "fcm-project",
  FCM_CLIENT_EMAIL: "fcm@example.test",
  FCM_PRIVATE_KEY: "fcm-private-key",
} as unknown as Env

describe("mobile-push processing", () => {
  beforeEach(() => vi.clearAllMocks())

  it.each([
    ["message missing", undefined, "message_missing"],
    ["forbidden", { ...eligible, isReadable: false }, "forbidden"],
    ["already read", { ...eligible, isUnread: false }, "already_read"],
    ["muted", { ...eligible, currentLevel: "nothing" }, "muted"],
    ["mention-only without attention", { ...eligible, currentLevel: "mentions" }, "mention_only"],
  ])("skips %s before loading content or devices", async (_name, state, reason) => {
    const deps = dependencies()
    deps.resolveEligibility.mockResolvedValue(new Map<string, Eligibility>(
      state ? [[task.userId, state as Eligibility]] : [],
    ))

    await expect(processMobilePush({} as never, env, task, deps)).resolves.toEqual({
      outcome: "skip",
      reason,
    })
    expect(deps.getTarget).not.toHaveBeenCalled()
    expect(deps.listDevices).not.toHaveBeenCalled()
  })

  it("sends only the selected device and soft-disables an invalid token", async () => {
    const deps = dependencies()

    await expect(processMobilePush({} as never, env, task, deps)).resolves.toEqual({
      outcome: "processed", attempted: 1, sent: 1, invalidated: 0,
    })
    expect(deps.sendFcm).not.toHaveBeenCalled()
    await expect(processMobilePush({} as never, env, { ...task, installationId: "installation-android" }, deps)).resolves.toEqual({
      outcome: "processed", attempted: 1, sent: 0, invalidated: 1,
    })
    expect(deps.decrypt).toHaveBeenCalledTimes(2)
    expect(deps.sendApns).toHaveBeenCalledWith(expect.objectContaining({
      providerToken: "plain-ciphertext-ios",
      providerEnvironment: "sandbox",
    }))
    expect(deps.sendFcm).toHaveBeenCalledWith(expect.objectContaining({
      providerToken: "plain-ciphertext-android",
      accessToken: "access-token",
    }))
    expect(deps.disableDevice).toHaveBeenCalledWith({}, {
      userId: "user-1",
      installationId: "installation-android",
      now: expect.any(String),
    })
  })

  it("retries a failed device without sending to its sibling or logging content", async () => {
    const deps = dependencies()
    deps.sendApns.mockRejectedValue(new PushProviderError(
      "apns",
      "provider_send",
      503,
      "sensitive-provider-reason",
    ))

    await expect(processMobilePush({} as never, env, task, deps)).rejects.toThrow()
    expect(deps.sendFcm).not.toHaveBeenCalled()
    expect(mockLogWarn).toHaveBeenCalledWith("mobile_push_device_failed", {
      messageId: "message-1",
      deviceId: "device-ios",
      provider: "apns",
      stage: "provider_send",
      errorName: "PushProviderError",
      httpStatus: 503,
      durationMs: expect.any(Number),
    })
    expect(Object.keys(mockLogWarn.mock.calls[0]![1]).sort()).toEqual([
      "deviceId",
      "durationMs",
      "errorName",
      "httpStatus",
      "messageId",
      "provider",
      "stage",
    ])
    const logged = JSON.stringify([
      ...mockLogInfo.mock.calls,
      ...mockLogWarn.mock.calls,
    ])
    expect(logged).not.toContain("private message body")
    expect(logged).not.toContain("plain-ciphertext")
    expect(logged).not.toContain("encryption-key")
    expect(logged).not.toContain("sensitive-provider-reason")
  })

  it("classifies decrypt failures without logging ciphertext or raw error details", async () => {
    const deps = dependencies()
    deps.listDevices.mockResolvedValue([{
      id: "device-ios",
      installationId: "installation-ios",
      platform: "ios" as const,
      providerEnvironment: "sandbox" as const,
      providerTokenEncrypted: "sensitive-ciphertext",
    }])
    const rawError = new Error("sensitive-decrypt-message")
    rawError.name = "TypeError"
    rawError.stack = "sensitive-decrypt-stack"
    deps.decrypt.mockImplementation(() => { throw rawError })

    await expect(processMobilePush({} as never, env, task, deps)).rejects.toThrow()
    expect(mockLogWarn).toHaveBeenCalledWith("mobile_push_device_failed", {
      messageId: "message-1",
      deviceId: "device-ios",
      provider: "apns",
      stage: "decrypt",
      errorName: "TypeError",
      durationMs: expect.any(Number),
    })
    const logged = JSON.stringify(mockLogWarn.mock.calls)
    for (const sentinel of [
      "sensitive-ciphertext",
      "sensitive-decrypt-message",
      "sensitive-decrypt-stack",
    ]) {
      expect(logged).not.toContain(sentinel)
    }
  })

  it("drops unapproved HTTP statuses and error names from failure logs", async () => {
    const deps = dependencies()
    deps.listDevices.mockResolvedValue([{
      id: "device-android",
      installationId: "installation-android",
      platform: "android" as const,
      providerEnvironment: "production" as const,
      providerTokenEncrypted: "ciphertext-android",
    }])
    deps.sendFcm.mockRejectedValue(new PushProviderError(
      "fcm",
      "provider_send",
      418,
      "sensitive-provider-reason",
      "SensitiveInternalError",
    ))

    await expect(processMobilePush({} as never, env, { ...task, installationId: "installation-android" }, deps)).rejects.toThrow()

    expect(mockLogWarn).toHaveBeenCalledWith("mobile_push_device_failed", {
      messageId: "message-1",
      deviceId: "device-android",
      provider: "fcm",
      stage: "provider_send",
      errorName: "unknown",
      durationMs: expect.any(Number),
    })
    const logged = JSON.stringify(mockLogWarn.mock.calls)
    expect(logged).not.toContain("418")
    expect(logged).not.toContain("sensitive-provider-reason")
    expect(logged).not.toContain("SensitiveInternalError")
  })

  it.each([
    ["apns", "credential_fingerprint", "sendApns", undefined],
    ["apns", "key_import", "sendApns", undefined],
    ["apns", "sign", "sendApns", undefined],
    ["apns", "provider_send", "sendApns", 503],
    ["fcm", "credential_fingerprint", "getFcmAccessToken", undefined],
    ["fcm", "key_import", "getFcmAccessToken", undefined],
    ["fcm", "sign", "getFcmAccessToken", undefined],
    ["fcm", "oauth_fetch", "getFcmAccessToken", 503],
    ["fcm", "provider_send", "sendFcm", 503],
  ] as const)(
    "logs only approved keys for %s/%s failures",
    async (provider, stage, dependency, httpStatus) => {
      const deps = dependencies()
      const listedDevices = await deps.listDevices()
      deps.listDevices.mockResolvedValue(listedDevices.filter(
        (device) => device.platform === (provider === "apns" ? "ios" : "android"),
      ))
      const failure = new PushProviderError(
        provider,
        stage as PushProviderStage,
        httpStatus,
        "sensitive-stage-reason",
      )
      deps[dependency].mockRejectedValue(failure)

      await expect(processMobilePush({} as never, env, { ...task, installationId: provider === "apns" ? "installation-ios" : "installation-android" }, deps)).rejects.toThrow()

      const expectedDetails = {
        messageId: "message-1",
        deviceId: provider === "apns" ? "device-ios" : "device-android",
        provider,
        stage,
        errorName: "PushProviderError",
        ...(httpStatus === undefined ? {} : { httpStatus }),
        durationMs: expect.any(Number),
      }
      expect(mockLogWarn).toHaveBeenCalledWith("mobile_push_device_failed", expectedDetails)
      expect(Object.keys(mockLogWarn.mock.calls[0]![1]).sort())
        .toEqual(Object.keys(expectedDetails).sort())
      const logged = JSON.stringify(mockLogWarn.mock.calls)
      for (const sentinel of [
        "sensitive-stage-reason",
        "private message body",
        "plain-ciphertext",
        "encryption-key",
        "access-token",
      ]) {
        expect(logged).not.toContain(sentinel)
      }
    },
  )

  it("drops a rejected FCM payload without disabling the device or leaking content", async () => {
    const deps = dependencies()
    deps.sendFcm.mockResolvedValue({ outcome: "invalid-payload" as const })

    await expect(processMobilePush(
      {} as never,
      env,
      { ...task, installationId: "installation-android" },
      deps,
    )).resolves.toEqual({
      outcome: "processed",
      attempted: 1,
      sent: 0,
      invalidated: 0,
    })

    expect(deps.disableDevice).not.toHaveBeenCalled()
    expect(mockLogWarn).toHaveBeenCalledWith("mobile_push_device_rejected", {
      messageId: "message-1",
      deviceId: "device-android",
      provider: "fcm",
      stage: "provider_send",
      httpStatus: 400,
      durationMs: expect.any(Number),
    })
    expect(Object.keys(mockLogWarn.mock.calls[0]![1]).sort()).toEqual([
      "deviceId",
      "durationMs",
      "httpStatus",
      "messageId",
      "provider",
      "stage",
    ])
    const logged = JSON.stringify([
      ...mockLogInfo.mock.calls,
      ...mockLogWarn.mock.calls,
    ])
    expect(logged).not.toContain("private message body")
    expect(logged).not.toContain("plain-ciphertext")
    expect(logged).not.toContain("access-token")
  })

  it("reuses a cached FCM access token across separate single-device Android deliveries", async () => {
    const createAccessToken = vi.fn(async () => "cached-fcm-token")
    const baseDeps = dependencies()
    const deps = {
      ...baseDeps,
      getFcmAccessToken: createFcmAccessTokenProvider({
        createFingerprint: async (config) => config.clientEmail,
        createAccessToken,
      }),
    }
    deps.sendFcm.mockResolvedValue({ outcome: "sent" })

    const androidTask = { ...task, installationId: "installation-android" }
    await expect(processMobilePush({} as never, env, androidTask, deps)).resolves.toEqual({
      outcome: "processed",
      attempted: 1,
      sent: 1,
      invalidated: 0,
    })
    await expect(processMobilePush({} as never, env, androidTask, deps)).resolves.toEqual({
      outcome: "processed",
      attempted: 1,
      sent: 1,
      invalidated: 0,
    })

    expect(createAccessToken).toHaveBeenCalledTimes(1)
    expect(deps.sendFcm).toHaveBeenCalledTimes(2)
    expect(deps.sendFcm).toHaveBeenNthCalledWith(1, expect.objectContaining({ accessToken: "cached-fcm-token" }))
    expect(deps.sendFcm).toHaveBeenNthCalledWith(2, expect.objectContaining({ accessToken: "cached-fcm-token" }))
  })

  it("skips when no active devices remain without loading message target details", async () => {
    const deps = dependencies()
    deps.listDevices.mockResolvedValue([])

    await expect(processMobilePush({} as never, env, task, deps)).resolves.toEqual({
      outcome: "skip",
      reason: "no_active_devices",
    })
    expect(deps.getTarget).not.toHaveBeenCalled()
    expect(deps.buildPayload).not.toHaveBeenCalled()
  })
})

it("queues per-device work before delivery so a failed device does not replay its sibling", async () => {
  const deps = dependencies()
  const { installationId: _installationId, ...rootTask } = task
  expect(await processMobilePush({} as never, env, rootTask, deps)).toEqual({ outcome: "queued", devices: 2 })
  expect(env.TASK_QUEUE.sendBatch).toHaveBeenCalledWith([
    { body: { ...rootTask, installationId: "installation-ios" } },
    { body: { ...rootTask, installationId: "installation-android" } },
  ])
  expect(deps.sendApns).not.toHaveBeenCalled()
  expect(deps.sendFcm).not.toHaveBeenCalled()
})
